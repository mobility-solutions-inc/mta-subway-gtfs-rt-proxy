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
