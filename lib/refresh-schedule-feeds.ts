import { ok } from 'node:assert'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import type { SuccessfulImport } from '#postgis-gtfs-importer'
import type { AddressInfo } from 'node:net'
import { queryImports } from '#postgis-gtfs-importer'
import { importGtfsAtomically } from '#postgis-gtfs-importer/import'
import ky from 'ky'
import pgFormat from 'pg-format'
import { Counter, Gauge, Summary } from 'prom-client'

import type {
	HistoryObjectReader,
	HistoryPinConfig,
	HistorySchedulePin,
} from './history-pinned-schedules.js'
import type { ScheduleFeedDatabase } from './types.js'
import {
	feedNameDimension,
	publishCloudWatchMetrics,
} from './cloudwatch-metrics.js'
import { connectToPostgres, getPgOpts } from './db.js'
import {
	historyPinConfig,
	readActiveHistoryPins,
	readPinnedScheduleArchive,
	s3HistoryObjectReader,
	verifyHistoryImportDigest,
} from './history-pinned-schedules.js'
import { historyScheduleCache } from './history-schedule-cache.js'
import { createLogger } from './logger.js'
import { register as metricsRegister } from './metrics.js'
import {
	deleteScheduleFeedArchiveByDatabaseName,
	ensureScheduleFeedStore,
	getLatestScheduleFeedCheck,
	getScheduleFeedValidators,
	isScheduleFeedDigestRetained,
	listScheduleFeedArchives,
	markLatestScheduleFeedChecked,
	storeRestoredScheduleFeedArchive,
	storeScheduleFeedArchive,
	withScheduleFeedDigestLock,
} from './schedule-feed-store.js'

const require = createRequire(import.meta.url)
const pkg = require('../../package.json') as {
	name: string
	version: string
}

const PREVIOUS_STOPTIMEUPDATES_POSTPROCESSING_D_PATH =
	require.resolve('./postprocessing.d/previous-stoptimeupdates.sql')
const POSTPROCESSING_D_PATH = dirname(
	PREVIOUS_STOPTIMEUPDATES_POSTPROCESSING_D_PATH,
)
const historyConfig = historyPinConfig()
const readHistoryObject = historyConfig
	? s3HistoryObjectReader(historyConfig)
	: null

const IMPORTER_LOG_LEVEL = process.env.LOG_LEVEL_POSTGIS_GTFS_IMPORTER ?? 'warn'
const SCHEDULE_DATA_LOG_LEVEL = process.env.LOG_LEVEL_SCHEDULE_DATA ?? 'info'
const DB_NAME_PREFIX = process.env.SCHEDULE_FEED_DB_NAME_PREFIX ?? 'gtfs_'
const FETCH_INTERVAL_MS = process.env.SCHEDULE_FEED_REFRESH_INTERVAL
	? parseInt(process.env.SCHEDULE_FEED_REFRESH_INTERVAL) * 1000
	: 15 * 60 * 1000
const FETCH_INTERVAL_MIN_MS = process.env.SCHEDULE_FEED_REFRESH_MIN_INTERVAL
	? parseInt(process.env.SCHEDULE_FEED_REFRESH_MIN_INTERVAL) * 1000
	: 60 * 1000
const STALE_AFTER_MS = process.env.SCHEDULE_FEED_STALE_AFTER
	? parseInt(process.env.SCHEDULE_FEED_STALE_AFTER) * 1000
	: 2 * 60 * 60 * 1000

