import { timingSafeEqual } from 'node:crypto';
import type { IDataObject, IHttpRequestOptions } from 'n8n-workflow';
import { LOOMLY_ORIGIN, positiveId, postPath, record } from './client';
import { approvedImageUrl } from './imageStorage';
import { customChannelPublishRequired, isCommentEvent, isEventType, normalizeCustomChannelName, type LoomlyEvent } from './events';

const WEBHOOK_SECRET = /^[\x21-\x7e]{32,256}$/;
const MAX_PAYLOAD_BYTES = 256 * 1024;
export const webhookSecretHeader = 'x-loomly-webhook-secret';
const WEBHOOK_ID = /^[\w:.-]{1,256}$/;
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export function webhookSecret(value: unknown): string {
	if (typeof value !== 'string' || !WEBHOOK_SECRET.test(value)) {
		throw new Error('The webhook secret must contain 32–256 printable ASCII characters without spaces.');
	}
	return value;
}

export function matchesWebhookSecret(expected: string, value: unknown): boolean {
	if (typeof value !== 'string' || !WEBHOOK_SECRET.test(value)) return false;
	const provided = Buffer.from(value);
	const secret = Buffer.from(expected);
	return secret.length === provided.length && timingSafeEqual(secret, provided);
}

function copyStrings(source: IDataObject, target: IDataObject, fields: string[]): void {
	for (const field of fields) {
		if (typeof source[field] === 'string') target[field] = source[field];
	}
}

function readImageRefs(value: unknown): IDataObject[] | null {
	if (value === null) return null;
	if (!Array.isArray(value)) throw new Error('Loomly image references must be an array or null.');
	const ids = new Set<number>();
	return value.map((entry) => {
		const item = record(entry, 'Loomly image reference');
		const id = positiveId(item.attachment_id, 'Post attachment ID');
		if (ids.has(id)) throw new Error('Loomly image references contain a duplicate attachment ID.');
		ids.add(id);
		const ref: IDataObject = { attachment_id: id };
		if (item.media_id != null) ref.media_id = positiveId(item.media_id, 'Loomly image ID');
		if (typeof item.file_name === 'string') ref.file_name = item.file_name.slice(0, 500);
		const url = approvedImageUrl(item.url);
		if (url) ref.url = url;
		return ref;
	});
}

