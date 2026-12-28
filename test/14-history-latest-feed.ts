import { deepStrictEqual, notStrictEqual, strictEqual } from 'node:assert'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import type { AddressInfo } from 'node:net'

import type { HistoryReadyFeed } from '../lib/history-latest-feed.js'
import { createAggregateFeed } from '../lib/aggregate-gtfs-rt.js'
import {
	serveLatestHistoryFeed,
	serveLatestHistorySchedule,
} from '../lib/history-latest-feed.js'
import {
	HistoryScheduleCache,
	MAX_HISTORY_SCHEDULE_BYTES,
} from '../lib/history-schedule-cache.js'
import gtfsRtBindings from '../lib/mta-gtfs-realtime.pb.js'
import { serveFeed } from '../lib/serve-gtfs-rt.js'

const { transit_realtime } = gtfsRtBindings

test('history reads the newest ready matcher with that matchers immutable binding', async () => {
	let newestReady = false
	const served: string[] = []
	const candidate = (
		digest: string,
		ready: () => boolean,
	): HistoryReadyFeed => ({
		binding: {
			digest,
			sha256: digest.repeat(8),
			etag: `"${digest}"`,
			lastModified: 'Thu, 10 Dec 2026 19:00:00 GMT',
		},
		staleSources: () => (ready() ? [] : null),
		serve: (_req, res, entityType) => {
			served.push(`${digest}:${entityType}`)
			res.end(digest)
		},
	})
	const newest = candidate('22222222', () => newestReady)
	const previous = candidate('11111111', () => true)
	const server = createServer((req, res) =>
		serveLatestHistoryFeed(req, res, 'trip-updates', [newest, previous]),
	)
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	try {
		const before = await fetch(url)
		strictEqual(await before.text(), '11111111')
		strictEqual(before.headers.get('x-ontra-schedule-digest'), '11111111')
		strictEqual(before.headers.get('x-ontra-schedule-sha256'), '1'.repeat(64))
		strictEqual(before.headers.get('x-ontra-stale-feeds'), null)
		newestReady = true
		const after = await fetch(url)
		strictEqual(await after.text(), '22222222')
		strictEqual(after.headers.get('x-ontra-schedule-sha256'), '2'.repeat(64))
		strictEqual(after.headers.get('x-ontra-schedule-etag'), '"22222222"')
		deepStrictEqual(served, ['11111111:trip-updates', '22222222:trip-updates'])
	} finally {
		server.closeAllConnections()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	}
})

