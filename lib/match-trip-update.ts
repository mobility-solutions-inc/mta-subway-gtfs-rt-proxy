import { ok } from 'node:assert'
import { Counter, Summary } from 'prom-client'

import type {
	MatchConfig,
	MatchOptions,
	ProtobufLong,
	ScheduleSource,
	ScheduleStopTime,
	StopTimeEvent,
	StopTimeUpdate,
	TripUpdate,
} from './types.js'
import { register as metricsRegister } from './metrics.js'
import gtfsRtBindings from './mta-gtfs-realtime.pb.js'
import { protobufLongToBigInt, protobufLongToNumber } from './protobuf.js'
import { queryScheduleStopTimes } from './query-schedule-stop-times.js'
import { queryScheduleTrip } from './query-schedule-trip.js'

const { ScheduleRelationship: TripScheduleRelationship } =
	gtfsRtBindings.transit_realtime.TripDescriptor
const { ScheduleRelationship: StopTimeUpdateScheduleRelationship } =
	gtfsRtBindings.transit_realtime.TripUpdate.StopTimeUpdate

interface DelayEstimate {
	delay: number
	kind: 'arrival' | 'departure'
	stopTimeUpdatesIdx: number
}

const estimateDelayFromUpcomingArrivalOrDeparture = (
	tripUpdate: TripUpdate,
	now = Date.now(),
): DelayEstimate | null => {
	// find first arrival/departure that is in the future
	now = (now / 1000) | 0
	const stopTimeUpdates = tripUpdate.stop_time_update ?? []
	for (let i = 0; i < stopTimeUpdates.length; i++) {
		const stopTimeUpdate = stopTimeUpdates[i]
		const { arrival: arr, departure: dep } = stopTimeUpdate

		if (
			arr?.time &&
			protobufLongToNumber(arr.time) > now &&
			typeof arr.delay === 'number'
		) {
			return {
				stopTimeUpdatesIdx: i,
				kind: 'arrival',
				delay: arr.delay,
			}
		}
		if (
			dep?.time &&
			protobufLongToNumber(dep.time) > now &&
			typeof dep.delay === 'number'
		) {
			return {
				stopTimeUpdatesIdx: i,
				kind: 'departure',
				delay: dep.delay,
			}
		}
	}
	return null
}

const dbQueryTimeSeconds = new Summary({
	name: 'tripupdates_matching_db_query_time_seconds',
	help: 'when matching TripUpdates, for how long GTFS Schedule stop_times are queried from the database',
	registers: [metricsRegister],
	labelNames: [
		'schedule_feed_digest',
		'route_id',
		'matching_method',
		'success',
	],
})
const matchingSuccesses = new Counter({
	name: 'tripupdates_matching_successes_total',
	help: 'number of successfully matched TripUpdates',
	registers: [metricsRegister],
	labelNames: ['schedule_feed_digest', 'route_id', 'matching_method'],
})
const matchingFailures = new Counter({
	name: 'tripupdates_matching_failures_total',
	help: 'number of unsuccessfully matched TripUpdates',
	registers: [metricsRegister],
	labelNames: ['schedule_feed_digest', 'route_id', 'matching_method'],
})
const stopTimeUpdateMatchingSuccesses = new Counter({
	name: 'tripupdates_stoptimeupdate_matching_successes_total',
	help: 'number of successfully matched TripUpdates',
	registers: [metricsRegister],
	labelNames: ['schedule_feed_digest', 'route_id'],
})
const stopTimeUpdateMatchingFailures = new Counter({
	name: 'tripupdates_stoptimeupdate_matching_failures_total',
	help: 'number of successfully matched TripUpdates',
	registers: [metricsRegister],
	labelNames: ['schedule_feed_digest', 'route_id'],
})

