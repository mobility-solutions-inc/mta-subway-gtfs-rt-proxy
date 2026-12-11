import { ok } from 'node:assert'
import { webcrypto } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { Gauge } from 'prom-client'

import { connectToPostgres } from './db.js'
import { historyScheduleCache } from './history-schedule-cache.js'
import { register as metricsRegister } from './metrics.js'

const RETENTION_MS = process.env.SCHEDULE_FEED_USED_RETENTION
	? parseInt(process.env.SCHEDULE_FEED_USED_RETENTION) * 1000
	: 24 * 60 * 60 * 1000

interface ScheduleFeedArchive {
	available: boolean
	etag: string | null
	feedDigest: string
	firstRequestedAt: string | null
	importedAt: string
	lastCheckedAt: string
	lastModified: string | null
	lastRequestedAt: string | null
	sizeBytes: number
}

interface ScheduleFeedArchiveRow {
	etag: string | null
	feed_digest: string
	feed_zip: Buffer
	first_requested_at: Date | null
	imported_at: Date
	last_checked_at: Date
	last_modified: string | null
	last_requested_at: Date | null
}

const archivedScheduleFeeds = new Gauge({
	name: 'schedule_feed_archives_total',
	help: 'number of archived GTFS Schedule feeds',
	registers: [metricsRegister],
})

const activeScheduleFeedLeases = new Gauge({
	name: 'schedule_feed_active_leases_total',
	help: 'number of schedule feed digests requested within the retention window',
	registers: [metricsRegister],
})

let schemaPromise: Promise<void> | null = null
let dbPromise: ReturnType<typeof connectToPostgres> | null = null
let lastMetricsRefreshAt = 0

const getStoreDb = () => {
	dbPromise ??= connectToPostgres()
	return dbPromise
}

const ensureScheduleFeedStore = async () => {
	if (schemaPromise !== null) return schemaPromise

	schemaPromise = (async () => {
		const db = await getStoreDb()
		await db.query(`
			CREATE TABLE IF NOT EXISTS schedule_feed_archives (
				feed_digest TEXT PRIMARY KEY,
				db_name TEXT NOT NULL UNIQUE,
				imported_at TIMESTAMPTZ NOT NULL,
				feed_zip BYTEA NOT NULL,
				etag TEXT,
				last_modified TEXT,
				last_checked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
				first_requested_at TIMESTAMPTZ,
				last_requested_at TIMESTAMPTZ
			)
		`)
		await db.query(`
			ALTER TABLE schedule_feed_archives
			ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMPTZ
		`)
		// Metadata only: never scan/backfill the stored ZIP column at startup.
		await db.query(
			'ALTER TABLE schedule_feed_archives ADD COLUMN IF NOT EXISTS archive_sha256 TEXT',
		)
		await db.query(`
			UPDATE schedule_feed_archives
			SET last_checked_at = imported_at
			WHERE last_checked_at IS NULL
		`)
		await db.query(`
			ALTER TABLE schedule_feed_archives
			ALTER COLUMN last_checked_at SET NOT NULL
		`)
	})()

	try {
		await schemaPromise
	} catch (error) {
		schemaPromise = null
		throw error
	}
}

const refreshArchiveMetrics = async (force = false) => {
	if (!force && Date.now() - lastMetricsRefreshAt < 10_000) return
	const db = await getStoreDb()
	const { rows } = await db.query<{
		active: string
		total: string
	}>(
		`
			SELECT
				count(*)::text AS total,
				count(*) FILTER (
					WHERE last_requested_at >= now() - ($1 * interval '1 millisecond')
				)::text AS active
			FROM schedule_feed_archives
		`,
		[RETENTION_MS],
	)
	const [row] = rows
	archivedScheduleFeeds.set(parseInt(row?.total ?? '0'))
	activeScheduleFeedLeases.set(parseInt(row?.active ?? '0'))
	lastMetricsRefreshAt = Date.now()
}

interface StoreArchive {
	dbName: string
	etag: string | null
	feedDigest: string
	feedZip: Buffer
	importedAt: number
	lastModified: string | null
}

const storeScheduleFeedArchive = async (
	cfg: StoreArchive,
	client?: PoolClient,
) => {
	await ensureScheduleFeedStore()
	const { dbName, etag, feedDigest, feedZip, importedAt, lastModified } = cfg
	const db = client ?? (await getStoreDb())
	const archiveSha256 = Buffer.from(
		await webcrypto.subtle.digest('SHA-256', new Uint8Array(feedZip)),
	).toString('hex')
	await db.query(
		`
				INSERT INTO schedule_feed_archives (
					feed_digest,
					db_name,
					imported_at,
					feed_zip,
					etag,
					last_modified,
					last_checked_at,
					archive_sha256
				)
				VALUES ($1, $2, to_timestamp($3), $4, $5, $6, now(), $7)
				ON CONFLICT (feed_digest) DO UPDATE SET
					db_name = EXCLUDED.db_name,
					imported_at = EXCLUDED.imported_at,
					feed_zip = EXCLUDED.feed_zip,
					etag = EXCLUDED.etag,
					last_modified = EXCLUDED.last_modified,
					last_checked_at = EXCLUDED.last_checked_at,
					archive_sha256 = EXCLUDED.archive_sha256
			`,
		[
			feedDigest,
			dbName,
			importedAt,
			feedZip,
			etag,
			lastModified,
			archiveSha256,
		],
	)
	if (!client) {
		// Transactional historical restores must never enter the normal cache.
		historyScheduleCache.remember(
			{ digest: feedDigest, sha256: archiveSha256, etag, lastModified },
			feedZip,
		)
		await refreshArchiveMetrics(true)
	}
}

