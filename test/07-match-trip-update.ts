import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import type { QueryConfig } from 'pg'
import { Pool } from 'pg'

import type {
	StopTimeUpdate,
	TripUpdate,
	VehiclePosition,
} from '../lib/types.js'
import { createLogger } from '../lib/logger.js'
import { createMatchTripUpdate } from '../lib/match-trip-update.js'
import { createMatchVehiclePosition } from '../lib/match-vehicle-position.js'
import gtfsRtBindings from '../lib/mta-gtfs-realtime.pb.js'

const queryForStops = async (
	t: TestContext,
	stopTimeUpdates: StopTimeUpdate[],
) => {
	const db = new Pool()
	t.after(() => db.end())
	const queries: QueryConfig[] = []
	// Exercise the real query builder without opening a database connection.
	t.mock.method(db, 'query', (query: QueryConfig) => {
		queries.push(query)
		return Promise.resolve({ rows: [] })
	})
	const { matchTripUpdate } = createMatchTripUpdate({
		db,
		logger: createLogger('test-match-trip-update', 'silent'),
		scheduleFeedDigest: 'stop-selection-test',
		scheduleFeedDigestSlice: 'stop-selection-test',
	})
	const tripUpdate: TripUpdate = {
		trip: {
			trip_id: '103550_7..S',
			start_date: '20260925',
			start_time: '17:15:32',
			route_id: '7',
		},
		stop_time_update: stopTimeUpdates,
	}
	const original = structuredClone(tripUpdate)
	strictEqual(await matchTripUpdate(tripUpdate), null)
	deepStrictEqual(tripUpdate, original)
	return queries
}

// Without a match, a stop_sequence query (exact, by suffix & by prefix) is retried without stop_sequence.
const assertQueriesWithThenWithoutSequence = (
	queries: QueryConfig[],
	stopId: string,
	stopSequence: number,
) => {
	strictEqual(queries.length, 6)
	for (const query of queries) {
		ok(
			Buffer.byteLength(query.name ?? '') <= 63,
			'prepared statement name must not be truncated',
		)
	}
	for (const query of queries.slice(0, 3)) {
		strictEqual(query.values?.[1], stopId)
		strictEqual(query.values?.[5], stopSequence)
		strictEqual(query.name?.endsWith('_stop_id_stop_seq'), true)
	}
	for (const query of queries.slice(3)) {
		strictEqual(query.values?.[1], stopId)
		strictEqual(query.name?.endsWith('_stop_id'), true)
	}
}

test('TripUpdate matching prefers a later stop with a sequence', async (t) => {
	const queries = await queryForStops(t, [
		{ stop_id: '705S' },
		{ stop_id: '706S', stop_sequence: 2 },
	])
	assertQueriesWithThenWithoutSequence(queries, '706S', 2)
})

for (const kind of ['trip-update', 'vehicle-position'] as const) {
	for (const matched of [true, false]) {
		test(`${kind} ${matched ? 'omits a changing start_time after matching' : 'preserves start_time without a schedule match'}`, async (t) => {
			const db = new Pool()
			t.after(() => db.end())
			t.mock.method(db, 'query', () =>
				Promise.resolve({
					rows: matched
						? [{ trip_id: 'schedule-trip', stop_id: '705S', stop_sequence: 1 }]
						: [],
				}),
			)
			const cfg = {
				db,
				logger: createLogger('test-start-time', 'silent'),
				scheduleFeedDigest: 'start-time-test',
				scheduleFeedDigestSlice: 'start-time-test',
			}
			for (const start_time of ['17:15:32', '17:16:02', '25:15:32']) {
				const trip = {
					trip_id: '103550_7..S',
					start_date: '20260925',
					start_time,
					route_id: '7',
				}
				if (kind === 'trip-update') {
					const update: TripUpdate = {
						trip,
						stop_time_update: [{ stop_id: '705S', stop_sequence: 1 }],
					}
					await createMatchTripUpdate(cfg).matchTripUpdate(update)
				} else {
					const position: VehiclePosition = {
						trip,
						stop_id: '705S',
						current_stop_sequence: 1,
					}
					await createMatchVehiclePosition(cfg).matchVehiclePosition(position)
				}
				strictEqual(trip.start_time, matched ? undefined : start_time)
				strictEqual(trip.trip_id, matched ? 'schedule-trip' : '103550_7..S')
				strictEqual(trip.start_date, '20260925')
			}
		})
	}
}

