import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'

import { connectToPostgres } from '../lib/db.js'
import { historyPinConfig } from '../lib/history-pinned-schedules.js'
import {
	loadInitialScheduleFeedVersions,
	pruneScheduleFeedVersions,
	queryImportedScheduleFeedVersions,
} from '../lib/refresh-schedule-feeds.js'
import {
	closeScheduleFeedStore,
	listScheduleFeedArchives,
	storeRestoredScheduleFeedArchive,
	storeScheduleFeedArchive,
} from '../lib/schedule-feed-store.js'

test('restored history versions survive startup and only active pins survive refresh pruning', async () => {
	assert(historyPinConfig(), 'This test requires history pin recovery enabled')
	assert(
		['localhost', '127.0.0.1'].includes(process.env.PGHOST ?? ''),
		'This test requires disposable loopback PostgreSQL',
	)
	const db = await connectToPostgres()
	const feed = `history_${randomBytes(6).toString('hex')}`
	const names = ['restored', 'expired', 'latest'].map(
		(suffix) => `gtfs_${feed}_${suffix}`,
	)
	const [restored, expired, latest] = names
	const now = Math.floor(Date.now() / 1000)
	try {
		await db.query(
			'CREATE TABLE IF NOT EXISTS latest_successful_imports (db_name TEXT PRIMARY KEY,imported_at INTEGER NOT NULL,feed_digest TEXT NOT NULL)',
		)
		for (const name of names) await db.query(`CREATE DATABASE "${name}"`)
		for (const [name, digest, importedAt] of [
			[restored, '0a0a0a0a', now],
			[expired, '0b0b0b0b', now - 3 * 86400],
			[latest, '0c0c0c0c', now - 3600],
		] as const)
			await db.query(
				'INSERT INTO latest_successful_imports(db_name,feed_digest,imported_at) VALUES($1,$2,$3)',
				[name, digest, importedAt],
			)
		const base = {
			feedZip: Buffer.from('fixture-publisher-zip'),
			etag: null,
			lastModified: null,
		}
		await storeScheduleFeedArchive({
			...base,
			dbName: latest,
			feedDigest: '0c0c0c0c',
			importedAt: now - 3600,
			etag: 'upstream-etag',
		})
		await storeScheduleFeedArchive({
			...base,
			dbName: expired,
			feedDigest: '0b0b0b0b',
			importedAt: now - 3 * 86400,
		})
		const recovery = {
			...base,
			dbName: restored,
			feedDigest: '0a0a0a0a',
			importedAt: now - 2 * 86400,
		}
		await storeRestoredScheduleFeedArchive(recovery)
		const first = (await listScheduleFeedArchives()).find(
			(archive) => archive.feedDigest === recovery.feedDigest,
		)!
		await storeRestoredScheduleFeedArchive(recovery)
		const archived = await listScheduleFeedArchives()
		assert.equal(archived[0].feedDigest, '0c0c0c0c')
		assert.equal(archived[0].etag, 'upstream-etag')
		assert.equal(
			archived.find((archive) => archive.feedDigest === recovery.feedDigest)!
				.firstRequestedAt,
			first.firstRequestedAt,
		)
		assert(first.firstRequestedAt && first.lastRequestedAt)
		assert.equal(
			(await queryImportedScheduleFeedVersions({ scheduleFeedName: feed }))[0]
				.feedDigest,
			'0c0c0c0c',
		)
		// Simulate collector downtime: the day pin, rather than HTTP traffic,
		// must protect this exact database while unrelated versions expire.
		await db.query(
			'UPDATE schedule_feed_archives SET last_requested_at=NULL WHERE feed_digest=$1',
			[recovery.feedDigest],
		)
		// Before the first successful S3 discovery, startup cannot know which
		// expired HTTP leases still belong to the collector's active day pins.
		// Keep these warm databases usable instead of dropping/reimporting them.
		const initial = await loadInitialScheduleFeedVersions(feed)
		assert.deepEqual(
			initial.map((version) => version.name).sort(),
			[...names].sort(),
		)
		const retained = await pruneScheduleFeedVersions(
			feed,
			new Set([recovery.feedDigest]),
		)
		assert.deepEqual(
			retained.map((version) => version.name).sort(),
			[restored, latest].sort(),
		)
		const agedOut = await pruneScheduleFeedVersions(feed)
		assert.deepEqual(
			agedOut.map((version) => version.name),
			[latest],
		)
	} finally {
		await closeScheduleFeedStore()
		await db.query(
			'DELETE FROM schedule_feed_archives WHERE db_name=ANY($1::text[])',
			[names],
		)
		await db.query(
			'DELETE FROM latest_successful_imports WHERE db_name=ANY($1::text[])',
			[names],
		)
		for (const name of names)
			await db.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
		await db.end()
	}
})
