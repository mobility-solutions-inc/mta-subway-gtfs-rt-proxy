import type { ScheduleSource, ScheduleTrip } from './types.js'
import { scheduleLookupCache } from './schedule-lookup-cache.js'

const QUERY = {
	// allow `pg` to create a prepared statement
	name: 'v2_schedule_trip',
	text: `\
SELECT trip_id, trip_headsign, direction_id
FROM trips
WHERE trip_id = $1
LIMIT 1
`,
}

// The trips.txt row with this exact trip_id, or null if the Schedule feed version has none.
const queryScheduleTrip = async (
	source: ScheduleSource,
	tripId: string,
): Promise<ScheduleTrip | null> => {
	const { db, scheduleFeedDigest } = source
	const values = [tripId]
	const rows = await scheduleLookupCache.load(
		db,
		scheduleFeedDigest,
		JSON.stringify([QUERY.name, values]),
		async () => (await db.query<ScheduleTrip>({ ...QUERY, values })).rows,
	)
	return rows[0] ?? null
}

export { queryScheduleTrip }
