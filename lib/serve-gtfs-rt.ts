import { setImmediate as yieldToIo } from 'node:timers/promises'
import { etag as computeEtag } from 'etag'
import { Gauge } from 'prom-client'
import serveBuffer from 'serve-buffer'

import type { FeedMessage, HttpRequest, HttpResponse } from './types.js'
import { register as metricsRegister } from './metrics.js'
import gtfsRtBindings from './mta-gtfs-realtime.pb.js'

const { FeedMessage, FeedEntity } = gtfsRtBindings.transit_realtime

class FeedMessageVerificationError extends Error {
	feedMessage: FeedMessage

	constructor(message: string, feedMessage: FeedMessage) {
		super(message)
		this.feedMessage = feedMessage
	}
}

const encodeFeedMessage = (feedMessage: FeedMessage): Buffer => {
	// `Message.verify(message: Object): null|string`
	// verifies that a **plain JavaScript object** satisfies the requirements of a valid message and thus can be encoded without issues. Instead of throwing, it returns the error message as a string, if any.
	// `Message.encode(message: Message|Object [, writer: Writer]): Writer`
	// encodes a **message instance** or valid **plain JavaScript object**. This method does not implicitly verify the message and it's up to the user to make sure that the payload is a valid message.
	const message = feedMessage as Parameters<typeof FeedMessage.encode>[0]
	const errMsg = FeedMessage.verify(message)
	if (errMsg) {
		throw new FeedMessageVerificationError(errMsg, feedMessage)
	}
	const feedEncoded = Buffer.from(FeedMessage.encode(message).finish())
	return feedEncoded
}

// Preserve the normal protobuf wire format while bounding synchronous work.
// Large aggregate feeds must not monopolize the rider-serving event loop.
const encodeFeedMessageCooperatively = async (
	feedMessage: FeedMessage,
): Promise<Buffer> => {
	await yieldToIo()
	const headerOnly = { ...feedMessage, entity: [] } as Parameters<
		typeof FeedMessage.encode
	>[0]
	const headerError = FeedMessage.verify(headerOnly)
	if (headerError)
		throw new FeedMessageVerificationError(headerError, feedMessage)
	const writer = FeedMessage.encode(headerOnly)
	for (let i = 0; i < feedMessage.entity.length; i++) {
		const entity = feedMessage.entity[i] as Parameters<
			typeof FeedEntity.encode
		>[0]
		const error = FeedEntity.verify(entity)
		if (error) throw new FeedMessageVerificationError(error, feedMessage)
		// FeedMessage.entity is repeated length-delimited field 2.
		FeedEntity.encode(entity, writer.uint32(18).fork()).ldelim()
		if (i % 8 === 7) await yieldToIo()
	}
	return Buffer.from(writer.finish())
}

const encodedFeedSizeBytes = new Gauge({
	name: 'encoded_feed_size_bytes',
	help: 'size of the Protocol-Buffers-encoded GTFS-Realtime feed',
	registers: [metricsRegister],
	labelNames: ['schedule_feed_digest'],
})

interface ServeFeedConfig {
	scheduleFeedDigest: string
	scheduleFeedDigestSlice: string
}

type FeedEntityType = 'trip-updates' | 'vehicle-positions'

const onlyEntitiesOf = (
	message: FeedMessage,
	entityType: FeedEntityType,
): FeedMessage => ({
	...message,
	entity: message.entity.filter((entity) =>
		entityType === 'trip-updates'
			? entity.trip_update != null
			: entity.vehicle != null,
	),
})

const serveFeed = (cfg: ServeFeedConfig) => {
	const { scheduleFeedDigestSlice } = cfg

	// modeled after https://github.com/derhuerst/hafas-gtfs-rt-feed/blob/8.2.3/lib/serve.js#L144-L152
	let feed: Buffer | null = null
	let tripUpdatesFeed: Buffer | null = null
	let vehiclePositionsFeed: Buffer | null = null
	let timeModified = new Date(0)
	let etag: string | null = null
	let publishedMessage: FeedMessage | null = null

	let publication = 0
	const publish = (buffers: [Buffer, Buffer, Buffer], message: FeedMessage) => {
		;[feed, tripUpdatesFeed, vehiclePositionsFeed] = buffers
		publishedMessage = message
		timeModified = new Date()
		encodedFeedSizeBytes.set(
			{ schedule_feed_digest: scheduleFeedDigestSlice },
			feed.length,
		)
		etag = computeEtag(feed)
	}
	const variants = (
		message: FeedMessage,
	): [FeedMessage, FeedMessage, FeedMessage] => [
		message,
		onlyEntitiesOf(message, 'trip-updates'),
		onlyEntitiesOf(message, 'vehicle-positions'),
	]
	const setFeed = (message: FeedMessage) => {
		publication++
		const [all, updates, positions] = variants(message)
		publish(
			[
				encodeFeedMessage(all),
				encodeFeedMessage(updates),
				encodeFeedMessage(positions),
			],
			message,
		)
	}
	const setFeedCooperatively = async (message: FeedMessage) => {
		const version = ++publication
		const [all, updates, positions] = variants(message)
		const buffers: [Buffer, Buffer, Buffer] = [
			await encodeFeedMessageCooperatively(all),
			await encodeFeedMessageCooperatively(updates),
			await encodeFeedMessageCooperatively(positions),
		]
		// Concurrent source updates can finish encoding out of order. Publish
		// all three variants together, only if this is still the newest request.
		if (version === publication) publish(buffers, message)
	}

	// modeled after https://github.com/derhuerst/hafas-gtfs-rt-feed/blob/8.2.3/lib/serve.js#L172-L177
	const onRequest = (
		req: HttpRequest,
		res: HttpResponse,
		entityType: FeedEntityType | null = null,
	) => {
		const selectedFeed =
			entityType === 'trip-updates'
				? tripUpdatesFeed
				: entityType === 'vehicle-positions'
					? vehiclePositionsFeed
					: feed
		if (selectedFeed === null) {
			res.writeHead(404, 'feed not initialized yet').end()
			return
		}
		serveBuffer(req, res, selectedFeed, {
			timeModified,
			etag,
			// serve-buffer readme:
			// > If you *never mutate* the buffer(s) that you pass into `serveBuffer`, you can tell it to *cache* each buffer's compressed version as long as the instance exists […].
			unmutatedBuffers: true,
		}).catch((err: unknown) => {
			// A disconnected client can reject the streaming promise. Handle it
			// here so it cannot crash the process as an unhandled rejection.
			res.destroy(err instanceof Error ? err : new Error(String(err)))
		})
	}

	// Serve a message other than the published one. It is encoded only when asked
	// for, so that a rarely needed variant costs the regular updates nothing.
	const serveOnDemand = (
		req: HttpRequest,
		res: HttpResponse,
		entityType: FeedEntityType,
		message: FeedMessage,
	) => {
		void (async () => {
			try {
				const encoded = await encodeFeedMessageCooperatively(
					onlyEntitiesOf(message, entityType),
				)
				await serveBuffer(req, res, encoded, {
					timeModified: new Date(),
					etag: computeEtag(encoded),
				})
			} catch (err: unknown) {
				res.destroy(err instanceof Error ? err : new Error(String(err)))
			}
		})()
	}

	return {
		setFeed,
		setFeedCooperatively,
		onRequest,
		serveOnDemand,
		getPublishedMessage: () => publishedMessage,
	}
}

export type { FeedEntityType }
export { encodeFeedMessage, encodeFeedMessageCooperatively, serveFeed }