test('TripUpdate matching preserves a first stop with sequence zero', async (t) => {
	const queries = await queryForStops(t, [
		{ stop_id: '705S', stop_sequence: 0 },
		{ stop_id: '706S', stop_sequence: 1 },
	])
	assertQueriesWithThenWithoutSequence(queries, '705S', 0)
})

test('TripUpdate matching falls back to stop_id when stop_sequence does not match the schedule', async (t) => {
	const db = new Pool()
	t.after(() => db.end())
	// A rerouted trip: the Realtime feed numbers its stops from 1, the Schedule trip starts one stop earlier.
	const scheduleStopTimes = ['704S', '705S', '706S'].map((stop_id, i) => ({
		date: '2026-09-25',
		trip_id: 'BFA26GEN-7001-Weekday-00_103550_7..S',
		stop_id,
		stop_sequence: i + 1,
		t_arrival: `2026-09-25T17:${String(16 + i).padStart(2, '0')}:00-04:00`,
		t_departure: `2026-09-25T17:${String(16 + i).padStart(2, '0')}:00-04:00`,
	}))
	t.mock.method(db, 'query', (query: QueryConfig) =>
		Promise.resolve({
			rows:
				query.name?.endsWith('_stop_seq') || !query.name?.includes('by_suffix')
					? []
					: scheduleStopTimes,
		}),
	)
	const { matchTripUpdate } = createMatchTripUpdate({
		db,
		logger: createLogger('test-match-trip-update', 'silent'),
		scheduleFeedDigest: 'stop-sequence-fallback-test',
		scheduleFeedDigestSlice: 'stop-sequence-fallback-test',
	})
	const tripUpdate: TripUpdate = {
		trip: {
			trip_id: '103550_7..S',
			start_date: '20260925',
			route_id: '7',
		},
		stop_time_update: [
			{ stop_id: '705S', stop_sequence: 1 },
			{ stop_id: '706S', stop_sequence: 2 },
		],
	}
	await matchTripUpdate(tripUpdate)
	strictEqual(tripUpdate.trip.trip_id, 'BFA26GEN-7001-Weekday-00_103550_7..S')
	deepStrictEqual(
		tripUpdate.stop_time_update?.map((sTU) => sTU.stop_sequence),
		[2, 3],
	)
})

test('TripUpdate matching falls back when no stop has both ID and sequence', async (t) => {
	const queries = await queryForStops(t, [
		{ stop_sequence: 1 },
		{ stop_id: '705S' },
		{ stop_id: '706S' },
	])
	strictEqual(queries.length, 3)
	for (const query of queries) {
		strictEqual(query.values?.[1], '705S')
		strictEqual(query.name?.endsWith('_stop_id'), true)
	}
})

test('TripUpdate matching does not query without a stop ID', async (t) => {
	const queries = await queryForStops(t, [{ stop_sequence: 1 }])
	deepStrictEqual(queries, [])
})

// The L's Realtime trip IDs lack the path identifier that the Schedule's trip IDs end with.
const L_REALTIME_TRIP_ID = '078800_L..S'
const L_SCHEDULE_TRIP_ID = 'BFA26GEN-L028-Saturday-00_078800_L..S01R'