test('history reports a gap when no matcher is ready', async () => {
	const server = createServer((req, res) =>
		serveLatestHistoryFeed(req, res, 'vehicle-positions', []),
	)
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	try {
		const response = await fetch(
			`http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		)
		strictEqual(response.status, 503)
		strictEqual(response.headers.get('retry-after'), '30')
		strictEqual(response.headers.get('x-ontra-schedule-digest'), null)
	} finally {
		server.closeAllConnections()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	}
})

test('one frozen line is left out and named, and the other lines are still served', async () => {
	const now = 1_700_000_000
	const matcher = (digest: string) => {
		const aggregate = createAggregateFeed({
			aggregateFeedName: `history-frozen-line-${digest}`,
			expectedSourceNames: ['nyct_subway_g', 'nyct_subway_l'],
			scheduleFeedDigestSlice: digest[0],
			now: () => now * 1000,
		})
		const served = serveFeed({
			scheduleFeedDigest: digest,
			scheduleFeedDigestSlice: digest[0],
		})
		const update = (line: 'g' | 'l', timestamp: number) => {
			const trip = { trip_id: `${line}-trip`, route_id: line.toUpperCase() }
			const message = aggregate.setSourceFeed(`nyct_subway_${line}`, {
				header: { gtfs_realtime_version: '1.0', timestamp },
				entity: [
					{ id: 'update', trip_update: { trip, stop_time_update: [] } },
					{ id: 'position', vehicle: { trip } },
				],
			})
			if (message) served.setFeed(message)
		}
		const feed: HistoryReadyFeed = {
			binding: {
				digest,
				sha256: digest.repeat(8),
				etag: null,
				lastModified: null,
			},
			staleSources: () => {
				const published = served.getPublishedMessage()
				return published && aggregate.staleHistorySources(published)
			},
			serve: (req, res, entityType, staleSources) => {
				const published = served.getPublishedMessage()!
				if (staleSources.length === 0) {
					served.onRequest(req, res, entityType)
					return
				}
				served.serveOnDemand(
					req,
					res,
					entityType,
					aggregate.withoutSources(published, staleSources),
				)
			},
		}
		return { feed, update }
	}
	const newest = matcher('22222222')
	const previous = matcher('11111111')
	const server = createServer((req, res) =>
		serveLatestHistoryFeed(
			req,
			res,
			req.url === '/trip-updates' ? 'trip-updates' : 'vehicle-positions',
			[newest.feed, previous.feed],
		),
	)
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	const read = async (entityType: string, ifNoneMatch?: string | null) => {
		const response = await fetch(`${origin}/${entityType}`, {
			// Without its own cache-control, fetch asks for an unconditional answer.
			headers: ifNoneMatch
				? { 'if-none-match': ifNoneMatch, 'cache-control': 'max-age=0' }
				: {},
		})
		const body = Buffer.from(await response.arrayBuffer())
		return {
			status: response.status,
			digest: response.headers.get('x-ontra-schedule-digest'),
			stale: response.headers.get('x-ontra-stale-feeds'),
			etag: response.headers.get('etag'),
			ids:
				response.status === 200
					? transit_realtime.FeedMessage.decode(body).entity.map(({ id }) => id)
					: null,
		}
	}
	try {
		for (const { update } of [newest, previous]) {
			update('g', now)
			update('l', now)
		}
		const complete = await read('trip-updates')
		deepStrictEqual(
			[complete.digest, complete.stale, complete.ids],
			['22222222', null, ['nyct_subway_g:update', 'nyct_subway_l:update']],
		)

		// A line that only the newest matcher is behind on is read from the older one.
		newest.update('l', now - 121)
		const older = await read('trip-updates')
		deepStrictEqual([older.digest, older.stale], ['11111111', null])

		// A line frozen upstream is missing from every matcher.
		previous.update('l', now - 121)
		for (const [entityType, id] of [
			['trip-updates', 'nyct_subway_g:update'],
			['vehicle-positions', 'nyct_subway_g:position'],
		] as const) {
			const partial = await read(entityType)
			deepStrictEqual(
				[partial.status, partial.digest, partial.stale, partial.ids],
				[200, '22222222', 'nyct_subway_l', [id]],
			)
			// Neither the complete feed's validator nor its body stands in for this one.
			notStrictEqual(partial.etag, complete.etag)
			const conditional = await read(entityType, complete.etag)
			strictEqual(conditional.status, 200)
			const unchanged = await read(entityType, partial.etag)
			deepStrictEqual([unchanged.status, unchanged.stale], [304, partial.stale])
		}

		for (const { update } of [newest, previous]) update('g', now - 121)
		const none = await read('trip-updates')
		deepStrictEqual([none.status, none.digest, none.stale], [503, null, null])

		newest.update('g', now)
		newest.update('l', now)
		const recovered = await read('trip-updates')
		deepStrictEqual([recovered.stale, recovered.ids], [null, complete.ids])
	} finally {
		server.closeAllConnections()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	}
})

test('the schedule download is the ready matchers exact cached ZIP, with conditional reads', async () => {
	const cache = new HistoryScheduleCache()
	let latestReady = false
	const oldZip = Buffer.from('the first publisher ZIP')
	const latestZip = Buffer.from('the next publisher ZIP')
	const candidate = (
		digest: string,
		zip: Buffer,
		ready: () => boolean,
	): HistoryReadyFeed => ({
		binding: {
			digest,
			sha256: createHash('sha256').update(zip).digest('hex'),
			etag: null,
			lastModified: null,
		},
		staleSources: () => (ready() ? [] : null),
		serve: () => {
			throw new Error('a ZIP request must not match or encode realtime')
		},
	})
	const old = candidate('11111111', oldZip, () => true)
	const latest = candidate('22222222', latestZip, () => latestReady)
	cache.remember(old.binding, oldZip)
	cache.remember(latest.binding, latestZip)
	const server = createServer((req, res) =>
		serveLatestHistorySchedule(req, res, [latest, old], cache),
	)
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	try {
		const before = await fetch(url)
		deepStrictEqual(Buffer.from(await before.arrayBuffer()), oldZip)
		strictEqual(
			before.headers.get('x-ontra-schedule-sha256'),
			old.binding.sha256,
		)
		const unchanged = await fetch(url, {
			headers: { 'if-none-match': before.headers.get('etag')! },
		})
		strictEqual(unchanged.status, 304)
		strictEqual(await unchanged.text(), '')
		latestReady = true
		const changed = await fetch(url, {
			headers: { 'if-none-match': before.headers.get('etag')! },
		})
		strictEqual(changed.status, 200)
		deepStrictEqual(Buffer.from(await changed.arrayBuffer()), latestZip)
		strictEqual(
			changed.headers.get('x-ontra-schedule-sha256'),
			latest.binding.sha256,
		)
		const head = await fetch(url, { method: 'HEAD' })
		strictEqual(head.headers.get('content-length'), String(latestZip.length))
		strictEqual(await head.text(), '')
	} finally {
		server.closeAllConnections()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	}
})

test('an absent exact ZIP is a gap, never a fallback to an older matcher', async () => {
	const cache = new HistoryScheduleCache()
	const zip = Buffer.from('old')
	const old: HistoryReadyFeed = {
		binding: {
			digest: '11111111',
			sha256: createHash('sha256').update(zip).digest('hex'),
			etag: null,
			lastModified: null,
		},
		staleSources: () => [],
		serve: () => undefined,
	}
	cache.remember(old.binding, zip)
	const latest = {
		...old,
		binding: { ...old.binding, digest: '22222222', sha256: '2'.repeat(64) },
	}
	const server = createServer((req, res) =>
		serveLatestHistorySchedule(req, res, [latest, old], cache),
	)
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	try {
		const response = await fetch(
			`http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		)
		strictEqual(response.status, 503)
		strictEqual(response.headers.get('x-ontra-schedule-sha256'), null)
	} finally {
		server.closeAllConnections()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	}
})

