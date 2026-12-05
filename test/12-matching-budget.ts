import { strictEqual } from 'node:assert'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'

import { runMatching } from '../lib/matching-budget.js'

test('retained versions share one matching budget and all make progress', async () => {
	let active = 0
	let peak = 0
	const completed = [0, 0, 0]
	await Promise.all(
		completed.flatMap((_, version) =>
			Array.from({ length: 8 }, () =>
				runMatching(async () => {
					active++
					peak = Math.max(peak, active)
					await setTimeout(2)
					completed[version]++
					active--
				}),
			),
		),
	)
	strictEqual(peak, Math.min(runMatching.concurrency, 24))
	for (const count of completed) strictEqual(count, 8)
	strictEqual(active, 0)
})