export function readEvent(raw: unknown): LoomlyEvent {
	const event = record(raw, 'Loomly webhook body');
	if (Buffer.byteLength(JSON.stringify(event)) > MAX_PAYLOAD_BYTES) throw new Error('Loomly webhook body exceeds 256 KiB.');
	if (!isEventType(event.type)) throw new Error('Unknown Loomly event type.');
	if (typeof event.id !== 'string' || !WEBHOOK_ID.test(event.id)) throw new Error('A valid event ID is required.');
	const stamp = typeof event.timestamp === 'string' && ISO_INSTANT.exec(event.timestamp);
	const time = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : Number.NaN;
	if (!stamp || !Number.isFinite(time)) throw new Error('An ISO 8601 event timestamp with a timezone is required.');
	const [, year, month, day] = stamp;
	const datePortion = new Date(`${year}-${month}-${day}T00:00:00.000Z`);
	if (!Number.isFinite(datePortion.getTime()) || datePortion.toISOString().slice(0, 10) !== `${year}-${month}-${day}`) {
		throw new Error('The event date is not valid.');
	}

	const payload = record(event.data, 'Loomly webhook event data');
	const calendarId = positiveId(payload.calendar_id, 'Calendar ID');
	const postId = positiveId(payload.post_id, 'Post ID');
	const data: LoomlyEvent['data'] = {
		calendar_id: calendarId,
		post_id: postId,
		post_url: LOOMLY_ORIGIN + postPath(calendarId, postId),
	};
	for (const field of ['history_event_id', 'author_id'] as const) {
		if (payload[field] !== undefined) data[field] = positiveId(payload[field], field);
	}
	if (isCommentEvent(event.type)) {
		if (typeof payload.private !== 'boolean') throw new Error('A comment event requires an explicit data.private boolean.');
		data.private = payload.private;
		data.comment_id = positiveId(payload.comment_id, 'Comment ID');
		copyStrings(payload, data, ['body', 'bare_body', 'last_edited_at']);
	} else if (['loomly.post.state_changed', 'loomly.post.published', 'loomly.post.publish_failed'].includes(event.type)) {
		copyStrings(payload, data, ['from_state', 'to_state']);
	} else if (event.type === 'loomly.post.assignment_changed') {
		for (const field of ['from_user_ids', 'to_user_ids'] as const) {
			const ids = payload[field];
			if (Array.isArray(ids)) data[field] = ids.map((id) => positiveId(id, 'Assigned user ID'));
		}
	} else if (event.type === 'loomly.post.edited') {
		if (Array.isArray(payload.changed_fields)) {
			data.changed_fields = payload.changed_fields.filter((field): field is string => typeof field === 'string');
		}
	} else if (event.type === 'loomly.post.publish_result') {
		copyStrings(payload, data, ['service']);
		if (typeof payload.successful === 'boolean') data.successful = payload.successful;
	} else if (event.type === customChannelPublishRequired) {
		const name = payload.custom_channel_name;
		const key = typeof name === 'string' ? normalizeCustomChannelName(name) : '';
		const scheduled = typeof payload.scheduled_at === 'string' ? Date.parse(payload.scheduled_at) : Number.NaN;
		if (!key || payload.custom_channel_key !== key || scheduled !== time || payload.service !== 'custom_channel') {
			throw new Error('A Custom Channel publishing event requires a channel name and its actual scheduled time.');
		}
		data.custom_channel_name = name;
		data.custom_channel_key = key;
		data.service = 'custom_channel';
		data.scheduled_at = new Date(scheduled).toISOString();
		copyStrings(payload, data, ['copy', 'bare_copy', 'copy_mode', 'subject']);
		if (payload.media_mode === 'custom' || payload.media_mode === 'inherit' || payload.media_mode === 'unavailable') {
			data.media_mode = payload.media_mode;
		}
		for (const field of ['images', 'general_images'] as const) {
			if (Object.hasOwn(payload, field)) data[field] = readImageRefs(payload[field]);
		}
		if (payload.media_status === 'known' && typeof payload.has_media === 'boolean'
			&& typeof payload.media_count === 'number' && Number.isSafeInteger(payload.media_count)
			&& payload.media_count >= 0 && payload.has_media === (payload.media_count > 0)) {
			data.media_status = 'known';
			data.has_media = payload.has_media;
			data.media_count = payload.media_count;
		} else {
			data.media_status = 'unavailable';
		}
	}
	return { id: event.id, type: event.type, timestamp: new Date(time).toISOString(), data };
}

export function calendarFilter(raw: unknown): Set<number> {
	if (typeof raw !== 'string') throw new Error('Calendar IDs must be a comma-separated list.');
	return new Set(raw.split(/[\s,]+/).filter(Boolean).map((id) => positiveId(id, 'Calendar ID')));
}

function destination(value: unknown): URL {
	let url: URL;
	try {
		url = new URL(typeof value === 'string' ? value : '');
	} catch {
		throw new Error('Configure an HTTPS URL in Loomly Webhook Destination.');
	}
	if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
		throw new Error('The webhook destination must be HTTPS and contain no embedded credentials or fragment.');
	}
	return url;
}

export async function sendEvent(
	httpRequest: (options: IHttpRequestOptions) => Promise<unknown>,
	credential: { url?: unknown; secret?: unknown },
	event: LoomlyEvent,
): Promise<IDataObject> {
	const url = destination(credential.url);
	const secret = webhookSecret(credential.secret);
	let response: unknown;
	try {
		response = await httpRequest({
			method: 'POST', url: url.href, body: event,
			headers: { 'Content-Type': 'application/json', [webhookSecretHeader]: secret, 'Idempotency-Key': event.id },
			timeout: 10000, maxResponseBodyBytes: 64 * 1024,
			returnFullResponse: true, ignoreHttpStatusErrors: true, disableFollowRedirect: true,
		});
	} catch {
		throw new Error(`The webhook delivery outcome is unknown for event ${event.id}. Check the receiver before retrying.`);
	}
	const { statusCode } = record(response, 'Webhook response');
	if (typeof statusCode !== 'number' || !Number.isInteger(statusCode) || statusCode < 200 || statusCode >= 300) {
		throw new Error(`The webhook destination did not acknowledge event ${event.id}${typeof statusCode === 'number' ? ` (HTTP ${statusCode})` : ''}.`);
	}
	return { event_id: event.id, status_code: statusCode, acknowledged: true };
}
