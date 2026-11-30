import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import type { IDataObject, IExecuteFunctions, INodeExecutionData, INodeType, INodeTypeDescription } from 'n8n-workflow';
import { LoomlyClient, LOOMLY_ORIGIN, loomlyClient, normalizeComment, positiveId, postPath, project, record } from './client';
import { properties } from './properties';
import { projectPostImages } from './postImages';
import { LoomlyWrites } from './writes';
import { readEvent, sendEvent } from './webhooks';

function readJson(value: unknown): IDataObject {
	if (typeof value !== 'string') return record(value, 'JSON fields');
	try {
		return record(JSON.parse(value || '{}'), 'JSON fields');
	} catch {
		throw new Error('Enter a JSON object in this field.');
	}
}

function linkedPost(calendarId: number, postId: number): IDataObject {
	return { calendar_id: calendarId, post_id: postId, post_url: LOOMLY_ORIGIN + postPath(calendarId, postId) };
}

async function listPosts(client: LoomlyClient, calendarId: number, options: IDataObject): Promise<IDataObject> {
	const month = options.month == null ? undefined : positiveId(options.month, 'Month');
	const year = options.year == null ? undefined : positiveId(options.year, 'Year');
	const startPage = positiveId(options.page ?? 1, 'Page');
	const allPages = options.allPages === true;
	if (allPages && (month === undefined || year === undefined || startPage !== 1)) {
		throw new Error('Reading all pages requires Month and Year and must start at page 1.');
	}
	const pageLimit = allPages ? positiveId(options.maxPages ?? 20, 'Maximum Pages') : 1;
	if (pageLimit > 100) throw new Error('Maximum Pages must not exceed 100.');
	const pages = [];
	const fingerprints = new Set<string>();
	const posts = new Map<number, IDataObject>();
	let complete = false;
	for (let page = startPage; page < startPage + pageLimit; page++) {
		const batch = await client.listPostsPage(calendarId, { month, year, page });
		pages.push({ page, server_entries: batch.serverEntries });
		if (!batch.serverEntries) {
			complete = allPages;
			break;
		}
		if (fingerprints.has(batch.fingerprint)) throw new Error('Loomly repeated a calendar page. Try again before relying on the result.');
		fingerprints.add(batch.fingerprint);
		for (const post of batch.posts) posts.set(positiveId(post.id), post);
	}
	const query = typeof options.query === 'string' ? options.query.toLowerCase() : '';
	const filtered = [...posts.values()].filter((post) =>
		(!options.state || post.state === options.state)
		&& (!query || String(post.subject ?? post.name ?? '').toLowerCase().includes(query)));
	return {
		calendar_id: calendarId, posts: filtered, count: filtered.length,
		coverage: {
			scope: month === undefined ? 'default_calendar_view' : 'calendar_month',
			month: month ?? null, year: year ?? null, pages, all_history: false,
			pagination_complete: complete, max_pages_reached: allPages && !complete,
		},
	};
}

function normalizeHistoryRow(row: IDataObject, calendarId: number, postId: number, includePrivate: boolean): IDataObject | null {
	const metadata = project(row, ['id', 'action', 'created_at', 'updated_at']);
	if (row.action === 'comment') {
		const comment = normalizeComment(row, calendarId, postId, includePrivate);
		return comment ? { ...metadata, ...linkedPost(calendarId, postId), comment } : null;
	}
	const normalized: IDataObject = {};
	if (row.action === 'change_state' && Array.isArray(row.payload)) {
		if (typeof row.payload[0] === 'string') normalized.from_state = row.payload[0];
		if (typeof row.payload[1] === 'string') normalized.to_state = row.payload[1];
	} else if (row.action === 'change_assigned_to' && Array.isArray(row.payload)) {
		if (Array.isArray(row.payload[0])) normalized.from_user_ids = row.payload[0].filter(Number.isSafeInteger);
		if (Array.isArray(row.payload[1])) normalized.to_user_ids = row.payload[1].filter(Number.isSafeInteger);
	} else if (row.action === 'change_details' && row.target !== null && typeof row.target === 'object' && !Array.isArray(row.target)) {
		const changes = record(row.target).payload;
		if (changes && typeof changes === 'object' && !Array.isArray(changes)) normalized.changed_fields = Object.keys(changes);
	}
	return { ...metadata, ...linkedPost(calendarId, postId), normalized };
}

function readBinaryField(value: unknown): string {
	if (typeof value !== 'string' || !/^[\w-]{1,100}$/.test(value) || ['__proto__', 'constructor', 'prototype'].includes(value)) {
		throw new Error('The output binary field must contain 1–100 letters, digits, underscores or hyphens.');
	}
	return value;
}

