import { deepStrictEqual, strictEqual } from 'node:assert'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import type { AddressInfo } from 'node:net'

import type { HistoryReadyFeed } from '../lib/history-latest-feed.js'
import { serveLatestHistoryFeed } from '../lib/history-latest-feed.js'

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
		isReady: ready,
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