const matchLTripUpdate = async (
	t: TestContext,
	candidateTripIds: string[],
	realtimeTripId = L_REALTIME_TRIP_ID,
) => {
	const db = new Pool()
	t.after(() => db.end())
	const scheduleStopTimes = ['L06S', 'L08S', 'L10S'].map((stop_id, i) => ({
		date: '2026-10-31',
		trip_id: L_SCHEDULE_TRIP_ID,
		stop_id,
		stop_sequence: i + 1,
		t_arrival: `2026-10-31T13:${String(8 + i * 2).padStart(2, '0')}:00-04:00`,
		t_departure: `2026-10-31T13:${String(8 + i * 2).padStart(2, '0')}:00-04:00`,
	}))
	const queries: QueryConfig[] = []
	t.mock.method(db, 'query', (query: QueryConfig) => {
		queries.push(query)
		let rows: unknown[] = []
		if (query.name?.includes('by_prefix_candidates')) {
			rows = candidateTripIds.map((trip_id) => ({
				date: '2026-10-31',
				trip_id,
			}))
		} else if (query.values?.[3] === L_SCHEDULE_TRIP_ID) {
			rows = scheduleStopTimes
		}
		return Promise.resolve({ rows })
	})
	const { matchTripUpdate } = createMatchTripUpdate({
		db,
		logger: createLogger('test-match-trip-update', 'silent'),
		scheduleFeedDigest: 'prefix-test',
		scheduleFeedDigestSlice: 'prefix-test',
	})
	const tripUpdate: TripUpdate = {
		trip: {
			trip_id: realtimeTripId,
			start_date: '20261031',
			route_id: 'L',
		},
		stop_time_update: [
			{ stop_id: 'L08S', stop_sequence: 2 },
			{ stop_id: 'L10S', stop_sequence: 3 },
		],
	}
	await matchTripUpdate(tripUpdate)
	return { tripUpdate, queries }
}

test('TripUpdate matching falls back to a unique trip_id prefix match', async (t) => {
	const { tripUpdate, queries } = await matchLTripUpdate(t, [
		L_SCHEDULE_TRIP_ID,
	])
	strictEqual(tripUpdate.trip.trip_id, L_SCHEDULE_TRIP_ID)
	deepStrictEqual(
		tripUpdate.stop_time_update?.map((sTU) => sTU.stop_sequence),
		[2, 3],
	)

	// exact, by suffix, by prefix (candidates), by prefix (unique candidate)
	strictEqual(queries.length, 4)
	const [candidatesQuery, prefixQuery] = queries.slice(2)
	ok(candidatesQuery.text.includes('SELECT DISTINCT'))
	ok(candidatesQuery.text.includes('strpos(trip_id, $4) > 0'))
	strictEqual(candidatesQuery.values?.[0], 'L')
	strictEqual(candidatesQuery.values?.[1], 'L08S')
	strictEqual(candidatesQuery.values?.[2], '2026-10-31')
	strictEqual(candidatesQuery.values?.[3], '_078800_L..S')
	// 2 candidates suffice to detect ambiguity.
	strictEqual(candidatesQuery.values?.[4], 2)
	strictEqual(candidatesQuery.values?.[5], 2)
	strictEqual(prefixQuery.values?.[3], L_SCHEDULE_TRIP_ID)
	strictEqual(prefixQuery.values?.[1], 'L08S')
	strictEqual(prefixQuery.values?.[5], 2)
})

test('TripUpdate matching does not match an ambiguous trip_id prefix', async (t) => {
	const { tripUpdate, queries } = await matchLTripUpdate(t, [
		L_SCHEDULE_TRIP_ID,
		'BFA26GEN-L028-Saturday-00_078800_L..S02R',
	])
	strictEqual(tripUpdate.trip.trip_id, L_REALTIME_TRIP_ID)
	// The candidates are never queried individually, neither with nor without stop_sequence.
	strictEqual(
		queries.filter((q) => q.values?.[3] === L_SCHEDULE_TRIP_ID).length,
		0,
	)
	strictEqual(
		queries.filter((q) => q.name?.includes('by_prefix_candidates')).length,
		2,
	)
})

test('TripUpdate matching does not prefix-match a trip_id with a path', async (t) => {
	const { tripUpdate, queries } = await matchLTripUpdate(
		t,
		[L_SCHEDULE_TRIP_ID],
		'078800_L..S01',
	)
	strictEqual(tripUpdate.trip.trip_id, '078800_L..S01')
	strictEqual(queries.filter((q) => q.name?.includes('by_prefix')).length, 0)
})

