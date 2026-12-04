import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'

import { connectToPostgres } from '../lib/db.js'
import {
	importDownloadedScheduleFeed,
	queryImportedScheduleFeedVersions,
	restoreHistoryPins,
} from '../lib/refresh-schedule-feeds.js'
import {
	closeScheduleFeedStore,
	listScheduleFeedArchives,
	storeScheduleFeedArchive,
} from '../lib/schedule-feed-store.js'

const run = promisify(execFile)
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

test('an evicted schedule is reimported from its exact history ZIP with identical trip IDs', async () => {
	assert(['localhost', '127.0.0.1'].includes(process.env.PGHOST ?? ''))
	const feed = `recovery_${randomBytes(6).toString('hex')}`
	const directory = await mkdtemp(join(tmpdir(), 'history-restore-'))
	const db = await connectToPostgres()
	const original = await readFile(
		new URL('../../test/foo.gtfs.zip', import.meta.url),
	)
	const newer = await readFile(
		new URL('../../test/bar.gtfs.zip', import.meta.url),
	)
	const names = new Set<string>()
	try {
		const importVersion = async (feedZip: Buffer, importedAt: number) => {
			const result = (
				await importDownloadedScheduleFeed({ feedName: feed, feedZip })
			).newImport
			assert(result)
			names.add(result.dbName)
			await db.query(
				'UPDATE latest_successful_imports SET imported_at=$2 WHERE db_name=$1',
				[result.dbName, importedAt],
			)
			await storeScheduleFeedArchive({
				...result,
				feedZip,
				importedAt,
				etag: null,
				lastModified: null,
			})
			return result
		}
		const now = Math.floor(Date.now() / 1000)
		const first = await importVersion(original, now - 86400)
		const connection = await connectToPostgres({ database: first.dbName })
		let tripIds: unknown[]
		try {
			tripIds = (
				await connection.query('SELECT trip_id FROM trips ORDER BY trip_id')
			).rows
		} finally {
			await connection.end()
		}
		assert(tripIds.length > 0)
		const head = await importVersion(newer, now)
		assert.notEqual(head.feedDigest, first.feedDigest)
		await db.query(`DROP DATABASE "${first.dbName}" WITH (FORCE)`)
		await db.query('DELETE FROM latest_successful_imports WHERE db_name=$1', [
			first.dbName,
		])
		await db.query('DELETE FROM schedule_feed_archives WHERE db_name=$1', [
			first.dbName,
		])

		await mkdir(join(directory, 'ontra-sources'))
		await writeFile(join(directory, 'ontra-sources/schedule.zip'), original)
		await run(
			'zip',
			['-q', join(directory, 'capture.zip'), 'ontra-sources/schedule.zip'],
			{ cwd: directory },
		)
		const capture = await readFile(join(directory, 'capture.zip'))
		const config = {
			bucket: 'history-fixture',
			sourceId: '9105cb1e-2b54-4c9a-96b0-5c557d0101a1',
		}
		const serviceDate = '2026-12-04'
		const key = `gtfs-history/v1/mta-subway/source=${config.sourceId}/service-date=${serviceDate}.json`
		const pin = {
			key,
			serviceDate,
			digest: first.feedDigest,
			archiveSha256: sha(original),
		}
		const prefix = `gtfs-history/v1/sources/${config.sourceId}/`
		const manifestKey = prefix + 'endpoints/static/manifests/receipt.json'
		const bodyKey = prefix + 'bodies/capture.gz'
		const objects = new Map<string, Buffer>([
			[key + '.archived', Buffer.from(manifestKey)],
			[bodyKey, gzipSync(capture)],
			[
				manifestKey,
				Buffer.from(
					JSON.stringify({
						schema_version: 1,
						manifest_key: manifestKey,
						source_id: config.sourceId,
						storage_bucket: config.bucket,
						outcome: 'ok',
						body_complete: true,
						requested_at: new Date((now - 86400) * 1000).toISOString(),
						endpoint: {
							kind: 'static_schedule',
							url: 'ontra-mta://subway/schedule',
						},
						response_headers: {
							'x-ontra-mta-schedules': JSON.stringify({
								[serviceDate]: pin.digest,
							}),
						},
						body_key: bodyKey,
						body_sha256: sha(capture),
						body_bytes: capture.length,
					}),
				),
			],
		])
		let reads = 0
		const access = {
			config,
			read: (objectKey: string, maxBytes: number) => {
				reads++
				const bytes = objects.get(objectKey) ?? null
				assert(!bytes || bytes.length <= maxBytes)
				return Promise.resolve(bytes)
			},
		}
		await restoreHistoryPins(feed, [pin], access)
		const versions = await queryImportedScheduleFeedVersions({
			scheduleFeedName: feed,
		})
		for (const version of versions) names.add(version.name)
		assert.equal(versions.length, 2)
		assert.equal(versions[0].feedDigest, head.feedDigest)
		const restored = versions.find(
			(version) => version.feedDigest === pin.digest,
		)!
		const restoredConnection = await connectToPostgres({
			database: restored.name,
		})
		try {
			assert.deepEqual(
				(
					await restoredConnection.query(
						'SELECT trip_id FROM trips ORDER BY trip_id',
					)
				).rows,
				tripIds,
			)
		} finally {
			await restoredConnection.end()
		}
		const archives = await listScheduleFeedArchives()
		assert.equal(archives[0].feedDigest, head.feedDigest)
		// Recovery is idempotent and does not reread S3 when both the DB and ZIP exist.
		const before = reads
		assert(before > 0)
		await restoreHistoryPins(feed, [pin], access)
		assert.equal(reads, before)
		const zip = await db.query<{ feed_zip: Buffer }>(
			'SELECT feed_zip FROM schedule_feed_archives WHERE feed_digest=$1',
			[pin.digest],
		)
		assert.deepEqual(zip.rows[0].feed_zip, original)
	} finally {
		const versions = await queryImportedScheduleFeedVersions({
			scheduleFeedName: feed,
		})
		for (const version of versions) names.add(version.name)
		await closeScheduleFeedStore()
		await db.query(
			'DELETE FROM schedule_feed_archives WHERE db_name=ANY($1::text[])',
			[[...names]],
		)
		await db.query(
			'DELETE FROM latest_successful_imports WHERE db_name=ANY($1::text[])',
			[[...names]],
		)
		for (const name of names)
			await db.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
		await db.end()
		await rm(directory, { recursive: true, force: true })
	}
})
