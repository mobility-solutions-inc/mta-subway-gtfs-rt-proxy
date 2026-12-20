import { ok, strictEqual } from 'node:assert'
import { Gauge } from 'prom-client'

import type {
	FeedEntity,
	FeedMessage,
	MatchConfig,
	MatchOptions,
	RealtimeFeedName,
	ScheduleSource,
} from './types.js'
import { createApplyTripReplacementPeriods } from './apply-trip-replacement-periods.js'
import { connectToPostgres } from './db.js'
import { dropUnassignedVehiclePositions } from './drop-unassigned-vehicle-positions.js'
import { createLogger } from './logger.js'
import { createMatchAlert } from './match-alert.js'
import { createMatchTripUpdate } from './match-trip-update.js'
import { createMatchVehiclePosition } from './match-vehicle-position.js'
import { runMatching } from './matching-budget.js'
import { register as metricsRegister } from './metrics.js'
import gtfsRtBindings from './mta-gtfs-realtime.pb.js'
import { createStoreAndRestoreStopTimeUpdatesFromDb } from './restore-stoptimeupdates.js'
import { scheduleLookupCache } from './schedule-lookup-cache.js'

const MATCHING_LOG_LEVEL = process.env.LOG_LEVEL_MATCHING ?? 'warn'

// Upper bound for acquiring a connection & for each matching query. Without it, a query on a connection that died mid-flight never settles, which blocks the processing of the Realtime feed indefinitely.
const MATCH_DB_TIMEOUT_MS = process.env.MATCH_DB_TIMEOUT
	? parseInt(process.env.MATCH_DB_TIMEOUT) * 1000
	: 5 * 60 * 1000

const parseEncodedFeed = (feedEncoded: Uint8Array): FeedMessage => {
	// decode feed, validate NyctFeedHeader
	const feedMessage = gtfsRtBindings.transit_realtime.FeedMessage.toObject(
		gtfsRtBindings.transit_realtime.FeedMessage.decode(feedEncoded),
	) as FeedMessage

	const nyctFeedHeader = feedMessage.header['.nyct_feed_header']
	if (nyctFeedHeader) {
		ok(nyctFeedHeader, 'missing FeedMessage.header[".nyct_feed_header"]')

		const nyctSubwayVersion = nyctFeedHeader.nyct_subway_version
		strictEqual(
			nyctSubwayVersion,
			'1.0',
			'unsupported NyctFeedHeader.nyct_subway_version',
		)
	}

	return feedMessage
}

const _matchingTimeSeconds = new Gauge({
	name: 'feedmessage_matching_time_seconds',
	help: 'time needed to match an entire FeedMessage with the GTFS Schedule data',
	registers: [metricsRegister],
	labelNames: ['schedule_feed_digest'],
})

type CreateParseAndProcessFeedConfig = Pick<
	MatchConfig,
	'newestSchedule' | 'scheduleFeedDigest' | 'scheduleFeedDigestSlice'
> & {
	scheduleDatabaseName: string
}

