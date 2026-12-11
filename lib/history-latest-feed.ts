import type { HistoryScheduleCache } from './history-schedule-cache.js'
import type { FeedEntityType } from './serve-gtfs-rt.js'
import type { HttpRequest, HttpResponse } from './types.js'

export interface HistoryFeedBinding {
	digest: string
	sha256: string
	etag: string | null
	lastModified: string | null
}

export interface HistoryReadyFeed {
	binding: HistoryFeedBinding
	isReady: () => boolean
	serve: (
		req: HttpRequest,
		res: HttpResponse,
		entityType: FeedEntityType,
	) => void
}

/** Serve only an already-running, ready matcher. Never renew a digest lease. */
export function serveLatestHistoryFeed(
	req: HttpRequest,
	res: HttpResponse,
	entityType: FeedEntityType,
	newestFirst: readonly HistoryReadyFeed[],
) {
	const selected = newestFirst.find((candidate) => candidate.isReady())
	if (!selected) {
		res.statusCode = 503
		res.setHeader('retry-after', '30')
		res.end('no matched schedule feed is ready')
		return
	}
	res.setHeader('x-ontra-schedule-digest', selected.binding.digest)
	res.setHeader('x-ontra-schedule-sha256', selected.binding.sha256)
	if (selected.binding.etag) {
		res.setHeader('x-ontra-schedule-etag', selected.binding.etag)
	}
	if (selected.binding.lastModified) {
		res.setHeader(
			'x-ontra-schedule-last-modified',
			selected.binding.lastModified,
		)
	}
	selected.serve(req, res, entityType)
}

/** The exact normal-download ZIP of the matcher the realtime routes select. */
export function serveLatestHistorySchedule(
	req: HttpRequest,
	res: HttpResponse,
	newestFirst: readonly HistoryReadyFeed[],
	cache: HistoryScheduleCache,
) {
	const selected = newestFirst.find((candidate) => candidate.isReady())
	const zip = selected && cache.get(selected.binding)
	if (!selected || !zip) {
		res.statusCode = 503
		res.setHeader('retry-after', '30')
		res.end('the ready schedule archive is not available')
		return
	}
	const etag = `"${selected.binding.sha256}"`
	res.setHeader('x-ontra-schedule-digest', selected.binding.digest)
	res.setHeader('x-ontra-schedule-sha256', selected.binding.sha256)
	res.setHeader('etag', etag)
	res.setHeader('cache-control', 'no-cache')
	res.setHeader('content-type', 'application/zip')
	const validators = req.headers['if-none-match']
	const conditional = Array.isArray(validators)
		? validators.join(',')
		: validators
	if (
		conditional
			?.split(',')
			.some((value) => value.trim() === etag || value.trim() === '*')
	) {
		res.statusCode = 304
		res.end()
		return
	}
	res.setHeader('content-length', zip.length)
	res.end(req.method === 'HEAD' ? undefined : zip)
}