const noOfImportedScheduleFeeds = new Gauge({
	name: 'imported_schedule_feeds_total',
	help: 'number of currently imported GTFS Schedule feeds',
	registers: [metricsRegister],
})
const scheduleFeedLastCheckedTimestamp = new Gauge({
	name: 'schedule_feed_last_checked_timestamp_seconds',
	help: 'UNIX timestamp of the latest successful upstream schedule check',
	registers: [metricsRegister],
	labelNames: ['feed_name'],
})
const scheduleFeedLastImportedTimestamp = new Gauge({
	name: 'schedule_feed_last_imported_timestamp_seconds',
	help: 'UNIX timestamp of the latest successful schedule import',
	registers: [metricsRegister],
	labelNames: ['feed_name'],
})
const scheduleFeedRefreshFailures = new Counter({
	name: 'schedule_feed_refresh_failures_total',
	help: 'number of failed schedule feed refresh cycles',
	registers: [metricsRegister],
	labelNames: ['feed_name'],
})
const fetchDurationSeconds = new Summary({
	name: 'schedule_feed_fetch_duration_seconds',
	help: 'time needed to fetch the GTFS Schedule feed',
	registers: [metricsRegister],
	labelNames: ['feed_name'],
})
const dataImported = new Gauge({
	name: 'schedule_feed_imported_boolean',
	help: 'during the last fetch/import cycle, whether the feed changed',
	registers: [metricsRegister],
	labelNames: ['feed_name'],
})
const importDurationSeconds = new Summary({
	name: 'schedule_feed_import_duration_seconds',
	help: 'time needed to import the GTFS Schedule feed',
	registers: [metricsRegister],
	labelNames: ['feed_name'],
})

interface QueryImportedScheduleFeedVersionsConfig {
	scheduleFeedName: string
}

const queryImportedScheduleFeedVersions = async (
	cfg: QueryImportedScheduleFeedVersionsConfig,
): Promise<ScheduleFeedDatabase[]> => {
	const { scheduleFeedName } = cfg
	ok(scheduleFeedName, 'scheduleFeedName')

	const databaseNamePrefix = `${DB_NAME_PREFIX}${scheduleFeedName}_`
	await ensureScheduleFeedStore()
	const db = await connectToPostgres()
	let latestSuccessfulImports: SuccessfulImport[]
	let existingDatabaseNames: Set<string>
	try {
		// Pass our pool: given only `pgOpts`, queryImports() opens its own client and never closes it, leaking a connection on every call.
		const imports = await queryImports({ databaseNamePrefix, db })
		latestSuccessfulImports = imports.latestSuccessfulImports
		existingDatabaseNames = new Set(imports.allDbs)
		const staleImports = latestSuccessfulImports.filter(
			({ dbName }) => !existingDatabaseNames.has(dbName),
		)
		const validImportDatabaseNames = latestSuccessfulImports
			.filter(({ dbName }) => existingDatabaseNames.has(dbName))
			.map(({ dbName }) => dbName)
		const { rows: orphanedArchives } = await db.query<{
			db_name: string
			feed_digest: string
		}>(
			`
				SELECT db_name, feed_digest
				FROM schedule_feed_archives
				WHERE
					substring(db_name FOR character_length($1)) = $1
					AND NOT (db_name = ANY($2::text[]))
			`,
			[databaseNamePrefix, validImportDatabaseNames],
		)
		const staleBookkeeping = new Map(
			staleImports.map(({ dbName, feedDigest }) => [dbName, feedDigest]),
		)
		for (const {
			db_name: dbName,
			feed_digest: feedDigest,
		} of orphanedArchives) {
			staleBookkeeping.set(dbName, feedDigest)
		}
		if (staleBookkeeping.size > 0) {
			// The transaction must run on a single client: on a Pool, each query may use a different connection.
			const client = await db.connect()
			try {
				await client.query('BEGIN')
				for (const [dbName, feedDigest] of staleBookkeeping) {
					scheduleLogger.warn(
						{ feedDigest, scheduleDatabaseName: dbName },
						'removing bookkeeping for an unavailable schedule database',
					)
					await client.query(
						'DELETE FROM latest_successful_imports WHERE db_name = $1',
						[dbName],
					)
					await deleteScheduleFeedArchiveByDatabaseName(dbName, client)
				}
				await client.query('COMMIT')
			} catch (error) {
				await client.query('ROLLBACK')
				throw error
			} finally {
				client.release()
			}
		}
	} finally {
		await db.end()
	}
	const currentDatabases = latestSuccessfulImports
		.filter(({ dbName }) => existingDatabaseNames.has(dbName))
		.map((_import) => ({
			name: _import.dbName,
			importedAt: _import.importedAt,
			feedDigest: _import.feedDigest,
		}))
	noOfImportedScheduleFeeds.set(currentDatabases.length)
	return currentDatabases
}