/** A restored history digest must not become the latest upstream timetable. */
const storeRestoredScheduleFeedArchive = async (cfg: StoreArchive) => {
	await ensureScheduleFeedStore()
	const db = await getStoreDb()
	const client = await db.connect()
	try {
		await client.query('BEGIN')
		const updated = await client.query(
			'UPDATE latest_successful_imports SET imported_at=$1 WHERE db_name=$2 AND feed_digest=$3',
			[cfg.importedAt, cfg.dbName, cfg.feedDigest],
		)
		ok(updated.rowCount === 1, 'history_pin_import_record_missing')
		await storeScheduleFeedArchive(cfg, client)
		await client.query(
			'UPDATE schedule_feed_archives SET first_requested_at=coalesce(first_requested_at,now()),last_requested_at=now() WHERE feed_digest=$1',
			[cfg.feedDigest],
		)
		await client.query('COMMIT')
	} catch (error) {
		await client.query('ROLLBACK')
		throw error
	} finally {
		client.release()
	}
	await refreshArchiveMetrics(true)
}

const getScheduleFeedValidators = async () => {
	await ensureScheduleFeedStore()
	const db = await getStoreDb()
	const { rows } = await db.query<{
		etag: string | null
		last_modified: string | null
		archive_sha256: string | null
		feed_digest: string
	}>(`
			SELECT etag, last_modified, archive_sha256, feed_digest
			FROM schedule_feed_archives
			ORDER BY imported_at DESC
			LIMIT 1
		`)
	const [latest] = rows
	return {
		binding: latest?.archive_sha256
			? {
					digest: latest.feed_digest,
					sha256: latest.archive_sha256,
					etag: latest.etag,
					lastModified: latest.last_modified,
				}
			: null,
		// One normal upstream poll fetches bytes on upgrade; never scan old
		// ZIPs from Postgres or add an extra matcher to recover this metadata.
		etag: latest?.archive_sha256 ? latest.etag : null,
		lastModified: latest?.archive_sha256 ? latest.last_modified : null,
	}
}

/** Small indexed metadata read; neither ZIP reads nor lease renewal. */
const readScheduleFeedArchive = async (feedDigest: string) => {
	await ensureScheduleFeedStore()
	const db = await getStoreDb()
	const { rows } = await db.query<{
		feed_digest: string
		archive_sha256: string | null
		etag: string | null
		last_modified: string | null
	}>(
		'SELECT feed_digest, archive_sha256, etag, last_modified FROM schedule_feed_archives WHERE feed_digest=$1',
		[feedDigest],
	)
	const row = rows[0]
	return row?.archive_sha256 && /^[a-f0-9]{64}$/.test(row.archive_sha256)
		? {
				feedDigest: row.feed_digest,
				sha256: row.archive_sha256,
				etag: row.etag,
				lastModified: row.last_modified,
			}
		: null
}

const listScheduleFeedArchives = async (): Promise<ScheduleFeedArchive[]> => {
	await ensureScheduleFeedStore()
	const db = await getStoreDb()
	const { rows } = await db.query<
		Omit<ScheduleFeedArchiveRow, 'feed_zip'> & { size_bytes: number }
	>(`
			SELECT
				feed_digest,
				imported_at,
				etag,
				last_modified,
				last_checked_at,
				first_requested_at,
				last_requested_at,
				octet_length(feed_zip) AS size_bytes
			FROM schedule_feed_archives
			ORDER BY imported_at DESC
		`)
	return rows.map((row) => ({
		available: true,
		etag: row.etag,
		feedDigest: row.feed_digest,
		firstRequestedAt: row.first_requested_at?.toISOString() ?? null,
		importedAt: row.imported_at.toISOString(),
		lastCheckedAt: row.last_checked_at.toISOString(),
		lastModified: row.last_modified,
		lastRequestedAt: row.last_requested_at?.toISOString() ?? null,
		sizeBytes: row.size_bytes,
	}))
}

const withScheduleFeedDigestLock = async <T>(
	db: Pool,
	feedDigest: string,
	fn: (client: PoolClient) => Promise<T>,
): Promise<T> => {
	const client = await db.connect()
	try {
		await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [
			feedDigest,
		])
		try {
			return await fn(client)
		} finally {
			await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [
				feedDigest,
			])
		}
	} finally {
		client.release()
	}
}

