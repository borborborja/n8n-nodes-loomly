import { createHash } from 'node:crypto';
import { load } from 'cheerio';
import type { IDataObject } from 'n8n-workflow';
import { projectPostImages } from './postImages';

export const customChannelPublishRequired = 'loomly.custom_channel.publish_required';

export const eventOptions = [
	{ name: 'Comment Created', value: 'loomly.comment.created' },
	{ name: 'Comment Edited', value: 'loomly.comment.edited' },
	{ name: 'Custom Channel Publish Required', value: customChannelPublishRequired, description: 'A scheduled Custom Channel reaches its effective publishing time' },
	{ name: 'Post Assignment Changed', value: 'loomly.post.assignment_changed' },
	{ name: 'Post Created', value: 'loomly.post.created' },
	{ name: 'Post Edited', value: 'loomly.post.edited' },
	{ name: 'Post Publish Failed', value: 'loomly.post.publish_failed' },
	{ name: 'Post Publish Result Recorded', value: 'loomly.post.publish_result' },
	{ name: 'Post Published', value: 'loomly.post.published' },
	{ name: 'Post State Changed', value: 'loomly.post.state_changed' },
	{ name: 'Post Transition Guarded', value: 'loomly.post.transition_guarded' },
] as const;

export type EventType = (typeof eventOptions)[number]['value'];
export const eventTypes = eventOptions.map(({ value }) => value);
export const defaultEventTypes = eventTypes.filter((value) =>
	value !== 'loomly.post.published' && value !== 'loomly.post.publish_failed' && value !== customChannelPublishRequired);
const eventTypeSet: ReadonlySet<string> = new Set(eventTypes);

export function isEventType(value: unknown): value is EventType {
	return typeof value === 'string' && eventTypeSet.has(value);
}

export function isCommentEvent(type: string): boolean {
	return type === 'loomly.comment.created' || type === 'loomly.comment.edited';
}

export const stateOptions = [
	{ name: 'Approved', value: 'approved' },
	{ name: 'Canceled', value: 'canceled' },
	{ name: 'Draft', value: 'draft' },
	{ name: 'Failed', value: 'failed' },
	{ name: 'Passed', value: 'passed' },
	{ name: 'Pending Approval', value: 'pending_approval' },
	{ name: 'Published', value: 'published' },
	{ name: 'Requires Edits', value: 'requires_edits' },
	{ name: 'Scheduled', value: 'scheduled' },
];

export const serviceOptions = [
	{ name: 'Bluesky', value: 'bluesky' },
	{ name: 'Custom Channel', value: 'custom_channel' },
	{ name: 'Facebook', value: 'facebook' },
	{ name: 'Google Business Profile', value: 'google' },
	{ name: 'Instagram', value: 'instagram' },
	{ name: 'LinkedIn', value: 'linkedin' },
	{ name: 'Pinterest', value: 'pinterest' },
	{ name: 'Snapchat', value: 'snapchat' },
	{ name: 'Threads', value: 'threads' },
	{ name: 'TikTok', value: 'tiktok' },
	{ name: 'X', value: 'twitter' },
	{ name: 'YouTube', value: 'youtube' },
];

export interface LoomlyEvent extends IDataObject {
	type: EventType;
	id: string;
	timestamp: string;
	data: IDataObject & { calendar_id: number; post_id: number; post_url: string };
}

export interface EventFilters {
	eventTypes: EventType[];
	calendarIds: number[];
	toStates: string[];
	postStates: string[];
	services: string[];
	labelRefs: string[];
	customChannelNames: string[];
	customChannelMatch: 'exact' | 'contains';
	includePrivate: boolean;
}

export interface PollOptions extends EventFilters {
	monthsBack: number;
	monthsAhead: number;
	maxPages: number;
	maxPosts: number;
	timezone: string;
	credentialId?: string;
	includeImageUrls?: boolean;
}

export interface PollClient {
	listCalendars(): Promise<IDataObject[]>;
	listPostsPage(calendarId: number, options: { month: number; year: number; page: number }): Promise<{
		posts: IDataObject[];
		serverEntries: number;
		fingerprint: string;
	}>;
	getHistory(calendarId: number, postId: number): Promise<IDataObject[]>;
	getWorkflow(calendarId: number, postId: number): Promise<{ post: IDataObject }>;
}