const { ScheduleRelationship: TripScheduleRelationship } =
	gtfsRtBindings.transit_realtime.TripDescriptor
const { ScheduleRelationship: StopTimeUpdateScheduleRelationship } =
	gtfsRtBindings.transit_realtime.TripUpdate.StopTimeUpdate

// A schedule database whose rows depend on the query, without opening a connection.
const mockScheduleDb = (
	t: TestContext,
	respond: (query: QueryConfig) => unknown[],
) => {
	const db = new Pool()
	t.after(() => db.end())
	t.mock.method(db, 'query', (query: QueryConfig) =>
		Promise.resolve({ rows: respond(query) }),
	)
	return db
}

const epoch = (iso: string) => Math.round(Date.parse(iso) / 1000)

// The southbound D runs through Fort Hamilton Pkwy, 50 St & 55 St, which MTA's Realtime feed omits from the train's path.
const D_SCHEDULE_TRIP_ID = 'BFA26GEN-D044-Sunday-00_062850_D..S07R'
const D_SCHEDULE_STOP_TIMES = [
	['R36S', '11:32:00'],
	['B12S', '11:36:00'],
	['B13S', '11:40:00'],
	['B14S', '11:41:30'],
	['B15S', '11:43:30'],
	['B16S', '11:45:00'],
	['B17S', '11:47:00'],
].map(([stop_id, time], i) => ({
	date: '2026-12-20',
	trip_id: D_SCHEDULE_TRIP_ID,
	stop_id,
	stop_sequence: 23 + i,
	t_arrival: `2026-12-20T${time}-05:00`,
	t_departure: `2026-12-20T${time}-05:00`,
}))

test('TripUpdate matching marks scheduled stops omitted from the path as SKIPPED', async (t) => {
	const db = mockScheduleDb(t, (query) =>
		query.name?.includes('by_suffix') ? D_SCHEDULE_STOP_TIMES : [],
	)
	const { matchTripUpdate } = createMatchTripUpdate({
		db,
		logger: createLogger('test-match-trip-update', 'silent'),
		scheduleFeedDigest: 'skipped-test',
		scheduleFeedDigestSlice: 'skipped-test',
	})
	const tripUpdate: TripUpdate = {
		trip: {
			trip_id: '062850_D..S07R',
			start_date: '20261220',
			route_id: 'D',
		},
		// MTA numbers the stops along the train's path, which leaves out B13S–B15S.
		stop_time_update: [
			{
				stop_id: 'B12S',
				stop_sequence: 23,
				arrival: { time: epoch('2026-12-20T11:36:05-05:00') },
			},
			{
				stop_id: 'B16S',
				stop_sequence: 24,
				arrival: { time: epoch('2026-12-20T11:41:12-05:00') },
			},
		],
	}
	await matchTripUpdate(tripUpdate)

	strictEqual(tripUpdate.trip.trip_id, D_SCHEDULE_TRIP_ID)
	deepStrictEqual(
		tripUpdate.stop_time_update?.map(
			({ stop_id, stop_sequence, schedule_relationship }) => [
				stop_id,
				stop_sequence,
				schedule_relationship,
			],
		),
		[
			['B12S', 24, StopTimeUpdateScheduleRelationship.SCHEDULED],
			['B13S', 25, StopTimeUpdateScheduleRelationship.SKIPPED],
			['B14S', 26, StopTimeUpdateScheduleRelationship.SKIPPED],
			['B15S', 27, StopTimeUpdateScheduleRelationship.SKIPPED],
			['B16S', 28, StopTimeUpdateScheduleRelationship.SCHEDULED],
		],
		'only stops between two listed ones are SKIPPED, not R36S before or B17S after',
	)
	const [b12s, b13s, , , b16s] = tripUpdate.stop_time_update ?? []
	strictEqual(b12s.arrival?.delay, 5)
	strictEqual(b16s.arrival?.delay, -228)
	strictEqual(b13s.arrival, undefined)
	// Matched SCHEDULED trips keep relying on the consumer's own Schedule times.
	strictEqual(b16s.arrival?.scheduled_time, undefined)
})

