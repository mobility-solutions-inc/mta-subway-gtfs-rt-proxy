import type { FeedMessage } from './types.js'

// MTA publishes a `VehiclePosition` for every trip in its feed, including trips that no train runs yet: their `nyct_trip_descriptor.is_assigned` is false, and they report the trip's first stop, often half an hour before it departs. A `VehiclePosition` describes a vehicle, so these records don't conform to the spec, and consumers draw trains that don't exist at the terminals. The trip's `TripUpdate` keeps its predicted times, so only the `VehiclePosition` is dropped.
const dropUnassignedVehiclePositions = (feedMessage: FeedMessage) => {
	let dropped = 0
	feedMessage.entity = feedMessage.entity.filter((entity) => {
		if (entity.vehicle?.trip?.['.nyct_trip_descriptor']?.is_assigned !== false)
			return true
		dropped++
		if (!entity.trip_update && !entity.alert) return false
		entity.vehicle = null
		return true
	})
	return dropped
}

export { dropUnassignedVehiclePositions }