const createParseAndProcessFeed = async (
	cfg: CreateParseAndProcessFeedConfig,
) => {
	const {
		scheduleDatabaseName,
		scheduleFeedDigest,
		scheduleFeedDigestSlice,
		newestSchedule,
		// todo: expect realtimeFeedName, pass through to matching fns
	} = cfg
	ok(scheduleDatabaseName, 'scheduleDatabaseName must not be empty')
	ok(scheduleFeedDigest, 'scheduleFeedDigest must not be empty')
	ok(scheduleFeedDigestSlice, 'scheduleFeedDigestSlice must not be empty')

	const db = await connectToPostgres({
		database: scheduleDatabaseName,
		connectionTimeoutMillis: MATCH_DB_TIMEOUT_MS,
		// client-side: settles the query even if the server never responds
		query_timeout: MATCH_DB_TIMEOUT_MS,
		// server-side: stops the abandoned query from consuming database resources
		statement_timeout: MATCH_DB_TIMEOUT_MS,
	})

	const { matchTripUpdate } = createMatchTripUpdate({
		scheduleFeedDigest,
		scheduleFeedDigestSlice,
		db,
		logger: createLogger('match-trip-update', MATCHING_LOG_LEVEL),
		metricsRegister,
		newestSchedule,
	})
	const { matchVehiclePosition } = createMatchVehiclePosition({
		scheduleFeedDigest,
		scheduleFeedDigestSlice,
		db,
		logger: createLogger('match-vehicle-position', MATCHING_LOG_LEVEL),
		metricsRegister,
		newestSchedule,
	})
	const { matchAlert } = createMatchAlert({
		scheduleFeedDigest,
		scheduleFeedDigestSlice,
		db,
		logger: createLogger('match-alert', MATCHING_LOG_LEVEL),
		metricsRegister,
	})

	const _logger = createLogger('match-feed-message', MATCHING_LOG_LEVEL)
	const matchFeedMessage = async (
		feedMessage: FeedMessage,
		opt: MatchOptions = {},
	) => {
		const { now, realtimeFeedName } = {
			now: Date.now(),
			realtimeFeedName: null,
			...opt,
		}

		const { header: feedHeader } = feedMessage
		const logCtx = {
			scheduleFeedDigest,
			realtimeFeedName,
			feedHeader,
		}

		const queueFeedEntityMatching = (
			feedEntity: FeedEntity,
			feedEntitiesIdx: number,
		) => {
			const _logCtx = {
				...logCtx,
				feedEntityId: feedEntity.id,
			}
			const matchFeedEntity = async () => {
				_logger.trace(
					{
						..._logCtx,
						feedEntitiesIdx,
						feedEntity,
					},
					'processing FeedEntity',
				)

				try {
					if (feedEntity.trip_update) {
						await matchTripUpdate(feedEntity.trip_update, {
							now,
							realtimeFeedName,
						})
					}
					if (feedEntity.vehicle) {
						await matchVehiclePosition(feedEntity.vehicle, {
							realtimeFeedName,
						})
					}
					if (feedEntity.alert) {
						await matchAlert(feedEntity.alert, {
							realtimeFeedName,
						})
					}
				} catch (err) {
					_logger.info(
						{
							..._logCtx,
							error: err,
							feedEntitiesIdx,
						},
						'failed to process FeedEntity',
					)
					return // suppress errors, to let other parallel matchFeedEntity() calls keep running
				}
				_logger.trace(
					{
						..._logCtx,
						feedEntitiesIdx,
					},
					'processed FeedEntity',
				)
			}

			return runMatching(matchFeedEntity)
		}

		const t0 = performance.now()
		await Promise.all(feedMessage.entity.map(queueFeedEntityMatching))
		const matchingTime = (performance.now() - t0) / 1000
		_matchingTimeSeconds.set(
			{
				schedule_feed_digest: scheduleFeedDigestSlice,
			},
			matchingTime,
		)
		_logger.debug(
			{
				...logCtx,
				matchingTime,
			},
			'matched FeedMessage',
		)
	}

	const {
		storeStopTimeUpdatesInDb,
		restoreStopTimeUpdatesFromDb,
		storeAndRestoreStopTimeUpdatesFromDb,
		startCleaningOldStoredStopTimeUpdates,
	} = createStoreAndRestoreStopTimeUpdatesFromDb({
		scheduleFeedDigest,
		scheduleFeedDigestSlice,
		db,
		logger: createLogger('store-stoptimeupdates', MATCHING_LOG_LEVEL),
		metricsRegister,
	})

	const applyTripReplacementPeriods = createApplyTripReplacementPeriods({
		scheduleFeedDigest,
		scheduleFeedDigestSlice,
		db,
		logger: createLogger('trip-replacement-periods', MATCHING_LOG_LEVEL),
		metricsRegister,
	})

	const parseAndProcessFeed = async (
		feedBuf: Uint8Array,
		realtimeFeedName: RealtimeFeedName = null,
	) => {
		const feedMessage = parseEncodedFeed(feedBuf)

		await storeAndRestoreStopTimeUpdatesFromDb(feedMessage, {
			realtimeFeedName,
		})
		await matchFeedMessage(feedMessage, {
			realtimeFeedName,
		})
		await applyTripReplacementPeriods(feedMessage, {
			realtimeFeedName,
		})
		// After the trip replacement periods, which treat every trip in the feed as running.
		dropUnassignedVehiclePositions(feedMessage)

		return feedMessage
	}

	// todo: allow disabling this
	const stopCleaningOldStopTimeUpdatesTimer =
		startCleaningOldStoredStopTimeUpdates()

	const stop = async () => {
		stopCleaningOldStopTimeUpdatesTimer()
		scheduleLookupCache.clear(db)
		await db.end()
	}

	const checkIfHealthy = async () => {
		await db.query('SELECT 1')
		_logger.trace('service seems healthy')
		return true
	}

	const scheduleSource: ScheduleSource = {
		db,
		scheduleFeedDigest,
		scheduleFeedDigestSlice,
	}

	return {
		scheduleSource,
		parseAndProcessFeed,
		stop,
		checkIfHealthy,
		matchTripUpdate,
		matchVehiclePosition,
		matchAlert,
		matchFeedMessage,
		storeStopTimeUpdatesInDb,
		restoreStopTimeUpdatesFromDb,
		storeAndRestoreStopTimeUpdatesFromDb,
		applyTripReplacementPeriods,
		startCleaningOldStoredStopTimeUpdates,
	}
}

export { parseEncodedFeed, createParseAndProcessFeed }
