import { deepStrictEqual, rejects, strictEqual } from 'node:assert'
import { test } from 'node:test'

import type { ScheduleStopTime } from '../lib/types.js'
import { ScheduleLookupCache } from '../lib/schedule-lookup-cache.js'

const row = (trip_id: string): ScheduleStopTime => ({
	trip_id,
	stop_id: '127N',
	stop_sequence: 1,
})

test('lookups isolate full digests, pools and every query parameter', async () => {
	const cache = new ScheduleLookupCache(20, 20)
	const owners = [{}, {}]
	let calls = 0
	for (const owner of owners) {
		for (const digest of ['same-prefix-a', 'same-prefix-b']) {
			for (const query of ['route,date,stop,seq=1', 'route,date,stop,seq=2']) {
				const load = () => Promise.resolve([row(String(++calls))])
				const first = await cache.load(owner, digest, query, load)
				first[0].trip_id = 'mutated by caller'
				strictEqual(
					(await cache.load(owner, digest, query, load))[0].trip_id,
					String(calls),
				)
			}
		}
	}
	strictEqual(calls, 8)
})

test('coalesces concurrent queries including empty misses; retries failures', async () => {
	const cache = new ScheduleLookupCache(2, 2)
	const owner = {}
	let calls = 0
	const load = () => {
		calls++
		return Promise.resolve([])
	}
	deepStrictEqual(
		await Promise.all(
			Array.from({ length: 10 }, () =>
				cache.load(owner, 'digest', 'key', load),
			),
		),
		Array.from({ length: 10 }, () => []),
	)
	strictEqual(calls, 1)
	await rejects(
		cache.load(owner, 'digest', 'error', () =>
			Promise.reject(new Error('query failed')),
		),
	)
	deepStrictEqual(
		await cache.load(owner, 'digest', 'error', () =>
			Promise.resolve([row('retry')]),
		),
		[row('retry')],
	)
})

test('evicts least recently used entries under both global bounds', async () => {
	const cache = new ScheduleLookupCache(2, 3)
	const owner = {}
	let calls = 0
	const load = () => Promise.resolve([row(String(++calls)), row('second')])
	await cache.load(owner, 'digest', 'a', load)
	await cache.load(owner, 'digest', 'b', load) // row cap evicts a
	await cache.load(owner, 'digest', 'a', load)
	strictEqual(calls, 3)
	const emptyCache = new ScheduleLookupCache(2, 3)
	const miss = () => {
		calls++
		return Promise.resolve([])
	}
	for (const key of ['a', 'b', 'a', 'c', 'a'])
		await emptyCache.load(owner, 'digest', key, miss)
	strictEqual(calls, 6) // hits move a to the newest position
	await emptyCache.load(owner, 'digest', 'b', miss)
	strictEqual(calls, 7)
})

test('does not cache oversized results, disabled caches or failed fills after close', async () => {
	for (const cache of [
		new ScheduleLookupCache(1, 1),
		new ScheduleLookupCache(0, 1),
	]) {
		let calls = 0
		const owner = {}
		const load = () => {
			calls++
			return Promise.resolve([row('a'), row('b')])
		}
		await cache.load(owner, 'digest', 'key', load)
		await cache.load(owner, 'digest', 'key', load)
		strictEqual(calls, 2)
	}
	const cache = new ScheduleLookupCache(2, 2)
	const owner = {}
	let resolve!: (rows: ScheduleStopTime[]) => void
	const pending = cache.load(
		owner,
		'digest',
		'key',
		() =>
			new Promise<ScheduleStopTime[]>((r) => {
				resolve = r
			}),
	)
	await Promise.resolve()
	cache.clear(owner)
	resolve([row('old')])
	await pending
	deepStrictEqual(
		await cache.load(owner, 'digest', 'key', () =>
			Promise.resolve([row('new')]),
		),
		[row('new')],
	)
	cache.clear(owner)
	deepStrictEqual(
		await cache.load(owner, 'digest', 'key', () =>
			Promise.resolve([row('reopened')]),
		),
		[row('reopened')],
	)
})