const importerLogger = createLogger('postgis-gtfs-importer', IMPORTER_LOG_LEVEL)
const scheduleLogger = createLogger('schedule-data', SCHEDULE_DATA_LOG_LEVEL)

const downloadScheduleFeed = async (cfg: {
	feedName: string
	gtfsDownloadUrl: string
}) => {
	const { feedName, gtfsDownloadUrl } = cfg
	const { etag, lastModified, binding } = await getScheduleFeedValidators()
	const cached = binding && historyScheduleCache.latestBinding(binding.digest)
	const headers: Record<string, string> = {
		'user-agent':
			process.env.SCHEDULE_FETCHING_USER_AGENT ?? `${pkg.name} v${pkg.version}`,
	}
	if (!historyScheduleCache.needsInitialDownload()) {
		const currentEtag = cached?.sha256 === binding?.sha256 ? cached?.etag : etag
		const currentModified =
			cached?.sha256 === binding?.sha256 ? cached?.lastModified : lastModified
		if (currentEtag) headers['if-none-match'] = currentEtag
		if (currentModified) headers['if-modified-since'] = currentModified
	}

	const startedAt = performance.now()
	const response = await ky(gtfsDownloadUrl, {
		headers,
		redirect: 'follow',
		retry: { limit: 3 },
		throwHttpErrors: false,
	})
	fetchDurationSeconds.observe(
		{ feed_name: feedName },
		(performance.now() - startedAt) / 1000,
	)

	if (response.status === 304) {
		return { changed: false as const }
	}
	if (!response.ok) {
		throw new Error(`schedule feed request failed with HTTP ${response.status}`)
	}

	const feedZip = Buffer.from(await response.arrayBuffer())
	if (feedZip.length === 0) throw new Error('downloaded schedule feed is empty')
	if (createHash('sha256').update(feedZip).digest('hex') === binding?.sha256) {
		// Cold startup fills the bounded cache from the ordinary publisher read.
		// Exact known bytes need neither another import nor a Postgres ZIP write.
		historyScheduleCache.remember(
			{
				...binding,
				etag: response.headers.get('etag'),
				lastModified: response.headers.get('last-modified'),
			},
			feedZip,
		)
		return { changed: false as const }
	}
	return {
		changed: true as const,
		etag: response.headers.get('etag'),
		feedZip,
		lastModified: response.headers.get('last-modified'),
	}
}

const importDownloadedScheduleFeed = async (cfg: {
	feedZip: Buffer
	feedName: string
}) => {
	const { feedName, feedZip } = cfg
	const databaseNamePrefix = `${DB_NAME_PREFIX}${feedName}_`
	const verboseLogging = importerLogger.isLevelEnabled('trace')
	const localServer = createServer((_req, res) => {
		res.setHeader('content-type', 'application/zip')
		res.end(feedZip)
	})
	await new Promise<void>((resolve) => {
		localServer.listen(0, '127.0.0.1', resolve)
	})
	const address = localServer.address() as AddressInfo
	let result
	try {
		result = await importGtfsAtomically({
			logger: importerLogger,
			downloadScriptVerbose: verboseLogging,
			connectDownloadScriptToStdout: verboseLogging,
			importScriptVerbose: verboseLogging,
			connectImportScriptToStdout: verboseLogging,
			pgOpts: getPgOpts(),
			databaseNamePrefix,
			gtfsDownloadUrl: `http://127.0.0.1:${address.port}/gtfs.zip`,
			gtfsDownloadUserAgent:
				process.env.SCHEDULE_FETCHING_USER_AGENT ??
				`${pkg.name} v${pkg.version}`,
			gtfstidyBeforeImport: false,
			// Keep every successful version until its ZIP is archived and the lease
			// policy can run. Databases absent from the successful-import ledger are
			// unfinished imports and should be cleaned up by the importer.
			determineDbsToRetain: (imports) => imports.map(({ dbName }) => dbName),
			gtfsPostprocessingDPath: POSTPROCESSING_D_PATH,
		})
	} finally {
		await new Promise<void>((resolve, reject) => {
			localServer.close((error) => {
				if (error) reject(error)
				else resolve()
			})
		})
	}
	dataImported.set({ feed_name: feedName }, result.importSkipped ? 0 : 1)
	if (result.importDurationMs !== null) {
		importDurationSeconds.observe(
			{ feed_name: feedName },
			result.importDurationMs / 1000,
		)
	}
	return result
}

