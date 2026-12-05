import { availableParallelism } from 'node:os'
import { setImmediate as yieldToIo } from 'node:timers/promises'
import pLimit from 'p-limit'

// One budget for all retained schedule versions, not one per version. Node's
// availableParallelism respects the container CPU allocation on Linux.
const concurrency = Number(
	process.env.MATCH_CONCURRENCY ?? availableParallelism(),
)
if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
	throw new Error('MATCH_CONCURRENCY must be a positive integer')
}
const limit = pLimit(concurrency)
const runMatching = Object.assign(
	<T>(match: () => Promise<T>): Promise<T> =>
		limit(async () => {
			// Cache hits complete without socket I/O. Let HTTP requests and fetch
			// timers run between bounded groups instead of draining every entity
			// through one uninterrupted chain of promise microtasks.
			await yieldToIo()
			return match()
		}),
	{ concurrency },
)

export { runMatching }