// The index of the Schedule stop_time that `stopTimeUpdate` refers to, after `afterIdx`, or -1.
const findScheduleStopTimeIdx = (
	scheduleStopTimes: ScheduleStopTime[],
	stopTimeUpdate: StopTimeUpdate,
	afterIdx: number,
) => {
	const { stop_id: stopId, stop_sequence: stopSequence = null } = stopTimeUpdate

	// > # StopTimeUpdate
	// > […] If the same stop_id is visited more than once in a trip, then stop_sequence should be provided in all StopTimeUpdates for that stop_id on that trip.
	// > https://gtfs.org/realtime/reference/#message-stoptimeupdate
	const find = (matchStopSequence: boolean) =>
		scheduleStopTimes.findIndex((sT, idx) => {
			if (idx <= afterIdx) {
				// We cannot match two Realtime StopTimeUpdates with one Schedule stop_time.
				return false
			}

			// from https://gtfs.org/realtime/reference/#message-stoptimeupdate:
			// > stop_sequence – Must be the same as in stop_times.txt in the corresponding GTFS [Schedule] feed.
			// from https://gtfs.org/schedule/reference/#stop_timestxt:
			// > The values must increase along the trip but do not need to be consecutive.
			// todo: Does this mean that, in order to support additional (realtime) StopTimeUpdates in between, I *have to* use non-consecutive values in the Schedule feed?
			if (
				matchStopSequence &&
				sT.stop_sequence !== null &&
				stopSequence !== null &&
				sT.stop_sequence !== stopSequence
			) {
				return false
			}

			return stopId === sT.stop_id
		})
	const idx = find(true)
	// See the trip-level fallback: v2 stop_sequence values of rerouted trips don't line up with the Schedule feed's.
	if (idx === -1 && stopSequence !== null) {
		return find(false)
	}
	return idx
}

const scheduleTimeToEpoch = (scheduleTimeAsIso8601: string) =>
	BigInt(Math.round(Date.parse(scheduleTimeAsIso8601) / 1000))

// > Delay (in seconds) can be positive (meaning that the vehicle is late) or negative (meaning that the vehicle is ahead of schedule).
// https://gtfs.org/realtime/reference/#message-stoptimeevent
const getDelay = (
	timeAsProtobufJsLong: ProtobufLong,
	scheduleTimeAsIso8601: string,
) => {
	const time = protobufLongToBigInt(timeAsProtobufJsLong)
	// Because `time` is a BigInt (StopTimeEvent defines it as a Protocol Buffers int64, which we parse as a BigInt), we do the entire calculation with BigInts.
	const delay = time - scheduleTimeToEpoch(scheduleTimeAsIso8601)
	// We expect the delay to be small enough to fit into a regular ECMAScript number.
	return parseInt(delay.toString(), 10)
}

// Express a StopTimeUpdate relative to the Schedule stop_time it was matched with.
const applyScheduleStopTime = (
	stopTimeUpdate: StopTimeUpdate,
	scheduleStopTime: ScheduleStopTime,
	{ withScheduledTimes }: { withScheduledTimes: boolean },
) => {
	if (scheduleStopTime.stop_sequence === null) {
		delete stopTimeUpdate.stop_sequence
	} else {
		stopTimeUpdate.stop_sequence = scheduleStopTime.stop_sequence
	}
	stopTimeUpdate.schedule_relationship =
		StopTimeUpdateScheduleRelationship.SCHEDULED

	// todo: as a fallback, use `scheduleStopTime.{arrival,departure}_{time,delay}`
	const applyEvent = (
		event: StopTimeEvent | null | undefined,
		scheduleTime: string | null | undefined,
	) => {
		if (!event?.time || !scheduleTime) return
		event.delay = getDelay(event.time, scheduleTime)
		// A NEW trip has no Schedule stop_times that consumers could compute the delay from.
		if (withScheduledTimes) {
			// protobufjs encodes a BigInt int64 as 0, so pass a number, which holds UNIX timestamps exactly.
			event.scheduled_time = Number(scheduleTimeToEpoch(scheduleTime))
		}
	}
	applyEvent(stopTimeUpdate.arrival, scheduleStopTime.t_arrival)
	applyEvent(stopTimeUpdate.departure, scheduleStopTime.t_departure)
}

