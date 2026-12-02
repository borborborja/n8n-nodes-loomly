import { createHash } from 'node:crypto';
import type { IDataObject } from 'n8n-workflow';
import {
	LoomlyWriteUncertainError,
	LOOMLY_ORIGIN,
	LOOMLY_SERVICES,
	postPath,
	positiveId,
	project,
	record,
} from './client';
import type { LoomlyClient } from './client';

const services: readonly string[] = LOOMLY_SERVICES;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i;

const postFields = [
	'date', 'services', 'custom_channel_name', 'subject', 'copy', 'shorten_urls',
	'label_ids', 'pinterest_board_id', 'facebook_preferred_audience',
	'facebook_target_audience', 'facebook_promotion', 'instagram_promotion',
	'linkedin_target_audience', 'linkedin_promotion', 'template', 'from_template_id',
	'from_post_id', 'from_draft_idea_id', 'build_version', 'publishing_strategy_overrides',
	'post_type_overrides', 'media_overrides',
];

const editFields = [
	'id', 'calendar_id', 'state', 'permissions', 'date', 'services', 'subject', 'copy',
	'shorten_urls', 'label_ids', 'note_ids', 'attachments', 'overrides', 'template',
	'build_version', 'publishing_strategy_overrides', 'post_type_overrides', 'media_overrides',
];

const clearedServiceFields: Record<string, string[]> = {
	facebook: ['facebook_preferred_audience', 'facebook_target_audience', 'facebook_promotion'],
	instagram: ['instagram_promotion'],
	linkedin: ['linkedin_target_audience', 'linkedin_promotion'],
};
const postWrites = new Map<string, Promise<boolean>>();

async function serializeWrite<T>(path: string, operation: () => Promise<T>): Promise<T> {
	const previous = postWrites.get(path) ?? Promise.resolve(false);
	const result = previous.then((uncertainResult) => {
		if (uncertainResult) {
			throw new LoomlyWriteUncertainError(`A preceding write for ${LOOMLY_ORIGIN + path} could not be verified. Check it in Loomly before making the next change.`);
		}
		return operation();
	});
	const barrier = result.then(() => false, (error) => error instanceof LoomlyWriteUncertainError);
	postWrites.set(path, barrier);
	try {
		return await result;
	} finally {
		if (postWrites.get(path) === barrier) postWrites.delete(path);
	}
}

function numericIds(value: unknown, name: string): number[] {
	if (!Array.isArray(value) || value.length > 1000) throw new Error(`${name} must be an array of up to 1,000 IDs.`);
	const ids = value.map((id: unknown) => positiveId(id, name));
	if (new Set(ids).size !== ids.length) throw new Error(`${name} must contain distinct IDs.`);
	return ids;
}

function dateWithZone(value: unknown): string {
	if (typeof value !== 'string' || !timestamp.test(value)) {
		throw new Error('Provide an ISO 8601 date with an explicit time zone.');
	}
	const stamp = Date.parse(value);
	const day = new Date(`${value.slice(0, 10)}T00:00:00Z`);
	if (!Number.isFinite(stamp) || Number.isNaN(day.getTime()) || Number(value.slice(11, 13)) >= 24
		|| day.toISOString().slice(0, 10) !== value.slice(0, 10)) {
		throw new Error('Provide a valid ISO 8601 date with an explicit time zone.');
	}
	return new Date(stamp).toISOString();
}

function serviceValues(value: unknown): IDataObject {
	const flags = record(value, 'Loomly channel settings');
	if (Object.entries(flags).some(([name, enabled]) => !services.includes(name) || typeof enabled !== 'boolean')) {
		throw new Error('Loomly returned unsupported channel settings.');
	}
	return flags;
}

function activeServices(post: IDataObject): string[] {
	return Object.entries(serviceValues(post.services)).filter(([, enabled]) => enabled).map(([name]) => name).sort();
}

function attachmentFields(value: unknown, includeCoverUrls: boolean): IDataObject[] {
	if (!Array.isArray(value)) throw new Error('The Loomly Builder returned an unsupported attachment list.');
	return value.map((item) => {
		const attachment = project(record(item, 'Loomly attachment'), ['id', 'attachable_type', 'attachable_id', 'metadata', 'cover_photo']);
		const cover = jsonObject(attachment.cover_photo);
		if (!includeCoverUrls && cover) attachment.cover_photo = project(cover, ['id', 'metadata']);
		return attachment;
	});
}