interface PollState extends IDataObject {
	scope: string;
	baseline: number;
	scannedAt: number;
	seen: IDataObject;
}

interface ScanPost {
	calendarId: number;
	postId: number;
	readHistory: boolean;
	checkCustomChannel: boolean;
}

const overlapMs = 7 * 86400 * 1000;
const maxSeen = 20_000;
const maxFutureSkewMs = 5 * 60 * 1000;

type EventDetails = { types: EventType[]; data: IDataObject; identity: unknown };

function isRecord(value: unknown): value is IDataObject {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asId(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function unique<T extends string | number>(values: T[]): T[] {
	return [...new Set(values)].sort();
}

export function normalizeState(value: unknown): string | undefined {
	if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(value)) return undefined;
	return value === 'pending' ? 'pending_approval' : value;
}

function parseTimestamp(value: unknown): number | undefined {
	if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
		return undefined;
	}
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) ? timestamp : undefined;
}

function stableJson(value: unknown): string {
	return JSON.stringify(value, (_key, child: unknown) => {
		if (!isRecord(child)) return child;
		return Object.fromEntries(Object.keys(child).sort().map((key) => [key, child[key]]));
	});
}

function hash(value: unknown): string {
	return createHash('sha256').update(stableJson(value)).digest('hex');
}