const createMatchTripUpdate = (cfg: MatchConfig) => {
	const {
		scheduleFeedDigest,
		scheduleFeedDigestSlice,
		db,
		logger,
		newestSchedule = () => null,
	} = cfg
	const ownSchedule: ScheduleSource = {
		db,
		scheduleFeedDigest,
		scheduleFeedDigestSlice,
	}

	// Note: This function mutates `tripUpdate`.
	const matchTripUpdate = async (
		tripUpdate: TripUpdate,
		opt: MatchOptions = {},
	) => {
		const { now, realtimeFeedName } = {
			now: Date.now(),
			realtimeFeedName: null,
			...opt,
		}

		const {
			route_id,
			start_date: startDate,
			trip_id: realtimeTripId,
		} = tripUpdate.trip
		ok(route_id, 'missing/empty TripUpdate.trip.route_id')
		ok(startDate, 'missing/empty TripUpdate.trip.start_date')
		ok(realtimeTripId, 'missing/empty TripUpdate.trip.trip_id')
		const nyctTripDescriptor = tripUpdate.trip['.nyct_trip_descriptor'] ?? null

		const logCtx: Record<string, unknown> = {
			scheduleFeedDigest,
			realtimeFeedName,
			routeId: route_id,
			startDate,
			realtimeTripId,
		}
		logger.trace(
			{
				...logCtx,
				tripUpdate,
			},
			'matching TripUpdate',
		)

		// find StopTimeUpdate with stop_id & stop_sequence, fall back to one with only stop_id
		const stopTimeUpdates = tripUpdate.stop_time_update
		if (!stopTimeUpdates || stopTimeUpdates.length === 0) {
			logger.warn(logCtx, 'cannot match TripUpdate, it has 0 StopTimeUpdates')
			return null
		}
		let someStopTimeUpdate: StopTimeUpdate | undefined = stopTimeUpdates.find(
			(sTU) =>
				typeof sTU.stop_id === 'string' && Number.isInteger(sTU.stop_sequence),
		)
		if (!someStopTimeUpdate) {
			logger.warn(
				logCtx,
				'cannot match TripUpdate unambiguously, it has no StopTimeUpdate with stop_id & stop_sequence; now matching ambiguously',
			)
			someStopTimeUpdate = stopTimeUpdates.find(
				(sTU) => typeof sTU.stop_id === 'string',
			)
		}
		if (!someStopTimeUpdate) {
			logger.warn(
				logCtx,
				'cannot match TripUpdate at all, it has no StopTimeUpdate with stop_id',
			)
			return null
		}
		const someStopId = someStopTimeUpdate.stop_id
		ok(
			typeof someStopId === 'string' && someStopId,
			'missing StopTimeUpdate.stop_id',
		)
		const someStopSequence = someStopTimeUpdate.stop_sequence ?? null

		const isMatch = (scheduleStopTimes: ScheduleStopTime[]) =>
			scheduleStopTimes.length > 0
		const queryTripStopTimes = async (schedule: ScheduleSource) => {
			const query = (stopSequence: number | null) =>
				queryScheduleStopTimes({
					logger,
					route_id,
					start_date: startDate,
					trip_id: realtimeTripId,
					stop_id: someStopId,
					stop_sequence: stopSequence,
					scheduleFeedDigest: schedule.scheduleFeedDigest,
					scheduleFeedDigestSlice: schedule.scheduleFeedDigestSlice,
					db: schedule.db,
					isMatch,
					matchingSuccesses,
					matchingFailures,
					dbQueryTimeSeconds,
					matchLimit: 1,
					queryTripStopTimes: true,
					tripStopTimesLimit: 1000,
				})
			const scheduleStopTimes = await query(someStopSequence)
			// MTA's v2 feeds number stop_sequence along the train's actual path, so rerouted trips' values don't line up with the Schedule feed's. Fall back to matching by stop_id alone, like with the v1 feeds, which had no stop_sequence.
			if (isMatch(scheduleStopTimes) || someStopSequence === null) {
				return scheduleStopTimes
			}
			logger.debug(
				{ ...logCtx, scheduleFeedDigest: schedule.scheduleFeedDigest },
				'failed to match TripUpdate with stop_sequence, retrying without',
			)
			return await query(null)
		}

		const applyScheduledTrip = (scheduleStopTimes: ScheduleStopTime[]) => {
			const tripId = scheduleStopTimes[0].trip_id
			logCtx.tripId = tripId
			logger.debug(logCtx, 'found matching schedule trip for TripUpdate')

			// We want to expose trip IDs matching the GTFS Schedule data.
			tripUpdate.trip.trip_id = tripId
			// The matcher only accepts non-frequency schedule trips. MTA's v2
			// start_time can change between polls and contradict that schedule, so
			// omit this optional field once the static trip identity is established.
			delete tripUpdate.trip.start_time

			tripUpdate.trip.schedule_relationship = TripScheduleRelationship.SCHEDULED

			const matchedStopTimeUpdates: StopTimeUpdate[] = []
			let prevScheduleStopTimesIdx = -1
			for (let i = 0; i < stopTimeUpdates.length; i++) {
				const stopTimeUpdate = stopTimeUpdates[i]
				const _logCtx = {
					...logCtx,
					stopTimeUpdatesIdx: i,
					stopTimeUpdate,
				}

				const scheduleStopTimesIdx = findScheduleStopTimeIdx(
					scheduleStopTimes,
					stopTimeUpdate,
					prevScheduleStopTimesIdx,
				)
				if (scheduleStopTimesIdx === -1) {
					stopTimeUpdateMatchingFailures.inc({
						schedule_feed_digest: scheduleFeedDigestSlice,
						route_id,
					})
					logger.warn(
						_logCtx,
						'failed to find matching schedule stop_time for StopTimeUpdate',
					)
					matchedStopTimeUpdates.push(stopTimeUpdate)
					continue
				}
				const scheduleStopTime = scheduleStopTimes[scheduleStopTimesIdx]
				stopTimeUpdateMatchingSuccesses.inc({
					schedule_feed_digest: scheduleFeedDigestSlice,
					route_id,
				})
				logger.trace(
					{
						..._logCtx,
						scheduleStopTimesIdx,
						scheduleStopTime,
					},
					'found matching schedule stop_time for StopTimeUpdate',
				)

				// MTA's Realtime feeds list a train's entire path, including the stops it has already left, but they omit a scheduled stop the train runs through instead of marking it SKIPPED. Without SKIPPED, the spec makes consumers propagate the delay into the omitted stop, so that the train appears to reach the next stop before it left the omitted one.
				// Stops before the first & after the last listed one remain unmarked: the train's path may start or end at a different stop.
				if (prevScheduleStopTimesIdx !== -1) {
					for (
						let skippedIdx = prevScheduleStopTimesIdx + 1;
						skippedIdx < scheduleStopTimesIdx;
						skippedIdx++
					) {
						const { stop_id, stop_sequence } = scheduleStopTimes[skippedIdx]
						matchedStopTimeUpdates.push({
							stop_id,
							...(stop_sequence === null ? {} : { stop_sequence }),
							schedule_relationship: StopTimeUpdateScheduleRelationship.SKIPPED,
						})
					}
				}

				applyScheduleStopTime(stopTimeUpdate, scheduleStopTime, {
					withScheduledTimes: false,
				})

				// todo: re-map stopTimeUpdate.nyct_stop_time_update.actual_track to StopTimeProperties.assigned_stop_id?
				// > Supports real-time stop assignments. Refers to a stop_id defined in the GTFS stops.txt.
				// > The new assigned_stop_id should not result in a significantly different trip experience for the end user than the stop_id defined in GTFS stop_times.txt. In other words, the end user should not view this new stop_id as an "unusual change" if the new stop was presented within an app without any additional context. For example, this field is intended to be used for platform assignments by using a stop_id that belongs to the same station as the stop originally defined in GTFS stop_times.txt.
				// > […]
				// > If this field is populated, StopTimeUpdate.stop_sequence must be populated and StopTimeUpdate.stop_id should not be populated. Stop assignments should be reflected in other GTFS-realtime fields as well (e.g., VehiclePosition.stop_id).
				// https://gtfs.org/realtime/reference/#message-stoptimeproperties

				matchedStopTimeUpdates.push(stopTimeUpdate)
				prevScheduleStopTimesIdx = scheduleStopTimesIdx
			}
			tripUpdate.stop_time_update = matchedStopTimeUpdates
		}

		// MTA republishes its Schedule feed during the day, e.g. when it reroutes lines. A consumer still using an earlier version lacks the trips of such a newer plan, so this matcher cannot match their trains. Publish such a train as a NEW trip, built from the newest version that schedules it, so that the consumer can still use it.
		const applyNewTrip = async () => {
			const newest = newestSchedule()
			if (newest === null || newest.scheduleFeedDigest === scheduleFeedDigest) {
				return false
			}
			const newestStopTimes = await queryTripStopTimes(newest)
			if (!isMatch(newestStopTimes)) return false
			const tripId = newestStopTimes[0].trip_id
			const _logCtx = {
				...logCtx,
				newestScheduleFeedDigest: newest.scheduleFeedDigest,
				tripId,
			}
			// Consumers reject a NEW trip whose trip_id their Schedule feed already has.
			if ((await queryScheduleTrip(ownSchedule, tripId)) !== null) {
				logger.warn(
					_logCtx,
					'TripUpdate only matches a newer schedule trip whose trip_id this schedule also has, not publishing it as NEW',
				)
				return false
			}

			// A NEW trip's StopTimeUpdates are its complete journey, so each one needs a stop & a time. The stops the train runs through are simply not part of it.
			const journey: [StopTimeUpdate, ScheduleStopTime][] = []
			let prevScheduleStopTimesIdx = -1
			for (const stopTimeUpdate of stopTimeUpdates) {
				const scheduleStopTimesIdx = findScheduleStopTimeIdx(
					newestStopTimes,
					stopTimeUpdate,
					prevScheduleStopTimesIdx,
				)
				if (
					scheduleStopTimesIdx === -1 ||
					!(stopTimeUpdate.arrival?.time || stopTimeUpdate.departure?.time)
				) {
					logger.debug(
						{ ..._logCtx, stopTimeUpdate },
						'leaving StopTimeUpdate without a newer schedule stop_time or time out of NEW trip',
					)
					continue
				}
				journey.push([stopTimeUpdate, newestStopTimes[scheduleStopTimesIdx]])
				prevScheduleStopTimesIdx = scheduleStopTimesIdx
			}
			// OpenTripPlanner rejects NEW trips with fewer than 2 stops.
			if (journey.length < 2) {
				logger.warn(
					_logCtx,
					'TripUpdate matches a newer schedule trip with fewer than 2 timed stops, not publishing it as NEW',
				)
				return false
			}

			logCtx.tripId = tripId
			logger.debug(_logCtx, 'publishing TripUpdate as NEW newer schedule trip')
			for (const [stopTimeUpdate, scheduleStopTime] of journey) {
				applyScheduleStopTime(stopTimeUpdate, scheduleStopTime, {
					withScheduledTimes: true,
				})
			}
			tripUpdate.stop_time_update = journey.map(
				([stopTimeUpdate]) => stopTimeUpdate,
			)
			tripUpdate.trip.trip_id = tripId
			// See applyScheduledTrip(): MTA's start_time can change between polls.
			delete tripUpdate.trip.start_time
			tripUpdate.trip.schedule_relationship = TripScheduleRelationship.NEW
			const trip = await queryScheduleTrip(newest, tripId)
			// A NEW trip is not in the consumer's Schedule feed, so its direction must come along.
			if (trip?.direction_id === 0 || trip?.direction_id === 1) {
				tripUpdate.trip.direction_id = trip.direction_id
			}
			if (trip?.trip_headsign) {
				tripUpdate.trip_properties = {
					...tripUpdate.trip_properties,
					trip_headsign: trip.trip_headsign,
				}
			}
			return true
		}

		const scheduleStopTimes = await queryTripStopTimes(ownSchedule)
		if (isMatch(scheduleStopTimes)) {
			applyScheduledTrip(scheduleStopTimes)
		} else if (!(await applyNewTrip())) {
			logger.warn(
				logCtx,
				'failed to find matching schedule trip for TripUpdate',
			)
			// todo: if trip is duplicated/added, provide TripProperties.{trip_id,start_date,start_time,shape_id}?
			return null
		}

		// NYCT subway feed frequently "forgets" past StopTimeUpdates

		// fill VehicleDescriptor.id using nyctTripDescriptor.train_id
		if (!tripUpdate.vehicle?.id && nyctTripDescriptor?.train_id) {
			tripUpdate.vehicle ??= {}
			tripUpdate.vehicle.id = nyctTripDescriptor?.train_id
		}

		// fill TripUpdate.delay using an upcoming arrival/departure
		if (!('delay' in tripUpdate)) {
			const estimation = estimateDelayFromUpcomingArrivalOrDeparture(
				tripUpdate,
				now,
			)
			if (estimation === null) {
				logger.info(
					logCtx,
					'failed to find upcoming arrival/departure to use for TripUpdate.delay',
				)
			} else {
				const { stopTimeUpdatesIdx, delay, kind } = estimation
				logger.trace(
					{
						...logCtx,
						stopTimeUpdatesIdx,
						stopTimeUpdate: tripUpdate.stop_time_update?.[stopTimeUpdatesIdx],
						delay,
					},
					`using upcoming ${kind} for TripUpdate.delay`,
				)
				tripUpdate.delay = delay
			}
		}
	}

	return {
		matchTripUpdate,
	}
}

export { createMatchTripUpdate }
