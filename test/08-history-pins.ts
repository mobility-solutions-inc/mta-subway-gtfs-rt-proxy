import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'

import type { HistoryObjectReader } from '../lib/history-pinned-schedules.js'
import {
	historyPinConfig,
	readActiveHistoryPins,
	readPinnedScheduleArchive,
	verifyHistoryImportDigest,
} from '../lib/history-pinned-schedules.js'

// Deterministic ZIP fixtures: an original calendar, and that ZIP preserved
// inside the collector's ontra-sources/schedule.zip entry.
const original = Buffer.from(
	'UEsDBBQAAAAAAAAAIQCSoLb6ewAAAHsAAAAMAAAAY2FsZW5kYXIudHh0c2VydmljZV9pZCxtb25kYXksdHVlc2RheSx3ZWRuZXNkYXksdGh1cnNkYXksZnJpZGF5LHNhdHVyZGF5LHN1bmRheSxzdGFydF9kYXRlLGVuZF9kYXRlCldLLDEsMSwxLDEsMSwwLDAsMjAyNjEyMDEsMjAyNjEyMTAKUEsBAhQDFAAAAAAAAAAhAJKgtvp7AAAAewAAAAwAAAAAAAAAAAAAAIABAAAAAGNhbGVuZGFyLnR4dFBLBQYAAAAAAQABADoAAAClAAAAAAA=',
	'base64',
)
const captured = Buffer.from(
	'UEsDBBQAAAAAAAAAIQBHcpib9QAAAPUAAAAaAAAAb250cmEtc291cmNlcy9zY2hlZHVsZS56aXBQSwMEFAAAAAAAAAAhAJKgtvp7AAAAewAAAAwAAABjYWxlbmRhci50eHRzZXJ2aWNlX2lkLG1vbmRheSx0dWVzZGF5LHdlZG5lc2RheSx0aHVyc2RheSxmcmlkYXksc2F0dXJkYXksc3VuZGF5LHN0YXJ0X2RhdGUsZW5kX2RhdGUKV0ssMSwxLDEsMSwxLDAsMCwyMDI2MTIwMSwyMDI2MTIxMApQSwECFAMUAAAAAAAAACEAkqC2+nsAAAB7AAAADAAAAAAAAAAAAAAAgAEAAAAAY2FsZW5kYXIudHh0UEsFBgAAAAABAAEAOgAAAKUAAAAAAFBLAQIUAxQAAAAAAAAAIQBHcpib9QAAAPUAAAAaAAAAAAAAAAAAAACAAQAAAABvbnRyYS1zb3VyY2VzL3NjaGVkdWxlLnppcFBLBQYAAAAAAQABAEgAAAAtAQAAAAA=',
	'base64',
)
const otherCapture = Buffer.from(
	'UEsDBBQAAAAAAAAAIQDUPvs/jgAAAI4AAAAaAAAAb250cmEtc291cmNlcy9zY2hlZHVsZS56aXBQSwMEFAAAAAAAAAAhAI6EstcUAAAAFAAAAAwAAABjYWxlbmRhci50eHRkaWZmZXJlbnQgdGltZXRhYmxlClBLAQIUAxQAAAAAAAAAIQCOhLLXFAAAABQAAAAMAAAAAAAAAAAAAACAAQAAAABjYWxlbmRhci50eHRQSwUGAAAAAAEAAQA6AAAAPgAAAAAAUEsBAhQDFAAAAAAAAAAhANQ++z+OAAAAjgAAABoAAAAAAAAAAAAAAIABAAAAAG9udHJhLXNvdXJjZXMvc2NoZWR1bGUuemlwUEsFBgAAAAABAAEASAAAAMYAAAAAAA==',
	'base64',
)
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const config = {
	bucket: 'history-fixture',
	sourceId: '9105cb1e-2b54-4c9a-96b0-5c557d0101a1',
}
const day = '2026-12-04'
const pinKey = `gtfs-history/v1/mta-subway/source=${config.sourceId}/service-date=${day}.json`
const manifestKey = `gtfs-history/v1/sources/${config.sourceId}/endpoints/endpoint/manifests/2026/12/03/18/receipt.json`
const bodyKey = `gtfs-history/v1/sources/${config.sourceId}/bodies/original.gz`

function fixture() {
	const pin = {
		key: pinKey,
		serviceDate: day,
		digest: '37ccbc5e',
		archiveSha256: hash(original),
	}
	const objects = new Map<string, Buffer>([
		[pinKey + '.archived', Buffer.from(manifestKey)],
		[bodyKey, gzipSync(captured)],
	])
	const manifest = {
		schema_version: 1,
		manifest_key: manifestKey,
		source_id: config.sourceId,
		storage_bucket: config.bucket,
		outcome: 'ok',
		body_complete: true,
		requested_at: '2026-12-03T18:45:55.000Z',
		endpoint: { kind: 'static_schedule', url: 'ontra-mta://subway/schedule' },
		response_headers: {
			'x-ontra-mta-schedules': JSON.stringify({ [day]: pin.digest }),
		},
		body_key: bodyKey,
		body_sha256: hash(captured),
		body_bytes: captured.length,
	}
	const setManifest = (patch: Record<string, unknown> = {}) =>
		objects.set(
			manifestKey,
			Buffer.from(JSON.stringify({ ...manifest, ...patch })),
		)
	setManifest()
	const reads: string[] = []
	const read: HistoryObjectReader = (key, maxBytes) => {
		reads.push(key)
		const bytes = objects.get(key) ?? null
		assert(!bytes || bytes.length <= maxBytes)
		return Promise.resolve(bytes)
	}
	return { pin, objects, read, reads, setManifest }
}