const markScheduleFeedRequested = async (feedDigest: string) => {
	await ensureScheduleFeedStore()
	const db = await getStoreDb()
	const marked = await withScheduleFeedDigestLock(
		db,
		feedDigest,
		async (client) => {
			const result = await client.query(
				`
				UPDATE schedule_feed_archives
				SET
					first_requested_at = coalesce(first_requested_at, now()),
					last_requested_at = now()
				WHERE feed_digest = $1
			`,
				[feedDigest],
			)
			return result.rowCount === 1
		},
	)
	await refreshArchiveMetrics()
	return marked
}

const getScheduleFeedArchive = async (feedDigest: string) => {
	await ensureScheduleFeedStore()
	const db = await getStoreDb()
	const row = await withScheduleFeedDigestLock(
		db,
		feedDigest,
		async (client) => {
			const { rows } = await client.query<ScheduleFeedArchiveRow>(
				`
				UPDATE schedule_feed_archives
				SET
					first_requested_at = coalesce(first_requested_at, now()),
					last_requested_at = now()
				WHERE feed_digest = $1
				RETURNING
					feed_digest,
					imported_at,
					feed_zip,
					etag,
					last_checked_at,
					last_modified,
					first_requested_at,
					last_requested_at
			`,
				[feedDigest],
			)
			return rows[0] ?? null
		},
	)
	await refreshArchiveMetrics()
	if (!row) return null
	return {
		etag: row.etag,
		feedDigest: row.feed_digest,
		feedZip: row.feed_zip,
		importedAt: row.imported_at,
		lastModified: row.last_modified,
	}
}

const isScheduleFeedDigestRetained = async (
	client: PoolClient,
	feedDigest: string,
	latestDigest: string,
) => {
	await ensureScheduleFeedStore()
	ok(latestDigest, 'latestDigest')
	const { rows } = await client.query<{ retained: boolean }>(
		`
				SELECT EXISTS (
					SELECT 1
				FROM schedule_feed_archives
				WHERE
						feed_digest = $1
						AND (
							feed_digest = $2
							OR last_requested_at >=
								now() - ($3 * interval '1 millisecond')
						)
				) AS retained
			`,
		[feedDigest, latestDigest, RETENTION_MS],
	)
	return rows[0]?.retained ?? false
}

const deleteScheduleFeedArchive = async (
	feedDigest: string,
	client?: PoolClient,
) => {
	await ensureScheduleFeedStore()
	const db = client ?? (await getStoreDb())
	await db.query('DELETE FROM schedule_feed_archives WHERE feed_digest = $1', [
		feedDigest,
	])
	await refreshArchiveMetrics(true)
}

const deleteScheduleFeedArchiveByDatabaseName = async (
	dbName: string,
	client?: Pool | PoolClient,
) => {
	await ensureScheduleFeedStore()
	const db = client ?? (await getStoreDb())
	await db.query('DELETE FROM schedule_feed_archives WHERE db_name = $1', [
		dbName,
	])
	await refreshArchiveMetrics(true)
}

const markLatestScheduleFeedChecked = async () => {
	await ensureScheduleFeedStore()
	const db = await getStoreDb()
	const { rows } = await db.query<{ last_checked_at: Date }>(`
		UPDATE schedule_feed_archives
		SET last_checked_at = now()
		WHERE feed_digest = (
			SELECT feed_digest
			FROM schedule_feed_archives
			ORDER BY imported_at DESC
			LIMIT 1
		)
		RETURNING last_checked_at
	`)
	return rows[0]?.last_checked_at ?? null
}

const getLatestScheduleFeedCheck = async () => {
	await ensureScheduleFeedStore()
	const db = await getStoreDb()
	const { rows } = await db.query<{ last_checked_at: Date }>(`
		SELECT last_checked_at
		FROM schedule_feed_archives
		ORDER BY imported_at DESC
		LIMIT 1
	`)
	return rows[0]?.last_checked_at ?? null
}

const closeScheduleFeedStore = async () => {
	if (dbPromise !== null) {
		const db = await dbPromise
		await db.end()
		dbPromise = null
		schemaPromise = null
	}
}

export {
	closeScheduleFeedStore,
	deleteScheduleFeedArchive,
	deleteScheduleFeedArchiveByDatabaseName,
	ensureScheduleFeedStore,
	getScheduleFeedArchive,
	getLatestScheduleFeedCheck,
	getScheduleFeedValidators,
	isScheduleFeedDigestRetained,
	listScheduleFeedArchives,
	readScheduleFeedArchive,
	markLatestScheduleFeedChecked,
	markScheduleFeedRequested,
	storeScheduleFeedArchive,
	storeRestoredScheduleFeedArchive,
	withScheduleFeedDigestLock,
}
