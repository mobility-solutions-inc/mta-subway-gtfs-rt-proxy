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
	/** The sources that stopped updating. Null when history can read nothing. */
	staleSources: () => readonly string[] | null
	/** Serve the matched feed without `staleSources`. */
	serve: (
		req: HttpRequest,
		res: HttpResponse,
		entityType: FeedEntityType,
		staleSources: readonly string[],
	) => void
}

/**
 * The newest matcher among those missing the fewest sources. All matchers read
 * the same upstream feeds, so a frozen one is missing from each of them, while a
 * new matcher that is still catching up must not hide what an older one has.
 */
function selectHistoryFeed(newestFirst: readonly HistoryReadyFeed[]) {
	let selected: {
		feed: HistoryReadyFeed
		staleSources: readonly string[]
	} | null = null
	for (const feed of newestFirst) {
		const staleSources = feed.staleSources()
		if (
			staleSources !== null &&
			(selected === null || staleSources.length < selected.staleSources.length)
		) {
			selected = { feed, staleSources }
		}
	}
	return selected
}

/**
 * Serve only an already-running, ready matcher. Never renew a digest lease.
 *
 * A source that stopped updating is left out and named in
 * `x-ontra-stale-feeds`, so that one frozen line does not hide the others. Its
 * last trains must not be sent: under the aggregate's current clock they would
 * read as new evidence of trains standing still.
 */
export function serveLatestHistoryFeed(
	req: HttpRequest,
	res: HttpResponse,
	entityType: FeedEntityType,
	newestFirst: readonly HistoryReadyFeed[],
) {
	const latest = selectHistoryFeed(newestFirst)
	if (!latest) {
		res.statusCode = 503
		res.setHeader('retry-after', '30')
		res.end('no matched schedule feed is ready')
		return
	}
	const { feed: selected, staleSources } = latest
	if (staleSources.length > 0) {
		res.setHeader('x-ontra-stale-feeds', staleSources.join(','))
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
	selected.serve(req, res, entityType, staleSources)
}

/** The exact normal-download ZIP of the matcher the realtime routes select. */
export function serveLatestHistorySchedule(
	req: HttpRequest,
	res: HttpResponse,
	newestFirst: readonly HistoryReadyFeed[],
	cache: HistoryScheduleCache,
) {
	const selected = selectHistoryFeed(newestFirst)?.feed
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