function withoutVolatileUrls(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutVolatileUrls);
	if (isRecord(value)) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutVolatileUrls(item)]));
	}
	if (typeof value === 'string' && /^https?:\/\//i.test(value) && /[?&](?:x-amz-|x-goog-|signature=|token=|expires=)/i.test(value)) {
		return value.split(/[?#]/, 1)[0];
	}
	return value;
}

function stateDetails(payload: unknown, normalized: IDataObject): EventDetails | undefined {
	const values = Array.isArray(payload) ? payload : [];
	const from = normalizeState(normalized.from_state ?? values[0]);
	const to = normalizeState(normalized.to_state ?? values[1]);
	if (from === undefined || to === undefined) return undefined;
	const types: EventType[] = ['loomly.post.state_changed'];
	if (to === 'published') types.push('loomly.post.published');
	if (to === 'failed') types.push('loomly.post.publish_failed');
	return { types, data: { from_state: from, to_state: to }, identity: [from, to] };
}

function assignmentDetails(payload: unknown, normalized: IDataObject): EventDetails | undefined {
	const values = Array.isArray(payload) ? payload : [];
	const before = normalized.from_user_ids ?? values[0];
	const after = normalized.to_user_ids ?? values[1];
	if (!Array.isArray(before) || !Array.isArray(after) ||
		before.some((value) => asId(value) === undefined) ||
		after.some((value) => asId(value) === undefined)) {
		return undefined;
	}
	const from = [...new Set(before as number[])].sort((a, b) => a - b);
	const to = [...new Set(after as number[])].sort((a, b) => a - b);
	return {
		types: ['loomly.post.assignment_changed'],
		data: { from_user_ids: from, to_user_ids: to },
		identity: [from, to],
	};
}

function projectDetails(row: IDataObject, target: IDataObject, includePrivate: boolean): EventDetails | undefined {
	const normalized = isRecord(row.normalized) ? row.normalized : {};
	switch (row.action) {
		case 'comment': {
			const commentId = asId(target.id);
			if (commentId === undefined || typeof target.private !== 'boolean' || (target.private && !includePrivate)) {
				return undefined;
			}
			const data: IDataObject = { comment_id: commentId, private: target.private };
			if (typeof target.body === 'string') data.body = target.body;
			if (typeof target.bare_body === 'string') data.bare_body = target.bare_body;
			return { types: ['loomly.comment.created'], data, identity: ['comment', commentId] };
		}
		case 'change_state':
			return stateDetails(row.payload, normalized);
		case 'change_assigned_to':
			return assignmentDetails(row.payload, normalized);
		case 'change_details': {
			const changes = isRecord(normalized.changes) ? normalized.changes : target.payload;
			if (!isRecord(changes) || Object.keys(changes).length === 0) return undefined;
			return {
				types: ['loomly.post.edited'],
				data: { changed_fields: Object.keys(changes).sort() },
				identity: asId(row.id) === undefined ? withoutVolatileUrls(changes) : null,
			};
		}
		case 'create':
			return { types: ['loomly.post.created'], data: {}, identity: null };
		case 'publish': {
			const data: IDataObject = {};
			const details = isRecord(row.payload) ? row.payload : {};
			const service = target.provider ?? details.service ?? target.service;
			if (typeof service === 'string' && serviceOptions.some(({ value }) => value === service)) {
				data.service = service;
			}
			if (typeof target.successful === 'boolean') data.successful = target.successful;
			return { types: ['loomly.post.publish_result'], data,
				identity: asId(row.id) === undefined
					? [data, withoutVolatileUrls(row.payload ?? target.payload ?? null)]
					: null };
		}
		case 'guard_transition':
			return { types: ['loomly.post.transition_guarded'], data: {}, identity: null };
		default:
			return undefined;
	}
}

export function projectHistoryEvent(
	row: IDataObject,
	calendarId: number,
	postId: number,
	includePrivate: boolean,
): LoomlyEvent[] {
	const target = isRecord(row.target) ? row.target : {};
	const details = projectDetails(row, target, includePrivate);
	if (!details) return [];
	const rowTimestamp = parseTimestamp(row.created_at);
	const at = row.action === 'comment' ? parseTimestamp(target.created_at) ?? rowTimestamp : rowTimestamp;
	if (at === undefined) return [];
	const timestamp = new Date(at).toISOString();
	const eventId = asId(row.id);
	const authorId = asId(isRecord(row.user) ? row.user.id : undefined);
	const identity = row.action === 'comment' ? details.identity : eventId === undefined
		? ['fingerprint', timestamp, authorId ?? null, details.identity]
		: ['event', eventId];
	const editedAt = row.action === 'comment' ? parseTimestamp(target.last_edited_at) : undefined;
	const lastEdited = editedAt !== undefined && editedAt > at ? new Date(editedAt).toISOString() : undefined;
	const data = {
		calendar_id: calendarId,
		post_id: postId,
		post_url: `https://app.loomly.com/calendars/${calendarId}/posts/${postId}`,
		...(eventId === undefined ? {} : { history_event_id: eventId }),
		...(authorId === undefined ? {} : { author_id: authorId }),
		...(lastEdited === undefined ? {} : { last_edited_at: lastEdited }),
		...details.data,
	};
	const events: LoomlyEvent[] = details.types.map((type) => ({
		type,
		id: `loomly:${hash([type, calendarId, postId, identity])}`,
		timestamp,
		data,
	}));
	if (lastEdited !== undefined) {
		const type = 'loomly.comment.edited';
		events.push({
			type,
			id: `loomly:${hash([type, calendarId, postId, identity, lastEdited])}`,
			timestamp: lastEdited,
			data: { ...data, comment_created_at: timestamp },
		});
	}
	return events;
}

export function normalizeCustomChannelName(value: string): string {
	return value.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

function selectedServices(value: unknown): string[] {
	if (Array.isArray(value)) return value.filter((service): service is string => typeof service === 'string');
	if (isRecord(value)) return Object.keys(value).filter((service) => value[service] === true);
	return [];
}

function plainScheduledCopy(value: string, bareCopy: string | undefined): string {
	if (!/<\/?(?:a|b|blockquote|br|code|div|em|h[1-6]|i|li|ol|p|pre|span|strong|u|ul)(?:\s|\/?>)/iu.test(value)) {
		return value;
	}
	const $ = load(value, {}, false);
	const links = new Set<string>();
	$('script, style').remove();
	$('a[href]').each((_index, element) => {
		const anchor = $(element);
		const href = anchor.attr('href');
		if (!href || !/^https?:\/\//iu.test(href)) return;
		links.add(href);
		const label = anchor.text();
		if (!label.includes(href)) anchor.text(label.trim() ? `${label} (${href})` : href);
	});
	$('br').replaceWith('\n');
	$('blockquote, div, h1, h2, h3, h4, h5, h6, li, p, pre').append('\n');
	const plain = $.root().text().replace(/\n{3,}/gu, '\n\n').trim();
	for (const match of plain.matchAll(/https?:\/\/[^\s<>()]+/giu)) links.add(match[0]);
	if (bareCopy?.trim() && [...links].every((href) => bareCopy.includes(href))) return bareCopy;
	return plain;
}

function projectCustomChannelDue(
	post: IDataObject,
	calendarId: number,
	postId: number,
	now: number,
	includeImageUrls: boolean,
): LoomlyEvent | undefined {
	if (post.id !== postId || post.calendar_id !== calendarId || post.state !== 'scheduled' ||
		!selectedServices(post.services).includes('custom_channel') ||
		typeof post.custom_channel_name !== 'string' || post.publishing_manually === true ||
		(isRecord(post.state_context) && post.state_context.publishing_manually === true)) return undefined;
	const name = post.custom_channel_name;
	const key = normalizeCustomChannelName(name);
	if (!key) return undefined;
	if (post.overrides != null && !isRecord(post.overrides)) return undefined;
	const variant = isRecord(post.overrides) ? post.overrides.custom_channel : undefined;
	if (variant != null && !isRecord(variant)) return undefined;
	const override: IDataObject = variant ?? {};
	const scheduledAt = parseTimestamp(override.date || post.date);
	if (scheduledAt === undefined || scheduledAt > now) return undefined;
	const customCopy = typeof override.copy === 'string';
	const effectiveCopy = customCopy ? override.copy : post.copy;
	const effectiveBareCopy = customCopy ? override.bare_copy : post.bare_copy;
	const bareCopy = typeof effectiveBareCopy === 'string' ? effectiveBareCopy : undefined;
	const copy = typeof effectiveCopy === 'string' ? plainScheduledCopy(effectiveCopy, bareCopy) : bareCopy ?? '';
	const timestamp = new Date(scheduledAt).toISOString();
	const type = customChannelPublishRequired;
	return {
		type,
		id: `loomly:${hash([type, calendarId, postId, timestamp, key])}`,
		timestamp,
		data: {
			calendar_id: calendarId,
			post_id: postId,
			post_url: `https://app.loomly.com/calendars/${calendarId}/posts/${postId}`,
			service: 'custom_channel',
			custom_channel_name: name,
			custom_channel_key: key,
			scheduled_at: timestamp,
			copy,
			copy_mode: customCopy ? 'custom' : 'inherit',
			...(bareCopy === undefined ? {} : { bare_copy: bareCopy }),
			...(typeof post.subject === 'string' ? { subject: post.subject } : {}),
			...projectPostImages(post, includeImageUrls),
		},
	};
}

function customChannelPublished(history: IDataObject[]): boolean {
	return history.some((row) => row.action === 'publish' && isRecord(row.target) &&
		row.target.provider === 'custom_channel' && row.target.successful === true);
}

function matchesPost(post: IDataObject, calendarId: number, filters: EventFilters): boolean {
	const services = selectedServices(post.services);
	if (filters.postStates.length > 0) {
		const state = normalizeState(post.state);
		if (state === undefined || !filters.postStates.includes(state)) return false;
	}
	if (filters.services.length > 0 && !filters.services.some((service) => services.includes(service))) {
		return false;
	}
	if (filters.labelRefs.length > 0 &&
		(!Array.isArray(post.label_ids) || !post.label_ids.some((id) => filters.labelRefs.includes(`${calendarId}:${id}`)))) {
		return false;
	}
	if (filters.customChannelNames.length > 0) {
		if (!services.includes('custom_channel') ||
			typeof post.custom_channel_name !== 'string') return false;
		const name = normalizeCustomChannelName(post.custom_channel_name);
		return filters.customChannelNames.some((query) => filters.customChannelMatch === 'exact' ? name === query : name.includes(query));
	}
	return true;
}

function matchesEvent(event: LoomlyEvent, filters: EventFilters): boolean {
	if (!filters.eventTypes.includes(event.type)) return false;
	if (filters.toStates.length === 0 || !('to_state' in event.data)) return true;
	const destination = normalizeState(event.data.to_state);
	return destination !== undefined && filters.toStates.includes(destination);
}

function calendarMonths(now: number, timezone: string, before: number, after: number) {
	const parts = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: 'numeric', timeZone: timezone })
		.formatToParts(now);
	const year = Number(parts.find(({ type }) => type === 'year')?.value);
	const month = Number(parts.find(({ type }) => type === 'month')?.value);
	const current = year * 12 + month - 1;
	return Array.from({ length: before + after + 1 }, (_unused, index) => {
		const position = current - before + index;
		return { year: Math.floor(position / 12), month: (position % 12) + 1 };
	});
}

function assertBudget(deadline: number) {
	if (Date.now() + 250 >= deadline) {
		throw new Error('The remaining n8n polling time cannot cover another Loomly request. Narrow the calendar or month filters.');
	}
}

async function listScanPosts(client: PollClient, options: PollOptions, now: number, deadline: number): Promise<ScanPost[]> {
	assertBudget(deadline);
	const calendars = new Set((await client.listCalendars()).map(({ id }) => asId(id)));
	if (calendars.has(undefined)) throw new Error('Loomly returned an invalid calendar ID.');
	for (const id of options.calendarIds) {
		if (!calendars.has(id)) throw new Error(`The configured Loomly calendar ${id} is no longer visible.`);
	}
	const months = calendarMonths(now, options.timezone, options.monthsBack, options.monthsAhead);
	const posts = new Map<string, ScanPost>();
	const readHistory = options.eventTypes.some((type) => type !== customChannelPublishRequired);
	const checkCustomChannel = options.eventTypes.includes(customChannelPublishRequired);
	for (const calendarId of calendars) {
		if (calendarId === undefined || (options.calendarIds.length > 0 && !options.calendarIds.includes(calendarId))) continue;
		for (const month of months) {
			const fingerprints = new Set<string>();
			let complete = false;
			for (let page = 1; page <= options.maxPages; page++) {
				assertBudget(deadline);
				const result = await client.listPostsPage(calendarId, { ...month, page });
				if (result.serverEntries === 0) {
					complete = true;
					break;
				}
				if (fingerprints.has(result.fingerprint)) {
					throw new Error(`Loomly repeated a calendar page for calendar ${calendarId}, ${month.year}-${month.month}.`);
				}
				fingerprints.add(result.fingerprint);
				for (const post of result.posts) {
					const postId = asId(post.id);
					if (postId === undefined) throw new Error('Loomly returned an invalid post ID.');
					const key = `${calendarId}:${postId}`;
					const previous = posts.get(key);
					const historyCandidate = previous?.readHistory || (readHistory && matchesPost(post, calendarId, options));
					const earliest = parseTimestamp(post.effective_date);
					const customCandidate = previous?.checkCustomChannel || (checkCustomChannel && post.state === 'scheduled' &&
						(earliest === undefined || earliest <= now) && selectedServices(post.services).includes('custom_channel'));
					if (!historyCandidate && !customCandidate) continue;
					posts.set(key, { calendarId, postId, readHistory: historyCandidate, checkCustomChannel: customCandidate });
					if (posts.size > options.maxPosts) {
						throw new Error('The Loomly scan exceeded Max Posts. Narrow the calendar or month filters, or raise the limit.');
					}
				}
			}
			if (!complete) throw new Error(`Loomly did not reach an empty page for calendar ${calendarId}, ${month.year}-${month.month}. Raise Max Pages Per Month.`);
		}
	}
	return [...posts.values()];
}

async function readPostEvents(
	client: PollClient,
	post: ScanPost,
	options: PollOptions,
	now: number,
	lowerBound: number,
	baseline: number,
	deadline: number,
	seen?: IDataObject,
): Promise<LoomlyEvent[]> {
	const { calendarId, postId } = post;
	let due: LoomlyEvent | undefined;
	if (post.checkCustomChannel) {
		assertBudget(deadline);
		const { post: current } = await client.getWorkflow(calendarId, postId);
		if (matchesPost(current, calendarId, options)) {
			due = projectCustomChannelDue(current, calendarId, postId, now, options.includeImageUrls === true);
			if (due && (Date.parse(due.timestamp) <= baseline || Date.parse(due.timestamp) < lowerBound ||
				(seen && Object.hasOwn(seen, due.id)))) due = undefined;
		}
	}
	if (!post.readHistory && !due) return [];
	assertBudget(deadline);
	const history = await client.getHistory(calendarId, postId);
	const events = post.readHistory
		? history.flatMap((row) => projectHistoryEvent(row, calendarId, postId, options.includePrivate))
		: [];
	if (due && !customChannelPublished(history)) events.push(due);
	return events;
}

async function scanEvents(
	client: PollClient,
	options: PollOptions,
	now: number,
	lowerBound: number,
	baseline: number,
	deadline: number,
	seen?: IDataObject,
): Promise<LoomlyEvent[]> {
	const posts = await listScanPosts(client, options, now, deadline);
	const events = new Map<string, LoomlyEvent>();
	for (let offset = 0; offset < posts.length; offset += 4) {
		const results = await Promise.allSettled(posts.slice(offset, offset + 4).map(async (post) =>
			await readPostEvents(client, post, options, now, lowerBound, baseline, deadline, seen)));
		for (const result of results) {
			if (result.status === 'rejected') throw result.reason;
			for (const event of result.value) {
				const timestamp = Date.parse(event.timestamp);
				if (timestamp <= baseline || timestamp < lowerBound || timestamp > now + maxFutureSkewMs ||
					!matchesEvent(event, options)) continue;
				events.set(event.id, event);
				if (events.size > maxSeen) throw new Error('The Loomly scan contains too many events. Narrow the scan filters.');
			}
		}
	}
	return [...events.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id));
}

