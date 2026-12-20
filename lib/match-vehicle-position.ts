import { Counter, Summary } from 'prom-client'

import type {
	MatchConfig,
	MatchOptions,
	ScheduleSource,
	ScheduleStopTime,
	VehiclePosition,
} from './types.js'
import { register as metricsRegister } from './metrics.js'
import gtfsRtBindings from './mta-gtfs-realtime.pb.js'
import { queryScheduleStopTimes } from './query-schedule-stop-times.js'
import { queryScheduleTrip } from './query-schedule-trip.js'

const { ScheduleRelationship } = gtfsRtBindings.transit_realtime.TripDescriptor

// see also https://www.robustperception.io/cardinality-is-key/
const dbQueryTimeSeconds = new Summary({
	name: 'vehiclepositions_matching_db_query_time_seconds',
	help: 'when matching VehiclePositions, for how long GTFS Schedule stop_times are queried from the database',
	registers: [metricsRegister],
	labelNames: [
		'schedule_feed_digest',
		'route_id',
		'matching_method',
		'success',
	],
})
const matchingSuccesses = new Counter({
	name: 'vehiclepositions_matching_successes_total',
	help: 'number of successfully matched VehiclePositions',
	registers: [metricsRegister],
	labelNames: ['schedule_feed_digest', 'route_id', 'matching_method'],
})
const matchingFailures = new Counter({
	name: 'vehiclepositions_matching_failures_total',
	help: 'number of successfully matched VehiclePositions',
	registers: [metricsRegister],
	labelNames: ['schedule_feed_digest', 'route_id', 'matching_method'],
})

const createMatchVehiclePosition = (cfg: MatchConfig) => {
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

	// Note: This function mutates `vehiclePosition`.
	const matchVehiclePosition = async (
		vehiclePosition: VehiclePosition,
		opt: MatchOptions = {},
	) => {
		const { realtimeFeedName } = {
			realtimeFeedName: null,
			...opt,
		}

		const {
			route_id,
			start_date: startDate,
			trip_id: realtimeTripId,
		} = vehiclePosition.trip
		if (!route_id || !startDate || !realtimeTripId) {
			logger.warn(
				{ scheduleFeedDigest, realtimeFeedName },
				'cannot match VehiclePosition with incomplete trip descriptor',
			)
			return null
		}
		const { stop_id, current_stop_sequence = null } = vehiclePosition
		const nyctTripDescriptor =
			vehiclePosition.trip['.nyct_trip_descriptor'] ?? null

		const logCtx: Record<string, unknown> = {
			scheduleFeedDigest,
			realtimeFeedName,
			routeId: route_id,
			stopId: stop_id,
			startDate,
			realtimeTripId,
		}
		logger.trace(
			{
				...logCtx,
				vehiclePosition,
			},
			'matching VehiclePosition',
		)

		const isMatch = (scheduleStopTimes: ScheduleStopTime[]) =>
			scheduleStopTimes.length === 1
		const queryStopTime = async (schedule: ScheduleSource) => {
			const query = (stopSequence: number | null) =>
				queryScheduleStopTimes({
					logger,
					route_id,
					start_date: startDate,
					trip_id: realtimeTripId,
					// Note: If a trip visits a stop more than once, e.g. in a loop, the Realtime spec only demands stop_sequence to be present (to eliminate ambiguity) for StopTimeUpdates, but not for VehiclePositions.
					// IMHO this is a shortcoming of the spec that cannot really be worked around here.
					// todo: propose a spec change
					stop_id,
					stop_sequence: stopSequence,
					scheduleFeedDigest: schedule.scheduleFeedDigest,
					scheduleFeedDigestSlice: schedule.scheduleFeedDigestSlice,
					db: schedule.db,
					isMatch,
					matchingSuccesses,
					matchingFailures,
					dbQueryTimeSeconds,
					matchLimit: 2,
					queryTripStopTimes: false,
					tripStopTimesLimit: 1, // whatever
				})
			const scheduleStopTimes = await query(current_stop_sequence)
			// MTA's v2 feeds number current_stop_sequence along the train's actual path, so the values of a train that runs through scheduled stops don't line up with the Schedule feed's. Fall back to matching by stop_id alone, like TripUpdates do. A trip visiting the stop twice stays unmatched, because matching requires exactly one stop_time.
			if (scheduleStopTimes.length > 0 || current_stop_sequence === null) {
				return scheduleStopTimes
			}
			logger.debug(
				{ ...logCtx, scheduleFeedDigest: schedule.scheduleFeedDigest },
				'failed to match VehiclePosition with current_stop_sequence, retrying without',
			)
			return await query(null)
		}

		let scheduleStopTimes = await queryStopTime(ownSchedule)
		let scheduleRelationship = ScheduleRelationship.SCHEDULED
		// Like TripUpdates of a train that only the newest Schedule feed version schedules, its VehiclePositions refer to the NEW trip built from that version.
		const newest = newestSchedule()
		if (
			scheduleStopTimes.length === 0 &&
			newest !== null &&
			newest.scheduleFeedDigest !== scheduleFeedDigest
		) {
			const newestStopTimes = await queryStopTime(newest)
			if (
				isMatch(newestStopTimes) &&
				(await queryScheduleTrip(ownSchedule, newestStopTimes[0].trip_id)) ===
					null
			) {
				logger.debug(
					{
						...logCtx,
						newestScheduleFeedDigest: newest.scheduleFeedDigest,
						tripId: newestStopTimes[0].trip_id,
					},
					'VehiclePosition refers to a NEW newer schedule trip',
				)
				scheduleStopTimes = newestStopTimes
				scheduleRelationship = ScheduleRelationship.NEW
			}
		}

		if (scheduleStopTimes.length === 0) {
			logger.warn(
				logCtx,
				'failed to find matching schedule trip for VehiclePosition',
			)
			// todo: if trip is duplicated/added, provide TripProperties.{trip_id,start_date,start_time,shape_id}?
			return null
		}
		if (scheduleStopTimes.length > 1) {
			// todo: add a metric for this
			logger.warn(
				{
					...logCtx,
					scheduleStopTimes,
				},
				'failed to find unambiguously matching schedule trip for VehiclePosition',
			)
			return null
		}

		const scheduleStopTime = scheduleStopTimes[0]
		logCtx.tripId = scheduleStopTime.trip_id
		logger.debug(logCtx, 'found matching schedule trip for VehiclePosition')

		// We want to expose trip IDs matching the GTFS Schedule data.
		vehiclePosition.trip.trip_id = scheduleStopTime.trip_id
		// Matching excludes frequency trips. For a matched scheduled trip,
		// omit MTA's changing start_time rather than contradicting the schedule.
		delete vehiclePosition.trip.start_time

		vehiclePosition.trip.schedule_relationship = scheduleRelationship

		// todo: add trip.direction_id?

		// fill VehicleDescriptor.id using nyctTripDescriptor.train_id
		if (!vehiclePosition.vehicle?.id && nyctTripDescriptor?.train_id) {
			vehiclePosition.vehicle ??= {}
			vehiclePosition.vehicle.id = nyctTripDescriptor?.train_id
		}
	}

	return {
		matchVehiclePosition,
	}
}

export { createMatchVehiclePosition }
