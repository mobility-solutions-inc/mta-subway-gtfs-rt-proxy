import { ok } from 'node:assert'
import { Counter, Gauge } from 'prom-client'

import type { FeedEntity, FeedMessage } from './types.js'
import { register as metricsRegister } from './metrics.js'
import gtfsRtBindings from './mta-gtfs-realtime.pb.js'
import { protobufLongToNumber } from './protobuf.js'

const { FULL_DATASET } =
	gtfsRtBindings.transit_realtime.FeedHeader.Incrementality

const aggregateFeedReady = new Gauge({
	name: 'aggregate_feed_ready_boolean',
	help: 'whether every configured source has initialized the aggregate feed',
	labelNames: ['feed_name', 'schedule_feed_digest'],
	registers: [metricsRegister],
})

const aggregateFeedSourceLastUpdateTimestamp = new Gauge({
	name: 'aggregate_feed_source_last_update_timestamp_seconds',
	help: 'UNIX timestamp of the latest source update included in aggregate state',
	labelNames: ['feed_name', 'schedule_feed_digest', 'source_feed_name'],
	registers: [metricsRegister],
})

const aggregateFeedEntities = new Gauge({
	name: 'aggregate_feed_entities',
	help: 'number of GTFS-Realtime entities in aggregate state',
	labelNames: [
		'feed_name',
		'schedule_feed_digest',
		'source_feed_name',
		'entity_type',
	],
	registers: [metricsRegister],
})

const aggregateFeedDuplicateEntities = new Counter({
	name: 'aggregate_feed_duplicate_semantic_entities_total',
	help: 'number of semantic entity collisions found across aggregate sources',
	labelNames: ['feed_name', 'entity_type'],
	registers: [metricsRegister],
})

class DuplicateAggregateEntityError extends Error {
	constructor(entityType: string, key: string, sourceNames: string[]) {
		super(
			`duplicate ${entityType} "${key}" in aggregate sources ${sourceNames.join(', ')}`,
		)
		this.name = 'DuplicateAggregateEntityError'
	}
}

interface AggregateFeedConfig {
	aggregateFeedName: string
	expectedSourceNames: string[]
	now?: () => number
	scheduleFeedDigestSlice: string
}

// How far a source's own clock may be from now for history to read that source.
const HISTORY_MAX_SOURCE_AGE_SECONDS = 120
const HISTORY_MAX_CLOCK_SKEW_SECONDS = 30

const isFresh = (feed: FeedMessage | undefined, now: number): boolean => {
	const timestamp = Number(feed?.header.timestamp)
	const age = now / 1000 - timestamp
	return (
		Number.isFinite(timestamp) &&
		timestamp > 0 &&
		age >= -HISTORY_MAX_CLOCK_SKEW_SECONDS &&
		age <= HISTORY_MAX_SOURCE_AGE_SECONDS
	)
}

const tripKey = (entity: FeedEntity): string | null => {
	const trip = entity.trip_update?.trip
	if (!trip?.trip_id) return null
	return [trip.trip_id, trip.start_date ?? '', trip.route_id ?? ''].join('|')
}

const vehicleKey = (entity: FeedEntity): string | null => {
	const vehicle = entity.vehicle
	if (!vehicle) return null
	if (vehicle.vehicle?.id) return vehicle.vehicle.id
	const trip = vehicle.trip
	if (!trip?.trip_id) return null
	return [trip.trip_id, trip.start_date ?? '', trip.route_id ?? ''].join('|')
}

const assertNoSemanticDuplicates = (
	aggregateFeedName: string,
	feedsBySourceName: ReadonlyMap<string, FeedMessage>,
) => {
	for (const [entityType, getKey] of [
		['trip-update', tripKey],
		['vehicle-position', vehicleKey],
	] as const) {
		const sourceNamesByKey = new Map<string, string[]>()
		for (const [sourceName, feed] of feedsBySourceName) {
			for (const entity of feed.entity) {
				const key = getKey(entity)
				if (key === null) continue
				const sourceNames = sourceNamesByKey.get(key) ?? []
				if (!sourceNames.includes(sourceName)) sourceNames.push(sourceName)
				sourceNamesByKey.set(key, sourceNames)
			}
		}
		for (const [key, sourceNames] of sourceNamesByKey) {
			if (sourceNames.length < 2) continue
			aggregateFeedDuplicateEntities.inc({
				feed_name: aggregateFeedName,
				entity_type: entityType,
			})
			throw new DuplicateAggregateEntityError(entityType, key, sourceNames)
		}
	}
}

const entityType = (entity: FeedEntity) => {
	if (entity.trip_update != null) return 'trip-update'
	if (entity.vehicle != null) return 'vehicle-position'
	if (entity.alert != null) return 'alert'
	return 'other'
}

