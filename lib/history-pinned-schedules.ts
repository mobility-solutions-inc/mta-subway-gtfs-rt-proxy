import { ok } from 'node:assert'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import {
	GetObjectCommand,
	ListObjectsV2Command,
	S3Client,
} from '@aws-sdk/client-s3'

const inflate = promisify(gunzip)
const CAPTURE_BYTES = 256 * 1024 * 1024
const ARCHIVE_BYTES = 128 * 1024 * 1024
const sha256 = (bytes: Buffer) =>
	createHash('sha256').update(bytes).digest('hex')
const record = (value: unknown): Record<string, unknown> => {
	ok(
		value && typeof value === 'object' && !Array.isArray(value),
		'history_pin_record_invalid',
	)
	return value as Record<string, unknown>
}

export interface HistoryPinConfig {
	bucket: string
	sourceId: string
}
export interface HistorySchedulePin {
	key: string
	serviceDate: string
	digest: string
	archiveSha256: string
}
export type HistoryObjectReader = (
	key: string,
	maxBytes: number,
) => Promise<Buffer | null>
export interface PinnedScheduleArchive {
	pin: HistorySchedulePin
	feedZip: Buffer
	observedAt: number
}

export function historyPinConfig(env = process.env): HistoryPinConfig | null {
	const bucket = env.GTFS_HISTORY_PIN_BUCKET
	const sourceId = env.GTFS_HISTORY_PIN_SOURCE_ID
	if (!bucket && !sourceId) return null
	ok(
		bucket && /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket),
		'history_pin_bucket_invalid',
	)
	ok(
		sourceId && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(sourceId),
		'history_pin_source_invalid',
	)
	return { bucket, sourceId }
}

const pinPrefix = (config: HistoryPinConfig) =>
	`gtfs-history/v1/mta-subway/source=${config.sourceId}/`

export function s3HistoryObjectReader(
	config: HistoryPinConfig,
): HistoryObjectReader {
	const client = new S3Client({})
	return async (key, maxBytes) => {
		if (key.startsWith(pinPrefix(config))) {
			// Missing optional day/ack keys are expected. Check this tiny directory
			// explicitly so a denied GetObject never masquerades as an absent pin.
			const listed = await client.send(
				new ListObjectsV2Command({
					Bucket: config.bucket,
					Prefix: key,
					MaxKeys: 1,
				}),
				{ abortSignal: AbortSignal.timeout(30000) },
			)
			if (listed.Contents?.[0]?.Key !== key) return null
		}
		const result = await client.send(
			new GetObjectCommand({ Bucket: config.bucket, Key: key }),
			{ abortSignal: AbortSignal.timeout(30000) },
		)
		ok(
			result.Body &&
				result.ContentLength !== undefined &&
				result.ContentLength <= maxBytes,
			'history_pin_object_capacity',
		)
		const chunks: Buffer[] = []
		let bytes = 0
		for await (const chunk of result.Body as AsyncIterable<Uint8Array>) {
			bytes += chunk.byteLength
			ok(bytes <= maxBytes, 'history_pin_object_capacity')
			chunks.push(Buffer.from(chunk))
		}
		return Buffer.concat(chunks)
	}
}

/** Only the three dates the history collector reads can keep a version alive. */
export async function readActiveHistoryPins(
	config: HistoryPinConfig,
	read: HistoryObjectReader,
	now = new Date(),
): Promise<HistorySchedulePin[]> {
	const parts = new Intl.DateTimeFormat('en-CA', {
		timeZone: 'America/New_York',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
	}).formatToParts(now)
	const today = ['year', 'month', 'day']
		.map((type) => parts.find((part) => part.type === type)?.value)
		.join('-')
	const result: HistorySchedulePin[] = []
	for (const offset of [-1, 0, 1]) {
		const day = new Date(Date.parse(today + 'T00:00:00Z') + offset * 86400000)
			.toISOString()
			.slice(0, 10)
		const key = `${pinPrefix(config)}service-date=${day}.json`
		const bytes = await read(key, 4096)
		if (!bytes) continue
		const pin = record(JSON.parse(bytes.toString('utf8')) as unknown)
		ok(
			pin.revision === 'ontra-mta-subway.v1' &&
				pin.source_id === config.sourceId &&
				pin.service_date === day,
			'history_pin_scope_invalid',
		)
		ok(
			typeof pin.digest === 'string' && /^[a-f0-9]{8}$/.test(pin.digest),
			'history_pin_digest_invalid',
		)
		ok(
			typeof pin.archive_sha256 === 'string' &&
				/^[a-f0-9]{64}$/.test(pin.archive_sha256),
			'history_pin_archive_invalid',
		)
		result.push({
			key,
			serviceDate: day,
			digest: pin.digest,
			archiveSha256: pin.archive_sha256,
		})
	}
	return result
}