function serializePost(post: IDataObject, includeCoverUrls = true): IDataObject {
	const result = project(post, postFields);
	if (Object.hasOwn(post, 'note_ids')) result.assign_note_ids = post.note_ids;
	if (post.attachments != null) result.attachments = attachmentFields(post.attachments, includeCoverUrls);
	const nativeOverrides = record(post.overrides, 'Loomly channel overrides');
	const overrides: IDataObject = {};
	for (const [service, value] of Object.entries(nativeOverrides)) {
		if (!services.includes(service)) throw new Error('The Loomly Builder returned an unsupported channel override.');
		const source = record(value, 'Loomly channel override');
		const override = project(source, ['date', 'copy', 'shorten_urls', 'poll', 'metadata', 'video_metadata']);
		if (Object.hasOwn(source, 'note_ids')) override.assign_note_ids = source.note_ids;
		if (source.attachments != null) override.attachments = attachmentFields(source.attachments, includeCoverUrls);
		if (source.fragments != null) {
			if (!Array.isArray(source.fragments)) throw new Error('The Loomly Builder returned unsupported thread fragments.');
			override.fragments = source.fragments.map((item) => {
				const fragment = record(item, 'Loomly thread fragment');
				return fragment.attachments == null
					? project(fragment, ['id', 'copy'])
					: { ...project(fragment, ['id', 'copy']), attachments: attachmentFields(fragment.attachments, includeCoverUrls) };
			});
		}
		overrides[service] = override;
	}
	return { ...result, overrides };
}

function canonical(value: unknown, key = ''): unknown {
	if (Array.isArray(value)) {
		if (key === 'label_ids' || key === 'assign_note_ids') return [...value].sort();
		return value.map((item: unknown) => canonical(item));
	}
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
			.map(([name, item]) => [name, canonical(item, name)]));
	}
	if (key === 'date' && typeof value === 'string' && timestamp.test(value)) return dateWithZone(value);
	return value;
}