function scopeKey(options: PollOptions) {
	return hash({
		eventTypes: unique(options.eventTypes),
		calendarIds: unique(options.calendarIds),
		toStates: unique(options.toStates),
		postStates: unique(options.postStates),
		services: unique(options.services),
		labelRefs: unique(options.labelRefs),
		customChannelNames: unique(options.customChannelNames),
		customChannelMatch: options.customChannelMatch,
		includePrivate: options.includePrivate,
		monthsBack: options.monthsBack,
		monthsAhead: options.monthsAhead,
		timezone: options.timezone,
		credentialId: options.credentialId,
	});
}

function resumeState(value: unknown, scope: string): PollState | undefined {
	if (!isRecord(value) || value.scope !== scope || typeof value.baseline !== 'number' ||
		typeof value.scannedAt !== 'number' || !isRecord(value.seen)) return undefined;
	return { scope, baseline: value.baseline, scannedAt: value.scannedAt, seen: value.seen };
}

export async function pollLoomly(
	client: PollClient,
	options: PollOptions,
	staticData: IDataObject,
	now = Date.now(),
	deadline = Infinity,
): Promise<LoomlyEvent[]> {
	const scope = scopeKey(options);
	const state = resumeState(staticData.loomlyPolling, scope);
	const baseline = state?.baseline ?? now;
	if (!state) {
		await scanEvents(client, options, now, baseline, baseline, deadline);
		staticData.loomlyPolling = { scope, baseline, scannedAt: now, seen: {} } satisfies PollState;
		return [];
	}
	const lowerBound = state.scannedAt - overlapMs;
	const events = await scanEvents(client, options, now, lowerBound, baseline, deadline, state.seen);
	const fresh = events.filter(({ id }) => !Object.hasOwn(state.seen, id));
	const nextLowerBound = now - overlapMs;
	const seen = Object.fromEntries(Object.entries(state.seen).filter(([, timestamp]) =>
		typeof timestamp === 'number' && timestamp >= nextLowerBound));
	for (const { id, timestamp } of fresh) {
		const time = Date.parse(timestamp);
		if (time >= nextLowerBound) seen[id] = time;
	}
	if (Object.keys(seen).length > maxSeen) throw new Error('The Loomly event cursor is full. Narrow the scan filters.');
	staticData.loomlyPolling = { scope, baseline, scannedAt: now, seen } satisfies PollState;
	return fresh;
}

export async function sampleLoomly(
	client: PollClient,
	options: PollOptions,
	now = Date.now(),
	deadline = Infinity,
): Promise<LoomlyEvent[]> {
	const eventTypes = options.eventTypes.filter((type) => type !== customChannelPublishRequired);
	if (eventTypes.length === 0) return [];
	const events = await scanEvents(client, { ...options, eventTypes }, now, 0, 0, deadline);
	return events.slice(-10).reverse();
}