async function originalZip(capture: Buffer): Promise<Buffer> {
	const directory = await mkdtemp(join(tmpdir(), 'mta-pinned-schedule-'))
	try {
		const path = join(directory, 'capture.zip')
		await writeFile(path, capture)
		const child = spawn('unzip', ['-p', path, 'ontra-sources/schedule.zip'], {
			stdio: ['ignore', 'pipe', 'ignore'],
		})
		const exited = new Promise<void>((resolve, reject) => {
			child.once('error', reject)
			child.once('exit', (code) =>
				code === 0 ? resolve() : reject(new Error('history_pin_zip_invalid')),
			)
		})
		// Attach a rejection handler before streaming: a missing unzip executable
		// or invalid ZIP must not produce an unhandled rejection.
		void exited.catch(() => undefined)
		const timer = setTimeout(() => child.kill('SIGKILL'), 60000)
		try {
			const chunks: Buffer[] = []
			let size = 0
			for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
				size += chunk.length
				ok(size <= ARCHIVE_BYTES, 'history_pin_zip_capacity')
				chunks.push(chunk)
			}
			await exited
			return Buffer.concat(chunks)
		} finally {
			clearTimeout(timer)
			child.kill('SIGKILL')
			await exited.catch(() => undefined)
		}
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
}

/** Recover the original publisher ZIP, never a newer timetable for this day. */
export async function readPinnedScheduleArchive(
	config: HistoryPinConfig,
	pin: HistorySchedulePin,
	read: HistoryObjectReader,
): Promise<PinnedScheduleArchive> {
	const receipt = await read(pin.key + '.archived', 2048)
	ok(receipt, 'history_pin_archive_not_acknowledged')
	const key = receipt.toString('utf8')
	const roots = [
		`gtfs-history/v1/sources/${config.sourceId}/`,
		`gtfs-history/v2/sources/${config.sourceId}/`,
	]
	ok(
		roots.some((prefix) => key.startsWith(prefix)) && key.endsWith('.json'),
		'history_pin_manifest_scope_invalid',
	)
	const manifestBytes = await read(key, 1024 * 1024)
	ok(manifestBytes, 'history_pin_manifest_missing')
	const manifest = record(JSON.parse(manifestBytes.toString('utf8')) as unknown)
	const endpoint = record(manifest.endpoint)
	ok(
		manifest.schema_version === 1 &&
			manifest.manifest_key === key &&
			manifest.source_id === config.sourceId &&
			manifest.storage_bucket === config.bucket &&
			manifest.outcome === 'ok' &&
			manifest.body_complete === true &&
			endpoint.kind === 'static_schedule' &&
			endpoint.url === 'ontra-mta://subway/schedule',
		'history_pin_manifest_invalid',
	)
	const headers = record(manifest.response_headers)
	ok(
		typeof headers['x-ontra-mta-schedules'] === 'string',
		'history_pin_manifest_invalid',
	)
	const dates = record(JSON.parse(headers['x-ontra-mta-schedules']) as unknown)
	ok(
		dates[pin.serviceDate] === pin.digest,
		'history_pin_manifest_digest_mismatch',
	)
	ok(
		typeof manifest.body_key === 'string' &&
			roots.some((prefix) => (manifest.body_key as string).startsWith(prefix)),
		'history_pin_body_scope_invalid',
	)
	ok(
		typeof manifest.body_sha256 === 'string' &&
			/^[a-f0-9]{64}$/.test(manifest.body_sha256),
		'history_pin_body_invalid',
	)
	ok(
		typeof manifest.body_bytes === 'number' &&
			Number.isSafeInteger(manifest.body_bytes) &&
			manifest.body_bytes > 0 &&
			manifest.body_bytes <= CAPTURE_BYTES,
		'history_pin_body_capacity',
	)
	const stored = await read(manifest.body_key, CAPTURE_BYTES)
	ok(stored, 'history_pin_body_missing')
	const body =
		stored[0] === 0x1f && stored[1] === 0x8b
			? await inflate(stored, { maxOutputLength: manifest.body_bytes })
			: stored
	ok(
		body.length === manifest.body_bytes &&
			sha256(body) === manifest.body_sha256,
		'history_pin_body_checksum_mismatch',
	)
	const feedZip = await originalZip(body)
	ok(
		sha256(feedZip) === pin.archiveSha256,
		'history_pin_original_archive_mismatch',
	)
	ok(
		typeof manifest.requested_at === 'string',
		'history_pin_observation_invalid',
	)
	const observedAt = Math.floor(Date.parse(manifest.requested_at) / 1000)
	ok(
		Number.isSafeInteger(observedAt) && observedAt > 0,
		'history_pin_observation_invalid',
	)
	return { pin, feedZip, observedAt }
}

/** Match the pinned importer's ZIP + postprocessing digest before any import. */
export async function verifyHistoryImportDigest(
	archive: PinnedScheduleArchive,
	postprocessing: string,
): Promise<void> {
	let files: string[]
	try {
		files = (await readdir(postprocessing)).filter(
			(name) => !name.startsWith('.'),
		)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
		files = []
	}
	let digest = sha256(archive.feedZip).slice(0, 8)
	if (files.length) {
		let fileDigests = ''
		for (const name of files)
			fileDigests += sha256(await readFile(join(postprocessing, name))).slice(
				0,
				8,
			)
		digest = sha256(Buffer.from(digest + fileDigests)).slice(0, 8)
	}
	ok(digest === archive.pin.digest, 'history_pin_import_revision_mismatch')
}
