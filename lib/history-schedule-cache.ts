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
			zip.length > MAX_HISTORY_SCHEDULE_BYTES ||
			createHash('sha256').update(zip).digest('hex') !== binding.sha256
		) {
			return false
		}
		this.archives.delete(binding.sha256)
		this.archives.set(binding.sha256, { binding, zip })
		this.latest.set(binding.digest, binding)
		while (this.archives.size > MAX_HISTORY_SCHEDULES) {
			const oldest = this.archives.keys().next().value!
			const evicted = this.archives.get(oldest)!
			this.archives.delete(oldest)
			if (this.latest.get(evicted.binding.digest)?.sha256 === oldest) {
				this.latest.delete(evicted.binding.digest)
			}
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
