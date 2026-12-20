import { deepStrictEqual, strictEqual } from 'node:assert'
import { test } from 'node:test'

import type { FeedEntity, FeedMessage } from '../lib/types.js'
import { dropUnassignedVehiclePositions } from '../lib/drop-unassigned-vehicle-positions.js'

const trip = (trip_id: string, is_assigned?: boolean) => ({
	trip_id,
	route_id: '1',
	start_date: '20261220',
	...(is_assigned === undefined
		? {}
		: { '.nyct_trip_descriptor': { is_assigned } }),
})

const feed = (entity: FeedEntity[]): FeedMessage => ({
	header: { gtfs_realtime_version: '1.0', timestamp: 1797784380 },
	entity,
})

test('drops the positions of trips without a train, keeping their updates', () => {
	const message = feed([
		{ id: 'a', vehicle: { trip: trip('assigned', true), stop_id: '101S' } },
		{ id: 'u', vehicle: { trip: trip('unassigned', false), stop_id: '101S' } },
		{ id: 'n', vehicle: { trip: trip('no-extension'), stop_id: '101S' } },
		{ id: 'u-tu', trip_update: { trip: trip('unassigned', false) } },
	])
	strictEqual(dropUnassignedVehiclePositions(message), 1)
	deepStrictEqual(
		message.entity.map((entity) => entity.id),
		['a', 'n', 'u-tu'],
	)
})

test('keeps the rest of an entity that also carries an update', () => {
	const message = feed([
		{
			id: 'both',
			trip_update: { trip: trip('unassigned', false) },
			vehicle: { trip: trip('unassigned', false), stop_id: '101S' },
		},
	])
	strictEqual(dropUnassignedVehiclePositions(message), 1)
	strictEqual(message.entity.length, 1)
	strictEqual(message.entity[0]?.vehicle, null)
	strictEqual(message.entity[0]?.trip_update?.trip.trip_id, 'unassigned')
})