test('normal-download cache bounds bytes and versions without refreshing the binding on a read', () => {
	const cache = new HistoryScheduleCache()
	strictEqual(cache.needsInitialDownload(), true)
	const remember = (digest: string, text: string) => {
		const zip = Buffer.from(text)
		const binding = {
			digest,
			sha256: createHash('sha256').update(zip).digest('hex'),
			etag: null,
			lastModified: null,
		}
		strictEqual(cache.remember(binding, zip), true)
		return binding
	}
	const original = remember('11111111', 'original ZIP')
	const alias = remember('11111111', 'new packaging of the same digest')
	strictEqual(cache.needsInitialDownload(), false)
	cache.get(original)
	strictEqual(cache.latestBinding(original.digest)?.sha256, alias.sha256)
	remember('22222222', 'next timetable')
	strictEqual(cache.get(alias), null)
	strictEqual(cache.latestBinding(original.digest)?.sha256, alias.sha256)
	remember('33333333', 'third timetable')
	strictEqual(cache.latestBinding(original.digest), null)
	strictEqual(cache.remember(original, Buffer.from('corrupt')), false)
	strictEqual(
		cache.remember(original, Buffer.alloc(MAX_HISTORY_SCHEDULE_BYTES + 1)),
		false,
	)
})

test('an oversized same-digest replacement advances the binding and reports a gap', async () => {
	const cache = new HistoryScheduleCache()
	const oldZip = Buffer.from('old packaging')
	const binding = {
		digest: '11111111',
		sha256: createHash('sha256').update(oldZip).digest('hex'),
		etag: null,
		lastModified: null,
	}
	cache.remember(binding, oldZip)
	const replacement = Buffer.alloc(MAX_HISTORY_SCHEDULE_BYTES + 1)
	const replacedBinding = {
		...binding,
		sha256: createHash('sha256').update(replacement).digest('hex'),
	}
	strictEqual(cache.remember(replacedBinding, replacement), false)
	deepStrictEqual(cache.latestBinding(binding.digest), replacedBinding)
	const latest: HistoryReadyFeed = {
		binding: cache.latestBinding(binding.digest)!,
		staleSources: () => [],
		serve: () => undefined,
	}
	const server = createServer((req, res) =>
		serveLatestHistorySchedule(req, res, [latest], cache),
	)
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	try {
		const response = await fetch(
			`http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		)
		strictEqual(response.status, 503)
		strictEqual(response.headers.get('x-ontra-schedule-sha256'), null)
	} finally {
		server.closeAllConnections()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	}
})