const mergeFeeds = (
	aggregateFeedName: string,
	expectedSourceNames: string[],
	feedsBySourceName: ReadonlyMap<string, FeedMessage>,
	now: number,
): FeedMessage => {
	assertNoSemanticDuplicates(aggregateFeedName, feedsBySourceName)

	const sourceFeeds = expectedSourceNames.map((sourceName) => {
		const feed = feedsBySourceName.get(sourceName)
		ok(feed, `missing initialized aggregate source ${sourceName}`)
		return { feed, sourceName }
	})
	const newestSource = sourceFeeds.reduce((newest, candidate) => {
		const newestTimestamp = newest.feed.header.timestamp
			? protobufLongToNumber(newest.feed.header.timestamp)
			: 0
		const candidateTimestamp = candidate.feed.header.timestamp
			? protobufLongToNumber(candidate.feed.header.timestamp)
			: 0
		return candidateTimestamp > newestTimestamp ? candidate : newest
	})
	const nyctHeaders = sourceFeeds
		.map(({ feed }) => feed.header['.nyct_feed_header'])
		.filter((header) => header != null)
	const newestNyctHeader = newestSource.feed.header['.nyct_feed_header']
	const mergedNyctHeader =
		nyctHeaders.length === 0
			? undefined
			: {
					...(newestNyctHeader ?? nyctHeaders[0]),
					trip_replacement_period: nyctHeaders.flatMap(
						(header) => header?.trip_replacement_period ?? [],
					),
				}

	return {
		header: {
			...newestSource.feed.header,
			gtfs_realtime_version:
				newestSource.feed.header.gtfs_realtime_version ?? '2.0',
			incrementality: FULL_DATASET,
			timestamp: Math.floor(now / 1000),
			'.nyct_feed_header': mergedNyctHeader,
		},
		entity: sourceFeeds.flatMap(({ feed, sourceName }) =>
			feed.entity.map((entity) => ({
				...entity,
				id: `${sourceName}:${entity.id}`,
			})),
		),
	}
}

const createAggregateFeed = (cfg: AggregateFeedConfig) => {
	const {
		aggregateFeedName,
		expectedSourceNames,
		now = Date.now,
		scheduleFeedDigestSlice,
	} = cfg
	ok(aggregateFeedName, 'missing aggregateFeedName')
	ok(expectedSourceNames.length > 0, 'aggregate feed requires source feeds')
	ok(
		new Set(expectedSourceNames).size === expectedSourceNames.length,
		'aggregate source feed names must be unique',
	)

	const feedsBySourceName = new Map<string, FeedMessage>()
	const sourcesByAggregate = new WeakMap<
		FeedMessage,
		ReadonlyMap<string, FeedMessage>
	>()
	let ready = false
	const metricLabels = {
		feed_name: aggregateFeedName,
		schedule_feed_digest: scheduleFeedDigestSlice,
	}
	aggregateFeedReady.set(metricLabels, 0)

	const setSourceFeed = (
		sourceName: string,
		feedMessage: FeedMessage,
	): FeedMessage | null => {
		ok(
			expectedSourceNames.includes(sourceName),
			`unexpected aggregate source ${sourceName}`,
		)
		feedsBySourceName.set(sourceName, feedMessage)
		aggregateFeedSourceLastUpdateTimestamp.set(
			{
				...metricLabels,
				source_feed_name: sourceName,
			},
			now() / 1000,
		)
		for (const type of ['trip-update', 'vehicle-position', 'alert', 'other']) {
			aggregateFeedEntities.set(
				{
					...metricLabels,
					source_feed_name: sourceName,
					entity_type: type,
				},
				feedMessage.entity.filter((entity) => entityType(entity) === type)
					.length,
			)
		}

		const isReady = expectedSourceNames.every((name) =>
			feedsBySourceName.has(name),
		)
		if (!isReady) {
			ready = false
			aggregateFeedReady.set(metricLabels, 0)
			return null
		}

		try {
			const aggregate = mergeFeeds(
				aggregateFeedName,
				expectedSourceNames,
				feedsBySourceName,
				now(),
			)
			ready = true
			sourcesByAggregate.set(aggregate, new Map(feedsBySourceName))
			aggregateFeedReady.set(metricLabels, 1)
			return aggregate
		} catch (error: unknown) {
			ready = false
			aggregateFeedReady.set(metricLabels, 0)
			throw error
		}
	}

	return {
		// The sources whose feeds stopped updating, so history must not read them.
		// Null when history can read nothing: no aggregate, or no fresh source.
		// Check the clocks captured with the published message, not mutable pending
		// sources. Cooperative encoding may still be replacing an older buffer.
		staleHistorySources: (published: FeedMessage): string[] | null => {
			const sources = sourcesByAggregate.get(published)
			if (!ready || !sources) return null
			const stale = expectedSourceNames.filter(
				(name) => !isFresh(sources.get(name), now()),
			)
			return stale.length < expectedSourceNames.length ? stale : null
		},
		// The published message as if these sources had reported nothing. It keeps
		// the published clock, and drops their trip replacement periods as well: a
		// period without its trips would read as if every train had been canceled.
		withoutSources: (
			published: FeedMessage,
			sourceNames: readonly string[],
		): FeedMessage => {
			const sources = sourcesByAggregate.get(published)
			ok(sources, 'message was not published by this aggregate')
			return mergeFeeds(
				aggregateFeedName,
				expectedSourceNames.filter((name) => !sourceNames.includes(name)),
				sources,
				Number(published.header.timestamp) * 1000,
			)
		},
		getMissingSourceNames: () =>
			expectedSourceNames.filter((name) => !feedsBySourceName.has(name)),
		isReady: () => ready,
		setSourceFeed,
	}
}

export type { AggregateFeedConfig }
export { createAggregateFeed, DuplicateAggregateEntityError, mergeFeeds }
