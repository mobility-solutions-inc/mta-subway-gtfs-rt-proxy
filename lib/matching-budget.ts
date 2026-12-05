import { availableParallelism } from 'node:os'
import pLimit from 'p-limit'

// One budget for all retained schedule versions, not one per version. Node's
// availableParallelism respects the container CPU allocation on Linux.
const concurrency = Number(
	process.env.MATCH_CONCURRENCY ?? availableParallelism(),
)
if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
	throw new Error('MATCH_CONCURRENCY must be a positive integer')
}
const runMatching = pLimit(concurrency)

export { runMatching }