test('pin recovery is opt-in and validates its bucket/source configuration', () => {
	assert.equal(historyPinConfig({}), null)
	assert.deepEqual(
		historyPinConfig({
			GTFS_HISTORY_PIN_BUCKET: config.bucket,
			GTFS_HISTORY_PIN_SOURCE_ID: config.sourceId,
		}),
		config,
	)
	for (const env of [
		{ GTFS_HISTORY_PIN_BUCKET: config.bucket },
		{ GTFS_HISTORY_PIN_SOURCE_ID: config.sourceId },
		{
			GTFS_HISTORY_PIN_BUCKET: 'https://other/secret',
			GTFS_HISTORY_PIN_SOURCE_ID: config.sourceId,
		},
	])
		assert.throws(() => historyPinConfig(env))
})

for (const [now, dates] of [
	['2026-12-04T03:00:00Z', ['2026-12-02', '2026-12-03', '2026-12-04']],
	['2026-03-08T06:00:00Z', ['2026-03-07', '2026-03-08', '2026-03-09']],
] as const)
	test(`only the collector's three NYC service dates are discovered at ${now}`, async () => {
		const keys: string[] = []
		const pins = await readActiveHistoryPins(
			config,
			(key, limit) => {
				keys.push(key)
				assert.equal(limit, 4096)
				const serviceDate = key.slice(key.indexOf('service-date=') + 13, -5)
				return Promise.resolve(
					Buffer.from(
						JSON.stringify({
							revision: 'ontra-mta-subway.v1',
							source_id: config.sourceId,
							service_date: serviceDate,
							digest: '37ccbc5e',
							archive_sha256: hash(original),
						}),
					),
				)
			},
			new Date(now),
		)
		assert.deepEqual(
			pins.map((pin) => pin.serviceDate),
			dates,
		)
		assert.equal(keys.length, 3)
	})

test('an absent optional pin is skipped, but an invalid source pin fails closed', async () => {
	assert.deepEqual(
		await readActiveHistoryPins(config, () => Promise.resolve(null)),
		[],
	)
	await assert.rejects(
		readActiveHistoryPins(config, () =>
			Promise.resolve(Buffer.from('{"source_id":"other"}')),
		),
		/history_pin_scope_invalid/,
	)
})

test('the original immutable publisher ZIP and its import digest survive recovery', async () => {
	const f = fixture()
	const before = [...f.objects].map(([key, value]) => [key, hash(value)])
	const restored = await readPinnedScheduleArchive(config, f.pin, f.read)
	assert.deepEqual(restored.feedZip, original)
	assert.equal(restored.pin.digest, '37ccbc5e')
	assert.equal(restored.observedAt, Date.parse('2026-12-03T18:45:55Z') / 1000)
	assert.deepEqual(
		[...f.objects].map(([key, value]) => [key, hash(value)]),
		before,
	)
	const directory = await mkdtemp(join(tmpdir(), 'history-pin-sql-'))
	try {
		await writeFile(join(directory, 'script.sql'), 'SELECT 1;\n')
		await verifyHistoryImportDigest(restored, directory)
		await writeFile(join(directory, 'script.sql'), 'SELECT 2;\n')
		await assert.rejects(
			verifyHistoryImportDigest(restored, directory),
			/history_pin_import_revision_mismatch/,
		)
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})

test('a different timetable cannot replace the original day even with a valid capture checksum', async () => {
	const f = fixture()
	f.objects.set(bodyKey, gzipSync(otherCapture))
	f.setManifest({
		body_sha256: hash(otherCapture),
		body_bytes: otherCapture.length,
	})
	await assert.rejects(
		readPinnedScheduleArchive(config, f.pin, f.read),
		/history_pin_original_archive_mismatch/,
	)
})

for (const [patch, error] of [
	[{ source_id: 'another-source' }, 'manifest_invalid'],
	[{ storage_bucket: 'another-bucket' }, 'manifest_invalid'],
	[{ body_complete: false }, 'manifest_invalid'],
	[
		{ endpoint: { kind: 'trip_updates', url: 'ontra-mta://subway/schedule' } },
		'manifest_invalid',
	],
	[
		{
			response_headers: {
				'x-ontra-mta-schedules': JSON.stringify({ [day]: 'ffffffff' }),
			},
		},
		'manifest_digest_mismatch',
	],
	[
		{ body_key: 'gtfs-history/v1/sources/another-source/body.gz' },
		'body_scope_invalid',
	],
	[{ body_sha256: '0'.repeat(64) }, 'body_checksum_mismatch'],
	[{ body_bytes: 256 * 1024 * 1024 + 1 }, 'body_capacity'],
] as const)
	test(`archive recovery rejects ${error}`, async () => {
		const f = fixture()
		f.setManifest(patch)
		await assert.rejects(
			readPinnedScheduleArchive(config, f.pin, f.read),
			new RegExp(error),
		)
	})

test('a pin cannot activate without its durable static acknowledgement', async () => {
	const f = fixture()
	f.objects.delete(pinKey + '.archived')
	await assert.rejects(
		readPinnedScheduleArchive(config, f.pin, f.read),
		/not_acknowledged/,
	)
	assert.deepEqual(f.reads, [pinKey + '.archived'])
})

test('compressed bodies cannot expand beyond their pinned byte bound', async () => {
	const f = fixture()
	f.objects.set(bodyKey, gzipSync(Buffer.alloc(1024 * 1024)))
	f.setManifest({ body_bytes: 1 })
	await assert.rejects(readPinnedScheduleArchive(config, f.pin, f.read))
})
