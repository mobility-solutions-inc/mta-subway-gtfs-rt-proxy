import { createHash } from 'node:crypto'

import type { HistoryFeedBinding } from './history-latest-feed.js'

export const MAX_HISTORY_SCHEDULE_BYTES = 64 * 1024 * 1024
const MAX_HISTORY_SCHEDULES = 2

/** Only normal publisher downloads enter this finite in-memory cache. */
export class HistoryScheduleCache {
	private readonly archives = new Map<
		string,
		{ binding: HistoryFeedBinding; zip: Buffer }
	>()
	private sawDownload = false
	private readonly latest = new Map<string, HistoryFeedBinding>()

	needsInitialDownload() {
		return !this.sawDownload
	}

	remember(binding: HistoryFeedBinding, zip: Buffer) {
		this.sawDownload = true
		if (
			zip.length === 0 ||
			createHash('sha256').update(zip).digest('hex') !== binding.sha256
		) {
			return false
		}
		// A proven new binding must advance even when its bytes exceed the cap.
		// Otherwise an old packaging alias could remain selected for this digest.
		this.latest.delete(binding.digest)
		this.latest.set(binding.digest, binding)
		while (this.latest.size > MAX_HISTORY_SCHEDULES) {
			this.latest.delete(this.latest.keys().next().value!)
		}
		if (zip.length > MAX_HISTORY_SCHEDULE_BYTES) return false
		this.archives.delete(binding.sha256)
		this.archives.set(binding.sha256, { binding, zip })
		while (this.archives.size > MAX_HISTORY_SCHEDULES) {
			const oldest = this.archives.keys().next().value!
			this.archives.delete(oldest)
		}
		return true
	}

	latestBinding(digest: string): HistoryFeedBinding | null {
		return this.latest.get(digest) ?? null
	}

	get(binding: HistoryFeedBinding): Buffer | null {
		const entry = this.archives.get(binding.sha256)
		if (entry?.binding.digest !== binding.digest) return null
		this.archives.delete(binding.sha256)
		this.archives.set(binding.sha256, entry)
		return entry.zip
	}
}

export const historyScheduleCache = new HistoryScheduleCache()