async function runOperation(context: IExecuteFunctions, index: number): Promise<INodeExecutionData | INodeExecutionData[]> {
	const param = (name: string) => context.getNodeParameter(name, index);
	const resource = param('resource');
	const operation = param('operation');
	const action = `${resource}.${operation}`;
	if (action === 'event.sendWebhook') {
		const credential = await context.getCredentials('loomlyWebhookDestinationApi', index);
		const event = readEvent(readJson(param('eventPayload')));
		return { json: await sendEvent(context.helpers.httpRequest.bind(context.helpers), credential, event) };
	}
	const client = await loomlyClient(context, index);
	if (action === 'calendar.list') {
		const calendars = await client.listCalendars();
		return { json: { calendars, count: calendars.length } };
	}

	const calendarId = positiveId(param('calendarId'), 'Calendar ID');
	if (action === 'label.list') {
		const labels = await client.listLabels(calendarId);
		return { json: { calendar_id: calendarId, labels, count: labels.length } };
	}
	if (action === 'post.list') return { json: await listPosts(client, calendarId, record(param('listOptions'))) };

	const writes = new LoomlyWrites(client);
	if (action === 'post.create') {
		const fields = { ...readJson(param('draftFields')) };
		const subject = param('subject');
		const copy = param('copy');
		const date = param('date');
		const services = param('services');
		if (subject) fields.subject = subject;
		if (copy) fields.copy = copy;
		if (date) fields.date = date;
		if (Array.isArray(services) && services.length) fields.services = services;
		return { json: await writes.createDraft(calendarId, fields) };
	}

	const postId = positiveId(param('postId'), 'Post ID');
	const link = linkedPost(calendarId, postId);
	switch (action) {
		case 'post.get': {
			const { post, context: postContext } = await client.getWorkflow(calendarId, postId);
			const calendar = postContext.calendar;
			const details = project(post, ['id', 'calendar_id', 'type', 'subject', 'date', 'effective_date', 'copy',
				'services', 'state', 'available_states', 'assigned_to_ids', 'label_ids', 'custom_channel_name', 'created_at', 'updated_at']);
			if (post.label_ids == null) details.label_ids = null;
			if (post.custom_channel_name == null) details.custom_channel_name = null;
			return { json: { ...link, post: { ...details, ...projectPostImages(post) }, calendar: calendar ? project(record(calendar), ['id', 'name']) : null } };
		}
		case 'post.prepare':
			return { json: await writes.prepareDraftUpdate(calendarId, postId, readJson(param('changes'))) };
		case 'post.update':
			return { json: await writes.updateDraft(calendarId, postId, readJson(param('changes')), String(param('revision') || '') || undefined) };
		case 'post.changeState':
			return { json: await writes.changeState(calendarId, postId, String(param('targetState'))) };
		case 'comment.add':
			return { json: await writes.addComment(calendarId, postId, String(param('body')), param('privateComment') === true) };
		case 'comment.reply': {
			const visibility = param('visibility');
			if (!['private', 'public', 'inherit'].includes(String(visibility))) throw new Error('Choose a reply visibility.');
			const isPrivate = visibility === 'inherit' ? undefined : visibility === 'private';
			return { json: await writes.replyComment(calendarId, postId, positiveId(param('commentId'), 'Comment ID'), String(param('body')), isPrivate) };
		}
		case 'comment.list':
		case 'history.list': {
			const includePrivate = param('includePrivate') === true;
			const history = await client.getHistory(calendarId, postId);
			if (resource === 'comment') {
				const comments = history.map((row) => normalizeComment(row, calendarId, postId, includePrivate))
					.filter((row): row is IDataObject => row !== null);
				return { json: { ...link, comments, count: comments.length, all_history: false } };
			}
			const filter = String(param('actionFilter') || '').trim();
			const events = history.filter((row) => !filter || row.action === filter)
				.map((row) => normalizeHistoryRow(row, calendarId, postId, includePrivate))
				.filter((row): row is IDataObject => row !== null);
			return { json: { ...link, events, count: events.length, all_history: false } };
		}
		case 'attachment.download': {
			const attachmentId = positiveId(param('attachmentId'), 'Attachment ID');
			const binaryField = readBinaryField(param('binaryProperty'));
			const downloaded = await client.downloadDocument(calendarId, postId, attachmentId, param('includePrivate') === true);
			return {
				json: { ...link, attachment_id: attachmentId, comment_id: downloaded.commentId, file_name: downloaded.fileName },
				binary: {
					[binaryField]: await context.helpers.prepareBinaryData(downloaded.data, downloaded.fileName, 'application/pdf'),
				},
			};
		}
		case 'attachment.downloadPostImages': {
			const source = param('mediaSource');
			if (source !== 'effective' && source !== 'general') throw new Error('Choose a post image source.');
			const selection = param('attachmentId');
			const attachmentId = selection === '' || selection == null ? undefined : positiveId(selection, 'Post attachment ID');
			const binaryField = readBinaryField(param('binaryProperty'));
			const output: INodeExecutionData[] = [];
			for await (const image of client.downloadPostImages(calendarId, postId, source, attachmentId)) {
				output.push({
					json: {
						...link, ...image.ref, file_name: image.fileName, mime_type: image.mimeType,
						media_source: source, image_variant: image.variant,
					},
					binary: {
						[binaryField]: await context.helpers.prepareBinaryData(image.data, image.fileName, image.mimeType),
					},
				});
			}
			return output;
		}
		default:
			throw new Error('Unknown Loomly operation.');
	}
}

export class Loomly implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Loomly',
		name: 'loomly',
		icon: 'file:loomly.svg',
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["resource"] + ": " + $parameter["operation"]}}',
		description: 'Read and update Loomly using your own web session',
		defaults: { name: 'Loomly' },
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{ name: 'loomlySessionApi', required: true, displayOptions: { hide: { resource: ['event'] } } },
			{ name: 'loomlyWebhookDestinationApi', required: true, displayOptions: { show: { resource: ['event'] } } },
		],
		properties,
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const output: INodeExecutionData[] = [];
		const input = this.getInputData();
		for (let index = 0; index < input.length; index++) {
			try {
				const result = await runOperation(this, index);
				for (const item of Array.isArray(result) ? result : [result]) {
					output.push({ ...item, pairedItem: { item: index } });
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : 'Loomly operation failed.';
				if (!this.continueOnFail()) throw new NodeOperationError(this.getNode(), message, { itemIndex: index });
				output.push({ json: { error: message }, pairedItem: { item: index } });
			}
		}
		return [output];
	}
}