test('VehiclePosition matching falls back to stop_id when current_stop_sequence does not match the schedule', async (t) => {
	const db = mockScheduleDb(t, (query) => {
		if (query.name?.endsWith('_stop_seq')) return []
		if (query.name?.includes('by_prefix_candidates')) {
			return [{ date: '2026-12-20', trip_id: D_SCHEDULE_TRIP_ID }]
		}
		if (query.values?.[3] === D_SCHEDULE_TRIP_ID) {
			return [
				{ trip_id: D_SCHEDULE_TRIP_ID, stop_id: 'B16S', stop_sequence: 28 },
			]
		}
		return []
	})
	const { matchVehiclePosition } = createMatchVehiclePosition({
		db,
		logger: createLogger('test-match-vehicle-position', 'silent'),
		scheduleFeedDigest: 'vp-sequence-test',
		scheduleFeedDigestSlice: 'vp-sequence-test',
	})
	const vehiclePosition: VehiclePosition = {
		trip: {
			trip_id: '062850_D..S',
			start_date: '20261220',
			start_time: '10:28:30',
			route_id: 'D',
		},
		stop_id: 'B16S',
		// along the train's path, which skips 3 scheduled stops
		current_stop_sequence: 24,
	}
	await matchVehiclePosition(vehiclePosition)
	strictEqual(vehiclePosition.trip.trip_id, D_SCHEDULE_TRIP_ID)
	strictEqual(
		vehiclePosition.trip.schedule_relationship,
		TripScheduleRelationship.SCHEDULED,
	)
	strictEqual(vehiclePosition.trip.start_time, undefined)
})

// A rerouted 2 train that only a Schedule feed version published later in the day has.
const NEWER_TRIP_ID = 'L0S2-2-3049-S21_055550_2..N01X128'
const NEWER_STOP_TIMES = [
	['247N', '09:14:00'],
	['246N', '09:16:00'],
	['204N', '09:30:00'],
].map(([stop_id, time], i) => ({
	date: '2026-12-20',
	trip_id: NEWER_TRIP_ID,
	stop_id,
	stop_sequence: 1 + i,
	t_arrival: `2026-12-20T${time}-05:00`,
	t_departure: `2026-12-20T${time}-05:00`,
}))

const newTripMatchers = (
	t: TestContext,
	{ ownHasTrip = false }: { ownHasTrip?: boolean } = {},
) => {
	const own = mockScheduleDb(t, (query) =>
		ownHasTrip && query.name === 'v2_schedule_trip'
			? [{ trip_id: NEWER_TRIP_ID, trip_headsign: 'elsewhere' }]
			: [],
	)
	const newest = mockScheduleDb(t, (query) => {
		if (query.name === 'v2_schedule_trip') {
			return query.values?.[0] === NEWER_TRIP_ID
				? [
						{
							trip_id: NEWER_TRIP_ID,
							trip_headsign: 'Wakefield-241 St',
							direction_id: 0,
						},
					]
				: []
		}
		if (!query.name?.includes('by_suffix')) return []
		// a single stop_time when matching a VehiclePosition
		return query.name.startsWith('v2_st_')
			? NEWER_STOP_TIMES.filter(({ stop_id }) => stop_id === query.values?.[1])
			: NEWER_STOP_TIMES
	})
	const cfg = {
		db: own,
		logger: createLogger('test-new-trip', 'silent'),
		scheduleFeedDigest: 'older',
		scheduleFeedDigestSlice: 'o',
		newestSchedule: () => ({
			db: newest,
			scheduleFeedDigest: 'newest',
			scheduleFeedDigestSlice: 'n',
		}),
	}
	return {
		...createMatchTripUpdate(cfg),
		...createMatchVehiclePosition(cfg),
	}
}

