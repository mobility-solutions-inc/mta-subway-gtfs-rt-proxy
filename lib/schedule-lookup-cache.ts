import { Counter, Gauge } from 'prom-client'

import type { ScheduleStopTime } from './types.js'
import { register } from './metrics.js'

const cacheRequests = new Counter({
	name: 'schedule_lookup_cache_requests_total',
	help: 'Immutable schedule lookup cache requests',
	labelNames: ['result'],
	registers: [register],
})
const cacheEntries = new Gauge({
	name: 'schedule_lookup_cache_entries',
	help: 'Cached immutable schedule lookups across all schedule versions',
	registers: [register],
})
const cacheRows = new Gauge({
	name: 'schedule_lookup_cache_rows',
	help: 'Cached immutable schedule rows across all schedule versions',
	registers: [register],
})

interface Entry {
	owner: object
	rows: ScheduleStopTime[]
}

// Schedule databases are immutable after import. Cache only these read-only
// lookups, never realtime state or matching decisions. Full digest, pool identity,
// query name and every bound parameter are part of the key.
class ScheduleLookupCache {
	private owners = new WeakMap<object, number>()
	private nextOwner = 0
	private entries = new Map<string, Entry>()
	private pending = new Map<string, Promise<ScheduleStopTime[]>>()
	private rows = 0

	constructor(
		private readonly maxEntries: number,
		private readonly maxRows: number,
	) {
		for (const value of [maxEntries, maxRows]) {
			if (!Number.isSafeInteger(value) || value < 0) {
				throw new Error('Schedule cache limits must be nonnegative integers')
			}
		}
	}

	async load(
		owner: object,
		digest: string,
		queryKey: string,
		load: () => Promise<ScheduleStopTime[]>,
	): Promise<ScheduleStopTime[]> {
		if (!this.maxEntries || !this.maxRows) return load()
		let ownerId = this.owners.get(owner)
		if (ownerId === undefined) {
			ownerId = ++this.nextOwner
			this.owners.set(owner, ownerId)
		}
		const generation = ownerId
		const key = JSON.stringify([ownerId, digest, queryKey])
		const cached = this.entries.get(key)
		if (cached) {
			this.entries.delete(key)
			this.entries.set(key, cached)
			cacheRequests.inc({ result: 'hit' })
			return structuredClone(cached.rows)
		}
		const pending = this.pending.get(key)
		if (pending) {
			cacheRequests.inc({ result: 'coalesced' })
			return structuredClone(await pending)
		}
		cacheRequests.inc({ result: 'miss' })
		// Bound both resident entries and in-flight coalescing metadata. Requests
		// beyond the limit still execute normally, without populating the cache.
		if (this.pending.size >= this.maxEntries) return load()
		const promise = Promise.resolve().then(load)
		this.pending.set(key, promise)
		try {
			const rows = await promise
			if (
				rows.length <= this.maxRows &&
				this.owners.get(owner) === generation
			) {
				while (
					this.entries.size >= this.maxEntries ||
					this.rows + rows.length > this.maxRows
				) {
					const oldest = this.entries.keys().next().value!
					this.rows -= this.entries.get(oldest)!.rows.length
					this.entries.delete(oldest)
				}
				this.entries.set(key, { owner, rows: structuredClone(rows) })
				this.rows += rows.length
				this.updateMetrics()
			}
			return structuredClone(rows)
		} finally {
			this.pending.delete(key)
		}
	}

	clear(owner: object) {
		// Invalidates in-flight fills as well as resident entries. A recreated
		// matcher for the same digest must never inherit another database's rows.
		this.owners.delete(owner)
		for (const [key, entry] of this.entries) {
			if (entry.owner === owner) {
				this.rows -= entry.rows.length
				this.entries.delete(key)
			}
		}
		this.updateMetrics()
	}

	private updateMetrics() {
		cacheEntries.set(this.entries.size)
		cacheRows.set(this.rows)
	}
}

const scheduleLookupCache = new ScheduleLookupCache(
	Number(process.env.SCHEDULE_LOOKUP_CACHE_ENTRIES ?? 10000),
	Number(process.env.SCHEDULE_LOOKUP_CACHE_ROWS ?? 200000),
)

export { ScheduleLookupCache, scheduleLookupCache }