const restoreHistoryPins = async (
	scheduleFeedName: string,
	pins: HistorySchedulePin[],
	access: {
		config: HistoryPinConfig
		read: HistoryObjectReader
	} | null = historyConfig && readHistoryObject
		? { config: historyConfig, read: readHistoryObject }
		: null,
) => {
	if (!access || !pins.length) return
	ok(pins.length <= 3, 'history_pin_capacity')
	const { config, read } = access
	const archives = await listScheduleFeedArchives()
	const current = await queryImportedScheduleFeedVersions({ scheduleFeedName })
	for (const pin of [
		...new Map(pins.map((pin) => [pin.digest, pin])).values(),
	]) {
		const equivalent = pins.filter(
			(candidate) => candidate.digest === pin.digest,
		)
		ok(
			equivalent.every(
				(candidate) => candidate.archiveSha256 === pin.archiveSha256,
			),
			'history_pin_archive_conflict',
		)
		if (
			archives.some((archive) => archive.feedDigest === pin.digest) &&
			current.some((database) => database.feedDigest === pin.digest)
		)
			continue
		const db = await connectToPostgres()
		try {
			// Separate from the normal request lease lock: downloads and imports
			// must not hold up GET /feeds requests while a digest is recovered.
			await withScheduleFeedDigestLock(
				db,
				`history-recovery:${pin.digest}`,
				async () => {
					const available = await queryImportedScheduleFeedVersions({
						scheduleFeedName,
					})
					const stored = await listScheduleFeedArchives()
					if (
						stored.some((archive) => archive.feedDigest === pin.digest) &&
						available.some((database) => database.feedDigest === pin.digest)
					)
						return
					let acknowledged: HistorySchedulePin | undefined
					for (const candidate of equivalent) {
						if (await read(candidate.key + '.archived', 2048)) {
							acknowledged = candidate
							break
						}
					}
					ok(acknowledged, 'history_pin_archive_not_acknowledged')
					const archive = await readPinnedScheduleArchive(
						config,
						acknowledged,
						read,
					)
					await verifyHistoryImportDigest(archive, POSTPROCESSING_D_PATH)
					const existing = available.find(
						(database) => database.feedDigest === pin.digest,
					)
					const imported =
						existing ??
						(
							await importDownloadedScheduleFeed({
								feedName: scheduleFeedName,
								feedZip: archive.feedZip,
							})
						).newImport
					ok(imported, 'history_pin_import_missing')
					const name = 'name' in imported ? imported.name : imported.dbName
					ok(
						imported.feedDigest === pin.digest,
						'history_pin_import_digest_mismatch',
					)
					const latest = stored[0]
					ok(latest, 'history_pin_latest_upstream_missing')
					const importedAt = Math.min(
						archive.observedAt,
						Math.floor(Date.parse(latest.importedAt) / 1000) - 1,
					)
					await storeRestoredScheduleFeedArchive({
						dbName: name,
						feedDigest: pin.digest,
						feedZip: archive.feedZip,
						importedAt,
						etag: null,
						lastModified: null,
					})
					scheduleLogger.info(
						{ feedDigest: pin.digest, serviceDate: pin.serviceDate },
						'restored exact history-pinned schedule',
					)
				},
			)
		} finally {
			await db.end()
		}
	}
}