const rerouted2TripUpdate = (): TripUpdate => ({
	trip: {
		trip_id: '055550_2..N01X128',
		start_date: '20261220',
		start_time: '09:14:33',
		route_id: '2',
	},
	stop_time_update: [
		{
			stop_id: '247N',
			stop_sequence: 1,
			departure: { time: epoch('2026-12-20T09:14:33-05:00') },
		},
		// not in the newer schedule trip either
		{
			stop_id: '999N',
			stop_sequence: 2,
			arrival: { time: epoch('2026-12-20T09:15:00-05:00') },
		},
		{
			stop_id: '246N',
			stop_sequence: 3,
			arrival: { time: epoch('2026-12-20T09:16:40-05:00') },
		},
		// without any time
		{ stop_id: '204N', stop_sequence: 4 },
	],
})

test('TripUpdate matching publishes a train only the newest schedule has as a NEW trip', async (t) => {
	const { matchTripUpdate } = newTripMatchers(t)
	const tripUpdate = rerouted2TripUpdate()
	await matchTripUpdate(tripUpdate, {
		now: epoch('2026-12-20T09:15:00-05:00') * 1000,
	})

	strictEqual(tripUpdate.trip.trip_id, NEWER_TRIP_ID)
	strictEqual(
		tripUpdate.trip.schedule_relationship,
		TripScheduleRelationship.NEW,
	)
	strictEqual(tripUpdate.trip.start_time, undefined)
	strictEqual(tripUpdate.trip_properties?.trip_headsign, 'Wakefield-241 St')
	// The consumer's Schedule feed lacks the trip, so the NEW trip carries its direction.
	strictEqual(tripUpdate.trip.direction_id, 0)
	// Its journey consists of the timed stops of the newer schedule trip, which carry their scheduled times.
	deepStrictEqual(
		tripUpdate.stop_time_update?.map(
			({ stop_id, stop_sequence, arrival, departure }) => [
				stop_id,
				stop_sequence,
				(arrival ?? departure)?.scheduled_time,
				(arrival ?? departure)?.delay,
			],
		),
		[
			['247N', 1, epoch('2026-12-20T09:14:00-05:00'), 33],
			['246N', 2, epoch('2026-12-20T09:16:00-05:00'), 40],
		],
	)
	strictEqual(tripUpdate.delay, 40)

	// The scheduled times survive encoding, unlike a BigInt int64, which protobufjs encodes as 0.
	const { TripUpdate: TripUpdateMessage } = gtfsRtBindings.transit_realtime
	const decoded = TripUpdateMessage.toObject(
		TripUpdateMessage.decode(
			TripUpdateMessage.encode(
				tripUpdate as Parameters<typeof TripUpdateMessage.encode>[0],
			).finish(),
		),
		{ longs: Number },
	) as TripUpdate
	strictEqual(
		decoded.stop_time_update?.[0].departure?.scheduled_time,
		epoch('2026-12-20T09:14:00-05:00'),
	)
})

test('TripUpdate matching does not publish a NEW trip whose trip_id the own schedule has', async (t) => {
	const { matchTripUpdate } = newTripMatchers(t, { ownHasTrip: true })
	const tripUpdate = rerouted2TripUpdate()
	const original = structuredClone(tripUpdate)
	strictEqual(await matchTripUpdate(tripUpdate), null)
	deepStrictEqual(tripUpdate, original)
})

test('VehiclePosition matching refers to the NEW trip of a train only the newest schedule has', async (t) => {
	const { matchVehiclePosition } = newTripMatchers(t)
	const vehiclePosition: VehiclePosition = {
		trip: {
			trip_id: '055550_2..N01X128',
			start_date: '20261220',
			start_time: '09:14:33',
			route_id: '2',
		},
		stop_id: '246N',
		current_stop_sequence: 3,
	}
	await matchVehiclePosition(vehiclePosition)
	strictEqual(vehiclePosition.trip.trip_id, NEWER_TRIP_ID)
	strictEqual(
		vehiclePosition.trip.schedule_relationship,
		TripScheduleRelationship.NEW,
	)
	strictEqual(vehiclePosition.trip.start_time, undefined)
})