function equals(left: unknown, right: unknown): boolean {
	return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

function savePayload(post: IDataObject, isNew: boolean): IDataObject {
	return { v2: true, post: serializePost(post), save_as_template: false, isMobileApp: false, isNew, remain: true };
}

function promoteDate(post: IDataObject): void {
	const active = activeServices(post);
	if (active.length !== 1) return;
	const overrides = record(post.overrides, 'Loomly channel overrides');
	if (!Object.hasOwn(overrides, active[0])) return;
	const override = record(overrides[active[0]], 'Loomly channel override');
	if (override.date) {
		post.date = override.date;
		delete override.date;
	}
}

function urls(value: unknown): string[] {
	return typeof value === 'string' ? (value.match(/(?:https?:\/\/|www\.)[^\s<>]+/gi) ?? []) : [];
}

function requireFields(value: IDataObject, fields: string[]): void {
	if (!fields.every((key) => Object.hasOwn(value, key))) {
		throw new Error('The Loomly Builder returned an incomplete post. Check the web app before updating.');
	}
}

function hasFlowEntries(value: unknown): boolean {
	// Loomly can use empty objects or arrays for inactive Builder collections.
	return value !== null && typeof value === 'object' ? Object.keys(value).length > 0 : Boolean(value);
}

function validateBuilder(bootstrap: IDataObject, calendarId: number, postId?: number): { calendar: IDataObject; post: IDataObject } {
	const calendar = record(bootstrap.calendar, 'Loomly Builder calendar');
	const post = structuredClone(record(bootstrap.post, 'Loomly Builder post'));
	if (calendar.id !== calendarId || (post.calendar_id != null && post.calendar_id !== calendarId)) {
		throw new Error('The Loomly Builder returned a different calendar.');
	}
	if (bootstrap.resubmitting || hasFlowEntries(bootstrap.publishFailures) || post.template) {
		throw new Error('The Loomly Builder is in a template or resubmission flow.');
	}
	if (postId === undefined) {
		const permissions = calendar.permissions == null ? {} : record(calendar.permissions, 'Loomly calendar permissions');
		if (permissions.new_post === false || calendar.archived === true) throw new Error('Loomly does not allow creating a draft in this calendar.');
		if (post.id != null || hasFlowEntries(bootstrap.cloneToCalendarIds) || post.from_template_id || post.from_post_id
			|| post.from_draft_idea_id || hasFlowEntries(post.clone_to_calendar_ids) || hasFlowEntries(post.clone_to_calendars_attributes)) {
			throw new Error('Creating a draft requires a blank Builder for a single calendar.');
		}
		return { calendar, post };
	}
	requireFields(post, editFields);
	if (post.id !== postId || post.calendar_id !== calendarId) throw new Error('The Loomly Builder returned a different post.');
	if (post.state !== 'draft' || post.template !== false) throw new Error('Only existing drafts can be edited with this operation.');
	const permissions = record(post.permissions, 'Loomly post permissions');
	if (permissions.edit !== true || permissions.update !== true || post.publishing_locked) {
		throw new Error('Loomly does not allow editing this post.');
	}
	numericIds(post.label_ids, 'Post label IDs');
	serializePost(post);
	promoteDate(post);
	return { calendar, post };
}

function publicDraft(post: IDataObject): IDataObject {
	const selected = activeServices(post);
	const overrides = record(post.overrides);
	return {
		...project(post, ['id', 'calendar_id', 'state', 'subject', 'copy', 'date', 'label_ids', 'custom_channel_name']),
		services: selected,
		channels: Object.fromEntries(selected.map((service) => [service, project(jsonObject(overrides[service]) ?? {}, ['copy', 'date'])])),
	};
}

function revision(post: IDataObject): string {
	const snapshot = {
		post: serializePost(post, false), state: post.state, permissions: post.permissions, publishing_locked: post.publishing_locked,
	};
	return createHash('sha256').update(JSON.stringify(canonical(snapshot))).digest('hex');
}

function draftDiff(before: IDataObject, after: IDataObject): IDataObject {
	const old = publicDraft(before);
	const next = publicDraft(after);
	const diff: IDataObject = {};
	for (const key of ['subject', 'copy', 'date', 'label_ids', 'services', 'custom_channel_name']) {
		if (!equals({ [key]: old[key] }, { [key]: next[key] })) diff[key] = { before: old[key] ?? null, after: next[key] ?? null };
	}
	const oldOverrides = record(before.overrides);
	const nextOverrides = record(after.overrides);
	const channelCopy: IDataObject = {};
	for (const service of activeServices(after)) {
		const beforeVariant = oldOverrides[service] == null ? {} : record(oldOverrides[service]);
		const afterVariant = nextOverrides[service] == null ? {} : record(nextOverrides[service]);
		if (!equals(beforeVariant.copy, afterVariant.copy)) {
			channelCopy[service] = { before: beforeVariant.copy ?? null, after: afterVariant.copy ?? null };
		}
	}
	if (Object.keys(channelCopy).length) diff.channels = channelCopy;
	return diff;
}

function updateServices(post: IDataObject, calendar: IDataObject, selected: unknown): void {
	if (!Array.isArray(selected) || selected.length === 0
		|| selected.some((name) => typeof name !== 'string' || !services.includes(name))
		|| new Set(selected).size !== selected.length) {
		throw new Error('Select at least one distinct supported Loomly channel.');
	}
	const identities = record(calendar.identities, 'Loomly calendar channel connections');
	if (selected.some((name: string) => !identities[name])) throw new Error('A selected channel is unavailable in this calendar.');
	const previous = activeServices(post);
	const nativeOverrides = record(post.overrides, 'Loomly channel overrides');
	for (const name of selected.filter((item: string) => !previous.includes(item))) {
		const flags = post.media_overrides == null ? {} : record(post.media_overrides);
		const variant = nativeOverrides[name] == null ? {} : record(nativeOverrides[name]);
		const effective = flags[name] ? variant.attachments : post.attachments;
		if (Array.isArray(effective) && effective.some((item) => record(item).attachable_type === 'Document')) {
			throw new Error('A channel cannot be added to a draft with an existing document attachment using this operation.');
		}
	}
	for (const name of previous.filter((item) => !selected.includes(item))) {
		for (const key of ['publishing_strategy_overrides', 'post_type_overrides']) {
			if (post[key] == null) continue;
			const flags = record(post[key], 'Loomly post overrides');
			delete flags[name];
			post[key] = Object.keys(flags).length ? flags : null;
		}
		for (const key of clearedServiceFields[name] ?? []) post[key] = null;
	}
	const existing = Object.keys(serviceValues(post.services));
	post.services = Object.fromEntries([...new Set<string>([...existing, ...selected])].map((name) => [name, selected.includes(name)]));
	promoteDate(post);
}

function updateChannelCopy(post: IDataObject, channels: unknown, isNew: boolean): void {
	const requested = record(channels, 'Channel changes');
	const overrides = record(post.overrides, 'Loomly channel overrides');
	const selected = activeServices(post);
	if (!Object.keys(requested).length) throw new Error('Provide a copy change for at least one selected channel.');
	for (const [service, value] of Object.entries(requested)) {
		if (!selected.includes(service)) throw new Error('Personalize only channels selected for this post.');
		const change = record(value, 'Channel change');
		if (Object.keys(change).length !== 1 || !Object.hasOwn(change, 'copy')) throw new Error('Channel changes accept only copy.');
		const source = overrides[service] == null ? {} : record(overrides[service], 'Loomly channel override');
		if (Array.isArray(source.fragments) && source.fragments.length) throw new Error('Channel copy on a threaded post requires the Loomly Builder.');
		const copy = isNew ? { mode: 'set', value: change.copy } : record(change.copy, 'Channel copy change');
		const mode = copy.mode;
		if (mode !== 'set' && mode !== 'inherit') throw new Error('Use channel copy mode set or inherit.');
		if ((mode === 'set' && (typeof copy.value !== 'string' || Object.keys(copy).length !== 2))
			|| (mode === 'inherit' && Object.keys(copy).length !== 1)) {
			throw new Error('Channel copy set requires a string value. Inherit uses the generic copy.');
		}
		if (!equals(urls(source.copy ?? post.copy), urls(mode === 'set' ? copy.value : post.copy))) {
			throw new Error('Changes to links in channel copy require the Loomly Builder.');
		}
		if (mode === 'set') source.copy = copy.value;
		else {
			delete source.copy;
			delete source.shorten_urls;
		}
		if (Object.keys(source).length || Object.hasOwn(overrides, service)) overrides[service] = source;
	}
}

function applyDraftChanges(post: IDataObject, calendar: IDataObject, input: IDataObject, labelIds: Set<number>, isNew: boolean): IDataObject {
	const allowed = new Set(['subject', 'copy', 'date', 'services', 'label_ids', 'channels']);
	if (!isNew) {
		allowed.add('labels_mode');
		allowed.add('custom_channel_name');
	}
	const changes = record(input, 'Draft changes');
	const fields = Object.keys(changes);
	if (!fields.length || fields.some((key) => !allowed.has(key))) throw new Error('Provide only supported draft fields.');
	if (isNew && !Object.hasOwn(changes, 'services')) throw new Error('Choose at least one channel when creating a draft.');
	const updated = structuredClone(post);
	if (Object.hasOwn(changes, 'services')) updateServices(updated, calendar, changes.services);
	for (const field of ['subject', 'copy']) {
		if (!Object.hasOwn(changes, field)) continue;
		if (typeof changes[field] !== 'string') throw new Error(`${field} must be a string.`);
		updated[field] = changes[field];
	}
	if (Object.hasOwn(changes, 'date')) {
		updated.date = dateWithZone(changes.date);
		for (const service of activeServices(updated)) {
			const overrides = record(updated.overrides);
			if (overrides[service] != null) delete record(overrides[service]).date;
		}
	}
	if (Object.hasOwn(changes, 'custom_channel_name')) {
		const name = changes.custom_channel_name;
		if (typeof name !== 'string' || name.length > 10000 || /[\x00-\x1f\x7f\x85\u2028\u2029]/.test(name)) {
			throw new Error('Provide a single-line custom channel name of at most 10,000 characters.');
		}
		if (!activeServices(updated).includes('custom_channel')) throw new Error('Select Custom Channel before changing its name.');
		updated.custom_channel_name = name;
	}
	const labelMode = Object.hasOwn(changes, 'labels_mode') ? changes.labels_mode : (isNew ? 'replace' : 'add');
	if ((labelMode !== 'add' && labelMode !== 'replace')
		|| (Object.hasOwn(changes, 'labels_mode') && !Object.hasOwn(changes, 'label_ids'))) {
		throw new Error('Use labels_mode add or replace together with label_ids.');
	}
	if (Object.hasOwn(changes, 'label_ids')) {
		const ids = numericIds(changes.label_ids, 'Label IDs');
		if (ids.some((id) => !labelIds.has(id))) throw new Error('A label does not belong to this calendar.');
		const existing = labelMode === 'add' ? numericIds(post.label_ids, 'Post label IDs') : [];
		updated.label_ids = [...new Set([...existing, ...ids])].sort((a, b) => a - b);
	}
	if (Object.hasOwn(changes, 'channels')) updateChannelCopy(updated, changes.channels, isNew);
	return updated;
}

function contentOf(post: IDataObject): IDataObject {
	// A signed cover URL can rotate even when the asset and its metadata are unchanged.
	const payload = serializePost({ ...post, overrides: post.overrides ?? {} }, false);
	delete payload.build_version;
	return payload;
}

function knownId(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function jsonObject(value: unknown): IDataObject | undefined {
	return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as IDataObject : undefined;
}

function responseId(response: unknown, calendarId: number): number | undefined {
	const value = jsonObject(response);
	if (!value || value.redirect_to || (value.calendar_id != null && value.calendar_id !== calendarId)) return undefined;
	return knownId(value.id);
}

function confirmedResult(calendarId: number, postId: number): IDataObject {
	return { calendar_id: calendarId, post_id: postId, url: LOOMLY_ORIGIN + postPath(calendarId, postId), changed: true, verified: true };
}

function uncertain(calendarId: number, postId?: number, commentId?: number, candidateIds: number[] = []): LoomlyWriteUncertainError {
	const details = [
		`calendar ${calendarId}`,
		...(postId === undefined ? [] : [`post ${postId}`]),
		...(commentId === undefined ? [] : [`comment ${commentId}`]),
	];
	const candidates = candidateIds.length ? ` Possible comment IDs: ${candidateIds.join(', ')}.` : '';
	return new LoomlyWriteUncertainError(`Loomly did not confirm the write for ${details.join(', ')}.${candidates} Check the result in Loomly before running the operation again.`);
}

function workflowIdentity(post: IDataObject, context: IDataObject, calendarId: number, postId: number) {
	const calendar = record(context.calendar, 'Loomly workflow calendar');
	const user = record(context.current_user, 'Loomly workflow user');
	if (post.id !== postId || post.calendar_id !== calendarId || post.type !== 'post' || calendar.id !== calendarId || !knownId(user.id)) {
		throw new Error('Loomly returned an unexpected post, calendar or user.');
	}
	return { calendar, userId: user.id, permissions: record(post.permissions, 'Loomly post permissions') };
}

function stateDates(post: IDataObject): IDataObject {
	const selected = activeServices(post);
	if (!selected.length) throw new Error('Choose at least one channel before scheduling a draft.');
	const overrides = post.overrides == null ? {} : record(post.overrides);
	const dates: IDataObject = {};
	const now = Date.now();
	for (const service of selected) {
		const variant = overrides[service] == null ? {} : record(overrides[service]);
		const date = dateWithZone(variant.date || post.date);
		if (Date.parse(date) <= now) throw new Error('Every selected channel needs a future publishing date.');
		dates[service] = date;
	}
	return dates;
}

function commentsById(events: IDataObject[], calendarId: number, postId: number): Map<number, IDataObject> {
	const comments = new Map<number, IDataObject>();
	for (const event of events) {
		if (event.action !== 'comment') continue;
		const comment = record(event.target, 'Loomly comment');
		const id = knownId(comment.id);
		const user = jsonObject(comment.user) ?? jsonObject(event.user);
		if (!id || !user || typeof comment.private !== 'boolean'
			|| (comment.body != null && typeof comment.body !== 'string')
			|| (comment.calendar_id != null && comment.calendar_id !== calendarId)
			|| (comment.post_id != null && comment.post_id !== postId)) {
			throw new Error('Loomly returned a comment with an unexpected structure or identity.');
		}
		const normalized = { ...comment, body: comment.body ?? '', user };
		if (comments.has(id) && !equals(comments.get(id), normalized)) throw new Error('Loomly returned conflicting versions of the same comment.');
		comments.set(id, normalized);
	}
	return comments;
}

export class LoomlyWrites {
	constructor(private readonly client: LoomlyClient) {}

	async createDraft(calendarId: number, content: IDataObject): Promise<IDataObject> {
		const cid = positiveId(calendarId, 'Calendar ID');
		const path = `/calendars/${cid}/posts`;
		const { bootstrap, csrf } = await this.client.getBuilder(cid);
		const { calendar, post: defaults } = validateBuilder(bootstrap, cid);
		const labels = new Set((await this.client.listLabels(cid)).map((label) => positiveId(label.id, 'Calendar label ID')));
		const defaultLabels = defaults.label_ids == null ? [] : numericIds(defaults.label_ids, 'Default label IDs');
		if (defaultLabels.some((id) => !labels.has(id))) throw new Error('The Loomly Builder supplied a label outside this calendar.');
		const base = {
			...project(defaults, ['date', 'shorten_urls', 'build_version']),
			id: null, calendar_id: cid, state: 'draft', template: false, date: defaults.date ?? null,
			subject: null, copy: '', label_ids: defaultLabels, note_ids: [], attachments: [],
			services: Object.fromEntries(services.map((name) => [name, false])), overrides: {}, media_overrides: {},
		};
		const desired = applyDraftChanges(base, calendar, content, labels, true);
		let response: unknown;
		try {
			response = await this.client.write('POST', path + '.json', path + '/new', csrf, savePayload(desired, true));
		} catch (error) {
			if (!(error instanceof LoomlyWriteUncertainError)) throw error;
			throw uncertain(cid);
		}
		const postId = responseId(response, cid);
		if (!postId) throw uncertain(cid);
		try {
			const result = await this.client.getBuilder(cid, postId);
			const actual = validateBuilder(result.bootstrap, cid, postId).post;
			const author = jsonObject(bootstrap.user)?.id;
			const checkAuthor = jsonObject(result.bootstrap.user)?.id;
			if (author != null && checkAuthor != null && author !== checkAuthor) throw uncertain(cid, postId);
			if (
				!equals(activeServices(desired), activeServices(actual))
				|| !equals(numericIds(desired.label_ids, 'Draft labels').sort(), numericIds(actual.label_ids, 'Post labels').sort())
				|| desired.copy !== actual.copy
				|| (Object.hasOwn(content, 'subject') && desired.subject !== actual.subject)
				|| (Object.hasOwn(content, 'date') && dateWithZone(desired.date) !== dateWithZone(actual.date))
				|| (Array.isArray(actual.attachments) && actual.attachments.length > 0)
			) throw uncertain(cid, postId);
			const actualOverrides = record(actual.overrides);
			for (const [service, expected] of Object.entries(record(desired.overrides))) {
				if (record(expected).copy !== record(actualOverrides[service]).copy) throw uncertain(cid, postId);
			}
			return { ...confirmedResult(cid, postId), post: publicDraft(actual), revision: revision(actual) };
		} catch {
			throw uncertain(cid, postId);
		}
	}

	private async planUpdate(calendarId: number, postId: number, changes: IDataObject) {
		const { bootstrap, csrf } = await this.client.getBuilder(calendarId, postId);
		const { post, calendar } = validateBuilder(bootstrap, calendarId, postId);
		const labels = new Set((await this.client.listLabels(calendarId)).map((label) => positiveId(label.id, 'Calendar label ID')));
		const desired = applyDraftChanges(post, calendar, changes, labels, false);
		return { post, desired, csrf, revision: revision(post), diff: draftDiff(post, desired) };
	}

	async prepareDraftUpdate(calendarId: number, postId: number, changes: IDataObject): Promise<IDataObject> {
		const cid = positiveId(calendarId, 'Calendar ID');
		const pid = positiveId(postId, 'Post ID');
		const plan = await this.planUpdate(cid, pid, changes);
		return { calendar_id: cid, post_id: pid, state: plan.post.state, revision: plan.revision, diff: plan.diff };
	}

	async updateDraft(calendarId: number, postId: number, changes: IDataObject, expectedRevision?: string): Promise<IDataObject> {
		const cid = positiveId(calendarId, 'Calendar ID');
		const pid = positiveId(postId, 'Post ID');
		return await serializeWrite(postPath(cid, pid), () => this.saveDraftUpdate(cid, pid, changes, expectedRevision));
	}

	private async saveDraftUpdate(cid: number, pid: number, changes: IDataObject, expectedRevision?: string): Promise<IDataObject> {
		const path = postPath(cid, pid);
		const plan = await this.planUpdate(cid, pid, changes);
		if (expectedRevision && expectedRevision !== plan.revision) {
			throw new Error('The draft changed after preparation. Preview the update again.');
		}
		if (equals(serializePost(plan.post), serializePost(plan.desired))) {
			return { ...confirmedResult(cid, pid), changed: false, post: publicDraft(plan.post), revision: plan.revision, diff: plan.diff };
		}
		try {
			await this.client.write('PUT', path + '.json', path + '/edit', plan.csrf, savePayload(plan.desired, false));
		} catch (error) {
			if (!(error instanceof LoomlyWriteUncertainError)) throw error;
		}
		try {
			const { bootstrap } = await this.client.getBuilder(cid, pid);
			const actual = validateBuilder(bootstrap, cid, pid).post;
			if (!equals(contentOf(plan.desired), contentOf(actual))) throw uncertain(cid, pid);
			return { ...confirmedResult(cid, pid), post: publicDraft(actual), revision: revision(actual), diff: plan.diff };
		} catch {
			throw uncertain(cid, pid);
		}
	}

	async changeState(calendarId: number, postId: number, targetState: string): Promise<IDataObject> {
		const cid = positiveId(calendarId, 'Calendar ID');
		const pid = positiveId(postId, 'Post ID');
		return await serializeWrite(postPath(cid, pid), () => this.applyStateChange(cid, pid, targetState));
	}

	private async applyStateChange(cid: number, pid: number, targetState: string): Promise<IDataObject> {
		const path = postPath(cid, pid);
		const target = targetState === 'pending' ? 'pending_approval' : targetState;
		if (target !== 'pending_approval' && target !== 'scheduled') throw new Error('Choose Pending Approval or Scheduled.');
		const before = await this.client.getWorkflow(cid, pid);
		const { calendar, userId, permissions } = workflowIdentity(before.post, before.context, cid, pid);
		if (before.post.state !== 'draft' || before.post.publishing_locked !== false) {
			throw new Error('Only an unlocked draft can be submitted or scheduled.');
		}
		const available: unknown = before.post.available_states;
		if (!Array.isArray(available) || available.some((value) => typeof value !== 'string')
			|| !available.includes(target) || permissions['set_state_to_' + target] !== true) {
			throw new Error('Loomly does not permit this state transition.');
		}
		const state = record(before.post.state_context, 'Loomly workflow state');
		const blocked = state.guard_blocked_states ?? [];
		const transitions = state.guard_transitions ?? [];
		if (!Array.isArray(blocked) || blocked.some((value) => typeof value !== 'string') || !Array.isArray(transitions)) {
			throw new Error('Loomly returned an unknown workflow guard structure.');
		}
		const guards = transitions.map((value) => record(value, 'Loomly workflow guard'));
		const override = permissions['override_guard_for_' + target] === true && state.guard
			&& guards.some((value) => value.user_id === userId);
		if (blocked.includes(target) || override) throw new Error('A Loomly workflow guard prevents this transition.');
		let dates: IDataObject = {};
		if (target === 'scheduled') {
			if (permissions.schedule !== true || calendar.publishing_type !== 'native') {
				throw new Error('Loomly requires native scheduling permission and a native-publishing calendar.');
			}
			dates = stateDates(before.post);
		}
		const body = target === 'scheduled' ? { event: 'schedule' } : { state: target };
		try {
			await this.client.write('POST', path + '/update_state.json', path, before.csrf, body);
		} catch (error) {
			if (!(error instanceof LoomlyWriteUncertainError)) throw error;
		}
		try {
			const after = await this.client.getWorkflow(cid, pid);
			const identity = workflowIdentity(after.post, after.context, cid, pid);
			if (after.post.state !== target || identity.userId !== userId
				|| (target === 'scheduled' && record(after.post.state_context).publishing_manually !== false)
				|| !equals(contentOf(before.post), contentOf(after.post))) throw uncertain(cid, pid);
			return { ...confirmedResult(cid, pid), from_state: 'draft', state: target, effective_dates: dates };
		} catch {
			throw uncertain(cid, pid);
		}
	}

	async addComment(calendarId: number, postId: number, body: string, isPrivate?: boolean): Promise<IDataObject> {
		return await this.comment(calendarId, postId, body, isPrivate);
	}

	async replyComment(calendarId: number, postId: number, commentId: number, body: string, isPrivate?: boolean): Promise<IDataObject> {
		return await this.comment(calendarId, postId, body, isPrivate, positiveId(commentId, 'Source comment ID'));
	}

	private async comment(calendarId: number, postId: number, body: string, isPrivate?: boolean, sourceId?: number): Promise<IDataObject> {
		const cid = positiveId(calendarId, 'Calendar ID');
		const pid = positiveId(postId, 'Post ID');
		if (typeof body !== 'string' || !body.trim() || Array.from(body).length > 10000
			|| /[\u0000\uD800-\uDFFF]/u.test(body)) {
			throw new Error('Provide a nonempty internal comment of at most 10,000 characters.');
		}
		if (isPrivate !== undefined && typeof isPrivate !== 'boolean') throw new Error('Private visibility must be a boolean.');
		return await serializeWrite(postPath(cid, pid), () => this.postComment(cid, pid, body, isPrivate, sourceId));
	}

	private async postComment(cid: number, pid: number, body: string, isPrivate?: boolean, sourceId?: number): Promise<IDataObject> {
		const path = postPath(cid, pid);
		const workflow = await this.client.getWorkflow(cid, pid);
		const { permissions, userId } = workflowIdentity(workflow.post, workflow.context, cid, pid);
		if (permissions.create_comment !== true) throw new Error('Loomly does not allow commenting on this post.');
		const baseline = commentsById(await this.client.getHistory(cid, pid), cid, pid);
		const source = sourceId === undefined ? undefined : baseline.get(sourceId);
		if (sourceId !== undefined && !source) throw new Error('The source comment was not found on this post.');
		const visibility = isPrivate ?? (source?.private === true);
		if (source?.private === true && !visibility) throw new Error('A reply to a private comment must remain private.');
		if (visibility && permissions.make_comment_private !== true) throw new Error('Loomly does not allow private comments on this post.');
		let response: unknown;
		try {
			response = await this.client.write('POST', path + '/comments.json', path, workflow.csrf, {
				comment: { body, make_private: visibility, attachments: [] },
			});
		} catch (error) {
			if (!(error instanceof LoomlyWriteUncertainError)) throw error;
		}
		const commentId = responseId(response, cid);
		const matches = (id: number, comment: IDataObject) => !baseline.has(id)
			&& comment.body === body && comment.private === visibility && record(comment.user).id === userId;
		let updated: Map<number, IDataObject>;
		try {
			updated = commentsById(await this.client.getHistory(cid, pid), cid, pid);
		} catch {
			throw uncertain(cid, pid, commentId);
		}
		if (!commentId) {
			const candidateIds = [...updated].filter(([id, comment]) => matches(id, comment)).map(([id]) => id).slice(0, 10);
			throw uncertain(cid, pid, undefined, candidateIds);
		}
		const written = updated.get(commentId);
		if (!written || !matches(commentId, written)) throw uncertain(cid, pid, commentId);
		return {
			...confirmedResult(cid, pid), comment_id: commentId, private: visibility,
			...(sourceId === undefined ? {} : { source_comment_id: sourceId, reply_mode: 'post_discussion' }),
		};
	}
}