const pruneScheduleFeedVersions = async (
	scheduleFeedName: string,
	protectedDigests: ReadonlySet<string> = new Set(),
) => {
	const current = await queryImportedScheduleFeedVersions({
		scheduleFeedName,
	})
	const [latest] = current
	if (!latest) return current

	const obsolete = current.filter(({ name }) => name !== latest.name)
	if (obsolete.length === 0) return current

	const db = await connectToPostgres()
	try {
		for (const { feedDigest, name } of obsolete) {
			if (protectedDigests.has(feedDigest)) continue
			await withScheduleFeedDigestLock(db, feedDigest, async (client) => {
				if (
					feedDigest !== latest.feedDigest &&
					(await isScheduleFeedDigestRetained(
						client,
						feedDigest,
						latest.feedDigest,
					))
				) {
					return
				}
				scheduleLogger.info(
					{ feedDigest, scheduleDatabaseName: name },
					'pruning unleased schedule feed version',
				)
				await client.query(pgFormat('DROP DATABASE %I WITH (FORCE)', name))
				await client.query('BEGIN')
				try {
					await client.query(
						'DELETE FROM latest_successful_imports WHERE db_name = $1',
						[name],
					)
					await deleteScheduleFeedArchiveByDatabaseName(name, client)
					await client.query('COMMIT')
				} catch (error) {
					await client.query('ROLLBACK')
					throw error
				}
			})
		}
	} finally {
		await db.end()
	}
	return await queryImportedScheduleFeedVersions({ scheduleFeedName })
}

interface StartRefreshingScheduleFeedConfig {
	onImportDone: (payload: {
		currentDatabases: ScheduleFeedDatabase[]
	}) => Promise<void> | void
	scheduleFeedName: string
	scheduleFeedUrl: string
}

const startRefreshingScheduleFeed = (
	cfg: StartRefreshingScheduleFeedConfig,
) => {
	const { scheduleFeedName, scheduleFeedUrl, onImportDone } = cfg
	ok(scheduleFeedName, 'scheduleFeedName')
	ok(scheduleFeedUrl, 'scheduleFeedUrl')
	ok(onImportDone, 'onImportDone')

	let keepRefreshing = true
	let waitTimer: NodeJS.Timeout | null = null
	let isReady = false
	let lastSuccessfulCheckAt = 0

	void (async () => {
		await ensureScheduleFeedStore()
		const existing = await queryImportedScheduleFeedVersions({
			scheduleFeedName,
		})
		if (existing.length > 0) {
			isReady = true
			const persistedLastCheck = await getLatestScheduleFeedCheck()
			lastSuccessfulCheckAt = persistedLastCheck?.getTime() ?? 0
			if (lastSuccessfulCheckAt > 0) {
				scheduleFeedLastCheckedTimestamp.set(
					{ feed_name: scheduleFeedName },
					lastSuccessfulCheckAt / 1000,
				)
			}
			await onImportDone({ currentDatabases: existing })
		}

		while (keepRefreshing) {
			const startedAt = performance.now()
			try {
				// If discovery fails, leave the imported versions untouched. In
				// particular, never prune a pin merely because S3 is unavailable.
				const pins =
					historyConfig && readHistoryObject
						? await readActiveHistoryPins(historyConfig, readHistoryObject)
						: []
				const protectedDigests = new Set(pins.map((pin) => pin.digest))
				const reconcileVersions = async () => {
					try {
						await restoreHistoryPins(scheduleFeedName, pins)
					} catch (error) {
						// Discovery succeeded, so these pins are protected even when
						// a ZIP cannot be recovered. Keep unrelated upstream serving
						// current and apply its normal bounded lease policy.
						const currentDatabases = await pruneScheduleFeedVersions(
							scheduleFeedName,
							protectedDigests,
						)
						await onImportDone({ currentDatabases })
						throw error
					}
					return pruneScheduleFeedVersions(scheduleFeedName, protectedDigests)
				}
				const download = await downloadScheduleFeed({
					feedName: scheduleFeedName,
					gtfsDownloadUrl: scheduleFeedUrl,
				})

				let currentDatabases = existing
				if (download.changed) {
					const result = await importDownloadedScheduleFeed({
						feedZip: download.feedZip,
						feedName: scheduleFeedName,
					})
					currentDatabases = await queryImportedScheduleFeedVersions({
						scheduleFeedName,
					})
					const imported = result.newImport
						? {
								name: result.newImport.dbName,
								feedDigest: result.newImport.feedDigest,
								importedAt: result.newImport.importedAt,
							}
						: currentDatabases[0]
					ok(imported, 'schedule import did not produce an imported database')
					await storeScheduleFeedArchive({
						dbName: imported.name,
						etag: download.etag,
						feedDigest: imported.feedDigest,
						feedZip: download.feedZip,
						importedAt: imported.importedAt,
						lastModified: download.lastModified,
					})
					currentDatabases = await reconcileVersions()
					if (!result.importSkipped) {
						scheduleFeedLastImportedTimestamp.set(
							{ feed_name: scheduleFeedName },
							imported.importedAt,
						)
					}
				} else {
					dataImported.set({ feed_name: scheduleFeedName }, 0)
					currentDatabases = await reconcileVersions()
					const checkedAt = await markLatestScheduleFeedChecked()
					ok(
						checkedAt,
						'unchanged schedule feed has no archived successful version',
					)
					lastSuccessfulCheckAt = checkedAt.getTime()
				}

				if (download.changed) {
					const persistedLastCheck = await getLatestScheduleFeedCheck()
					ok(
						persistedLastCheck,
						'imported schedule feed has no check timestamp',
					)
					lastSuccessfulCheckAt = persistedLastCheck.getTime()
				}
				scheduleFeedLastCheckedTimestamp.set(
					{ feed_name: scheduleFeedName },
					lastSuccessfulCheckAt / 1000,
				)
				await publishCloudWatchMetrics([
					{
						MetricName: 'ScheduleRefreshSuccess',
						Dimensions: feedNameDimension(scheduleFeedName),
						Unit: 'Count',
						Value: 1,
					},
					{
						MetricName: 'ScheduleAgeSeconds',
						Dimensions: feedNameDimension(scheduleFeedName),
						Unit: 'Seconds',
						Value: Math.max(0, (Date.now() - lastSuccessfulCheckAt) / 1000),
					},
				])
				isReady = currentDatabases.length > 0
				await onImportDone({ currentDatabases })
			} catch (error) {
				scheduleFeedRefreshFailures.inc({ feed_name: scheduleFeedName })
				await publishCloudWatchMetrics([
					{
						MetricName: 'ScheduleRefreshSuccess',
						Dimensions: feedNameDimension(scheduleFeedName),
						Unit: 'Count',
						Value: 0,
					},
					{
						MetricName: 'ScheduleAgeSeconds',
						Dimensions: feedNameDimension(scheduleFeedName),
						Unit: 'Seconds',
						Value:
							lastSuccessfulCheckAt > 0
								? (Date.now() - lastSuccessfulCheckAt) / 1000
								: STALE_AFTER_MS / 1000 + 1,
					},
				])
				scheduleLogger.error(
					{ error, scheduleFeedName },
					'failed to refresh GTFS Schedule feed; retaining last successful version',
				)
			}

			const timePassedMs = performance.now() - startedAt
			const waitMs = Math.max(
				FETCH_INTERVAL_MS - timePassedMs,
				FETCH_INTERVAL_MIN_MS,
			)
			await new Promise<void>((resolve) => {
				waitTimer = setTimeout(resolve, waitMs)
			})
		}
	})().catch((error: unknown) => {
		scheduleLogger.error(
			{ error, scheduleFeedName },
			'schedule refresh loop stopped unexpectedly',
		)
	})

	const stopRefreshing = () => {
		keepRefreshing = false
		if (waitTimer !== null) clearTimeout(waitTimer)
	}
	const checkIfHealthy = () =>
		Promise.resolve(
			lastSuccessfulCheckAt > 0 &&
				Date.now() - lastSuccessfulCheckAt <= STALE_AFTER_MS,
		)
	const checkIfReady = () => Promise.resolve(isReady)

	return {
		stopRefreshing,
		checkIfHealthy,
		checkIfReady,
	}
}

export {
	importDownloadedScheduleFeed,
	pruneScheduleFeedVersions,
	queryImportedScheduleFeedVersions,
	restoreHistoryPins,
	startRefreshingScheduleFeed,
}
