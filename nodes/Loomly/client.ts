import { load } from 'cheerio';
import type { IDataObject, IHttpRequestOptions } from 'n8n-workflow';
import { getImageSources, imageFilename, imageFormat } from './imageStorage';
import { getPostImageAssociations } from './postImages';
import type { PostImageAssociation, PostImageRef } from './postImages';

export const LOOMLY_ORIGIN = 'https://app.loomly.com';
const DOCUMENT_HOST = 'loomly-prod-document-uploads.s3.amazonaws.com';
const MAX_RESPONSE = 20 * 1024 * 1024;
const MAX_DOCUMENT = 50 * 1024 * 1024;
const MAX_IMAGE = 20 * 1024 * 1024;
const SESSION_NAME = '_loomly_session';
const SESSION_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{1,8192}$/;
export const LOOMLY_SERVICES = [
	'bluesky', 'custom_channel', 'facebook', 'google', 'instagram', 'linkedin',
	'pinterest', 'snapchat', 'threads', 'tiktok', 'twitter', 'youtube',
] as const;

type HttpRequest = (options: IHttpRequestOptions) => Promise<unknown>;
type CredentialContext = {
	helpers: { httpRequest: HttpRequest };
	getCredentials(type: string, itemIndex?: number): Promise<IDataObject>;
};

type Response = {
	body: unknown;
	headers: Record<string, string | string[] | undefined>;
	statusCode: number;
};

interface DownloadedPostImage {
	ref: PostImageRef;
	data: Buffer;
	fileName: string;
	mimeType: string;
	variant: string;
}

export class LoomlyHttpError extends Error {
	constructor(public readonly statusCode: number, message: string) {
		super(message);
	}
}

export class LoomlyWriteUncertainError extends Error {
	constructor(message = 'Loomly may have accepted the write. Inspect the result in Loomly before any retry.') {
		super(message);
	}
}

export function record(value: unknown, label = 'Loomly response'): IDataObject {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new Error(`${label} must be an object.`);
	}
	return value as IDataObject;
}

export function records(value: unknown, label: string): IDataObject[] {
	if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
	return value.map((entry) => record(entry, label));
}

export function positiveId(value: unknown, label = 'ID'): number {
	const id = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value;
	if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) {
		throw new Error(`${label} must be a positive safe integer.`);
	}
	return id;
}

export function postPath(calendarId: number, postId: number): string {
	return `/calendars/${positiveId(calendarId, 'Calendar ID')}/posts/${positiveId(postId, 'Post ID')}`;
}

export function project(source: IDataObject, keys: readonly string[]): IDataObject {
	return Object.fromEntries(keys.filter((key) => Object.hasOwn(source, key)).map((key) => [key, source[key]]));
}

function numericIds(value: unknown, label: string): number[] {
	if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
	const ids = value.map((entry) => positiveId(entry, label));
	if (new Set(ids).size !== ids.length) throw new Error(`${label} must not contain duplicates.`);
	return ids;
}

function readHeader(response: Response, key: string): string {
	const value = response.headers[key];
	return typeof value === 'string' ? value : '';
}

function parsePage(html: string, component: string): { data: IDataObject; csrf?: string } {
	const $ = load(html);
	const scripts = $('script[type="application/json"]').filter(
		(_index, element) => $(element).attr('data-component-name') === component,
	);
	if (scripts.length !== 1) throw new Error(`The Loomly ${component} data could not be found. Check the session and access in Loomly.`);
	let data: unknown;
	try {
		data = JSON.parse(scripts.text());
	} catch {
		throw new Error(`The Loomly ${component} data could not be decoded.`);
	}
	const tokens = $('meta[name="csrf-token"]');
	const csrf = tokens.length === 1 ? tokens.attr('content') : undefined;
	return { data: record(data, 'Loomly page data'), csrf: csrf && /^[\x21-\x7e]{1,2048}$/.test(csrf) ? csrf : undefined };
}

export function normalizeComment(event: IDataObject, calendarId: number, postId: number, includePrivate: boolean): IDataObject | null {
	if (event.action !== 'comment') return null;
	const target = record(event.target, 'Loomly comment');
	if (typeof target.private !== 'boolean' || (target.private && !includePrivate)) return null;
	const id = positiveId(target.id, 'Comment ID');
	if ((target.calendar_id != null && target.calendar_id !== calendarId)
		|| (target.post_id != null && target.post_id !== postId)
		|| (target.body != null && typeof target.body !== 'string')) {
		throw new Error('The Loomly comment does not match the post or has an invalid body.');
	}
	const user = target.user ?? event.user;
	const attachments = target.attachments == null ? [] : records(target.attachments, 'Loomly attachments');
	return {
		...project(target, ['body', 'created_at', 'updated_at', 'last_edited_at', 'private']),
		id,
		comment_id: id,
		calendar_id: calendarId,
		post_id: postId,
		post_url: LOOMLY_ORIGIN + postPath(calendarId, postId),
		event_id: event.id ?? null,
		user: user == null ? null : project(record(user, 'Loomly comment author'), ['id', 'name', 'first_name', 'last_name']),
		attachments: attachments.map((entry) => project(entry, ['attachment_id', 'type', 'attachable_type', 'file_name'])),
	};
}

export class LoomlyClient {
	private session: string;
	constructor(
		private readonly httpRequest: HttpRequest,
		session: unknown,
		private readonly deadline = Infinity,
	) {
		if (typeof session !== 'string' || !SESSION_VALUE.test(session) || session.startsWith(SESSION_NAME + '=')) {
			throw new Error('Enter the value of the _loomly_session cookie in the Loomly Web Session credential.');
		}
		this.session = session;
	}

	private updateSession(response: Response): void {
		const value = response.headers['set-cookie'];
		const cookies = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
		for (const cookie of cookies) {
			const first = cookie.split(';', 1)[0];
			if (!first.startsWith(SESSION_NAME + '=')) continue;
			const next = first.slice(SESSION_NAME.length + 1);
			if (next === '' || /;\s*Max-Age=0(?:;|$)/i.test(cookie)) {
				this.session = '';
			} else if (SESSION_VALUE.test(next)) {
				this.session = next;
			}
		}
	}

	private async read(path: string, type: 'text/html' | 'application/json', navigation = false): Promise<unknown> {
		if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
			throw new Error('Invalid Loomly path.');
		}
		let current = path;
		for (let hop = 0; hop <= 3; hop++) {
			const response = await this.request('GET', current, type);
			if (response.statusCode >= 300 && response.statusCode < 400 && navigation && hop < 3) {
				const location = readHeader(response, 'location');
				const url = location ? new URL(location, LOOMLY_ORIGIN + current) : undefined;
				if (url?.origin === LOOMLY_ORIGIN && !url.search && !url.hash
					&& (/^\/calendars\/[1-9]\d*$/.test(url.pathname) || url.pathname === '/')) {
					current = url.pathname;
					continue;
				}
			}
			if (response.statusCode < 200 || response.statusCode >= 300) {
				const status = response.statusCode;
				const message = [401, 403].includes(status) || (status >= 300 && status < 400)
					? 'Check the Loomly web session and calendar permissions.'
					: status === 429 ? 'Loomly is rate limiting this connection. Wait before retrying.'
						: 'Loomly could not complete the read.';
				throw new LoomlyHttpError(status, `HTTP ${status}. ${message}`);
			}
			return this.decode(response, type);
		}
		throw new Error('Loomly redirected too many times.');
	}

	private async request(
		method: 'GET' | 'POST' | 'PUT',
		path: string,
		accept: string,
		headers: Record<string, string> = {},
		body?: IDataObject,
	): Promise<Response> {
		if (!this.session) throw new LoomlyHttpError(401, 'The Loomly web session expired.');
		const timeout = Math.min(20_000, this.deadline - Date.now());
		if (timeout <= 0) throw new Error('The Loomly poll ran out of time. Narrow the calendar or month filters.');
		const options: IHttpRequestOptions = {
			url: LOOMLY_ORIGIN + path,
			method,
			headers: { Accept: accept, Cookie: `${SESSION_NAME}=${this.session}`, ...headers },
			body,
			encoding: 'text',
			timeout,
			maxResponseBodyBytes: MAX_RESPONSE,
			disableFollowRedirect: true,
			returnFullResponse: true,
			ignoreHttpStatusErrors: true,
			skipSslCertificateValidation: false,
		};
		let response: Response;
		try {
			response = await this.httpRequest(options) as Response;
		} catch {
			if (method !== 'GET') throw new LoomlyWriteUncertainError();
			throw new Error('The request to Loomly failed. Verify the network connection.');
		}
		if (!response || !Number.isInteger(response.statusCode) || !response.headers) {
			if (method !== 'GET') throw new LoomlyWriteUncertainError();
			throw new Error('Loomly returned an invalid HTTP response.');
		}
		this.updateSession(response);
		return response;
	}

	private decode(response: Response, type: string): unknown {
		const contentType = readHeader(response, 'content-type').split(';', 1)[0].trim().toLowerCase();
		if (contentType !== type || typeof response.body !== 'string'
			|| Buffer.byteLength(response.body) > MAX_RESPONSE) {
			throw new Error('Loomly returned an unexpected content type or response size.');
		}
		if (type === 'text/html') return response.body;
		try {
			return JSON.parse(response.body);
		} catch {
			throw new Error('The Loomly JSON response could not be decoded.');
		}
	}

	async write(method: 'POST' | 'PUT', path: string, referer: string, csrf: string | undefined, body: IDataObject): Promise<unknown> {
		const base = '/calendars/[1-9]\\d*/posts';
		const update = new RegExp(`^(${base}/[1-9]\\d*)\\.json$`).exec(path);
		const create = new RegExp(`^(${base})\\.json$`).exec(path);
		const workflow = new RegExp(`^(${base}/[1-9]\\d*)/(?:comments|update_state)\\.json$`).exec(path);
		const expectedReferer = method === 'PUT' ? update && `${update[1]}/edit`
			: create ? `${create[1]}/new` : workflow?.[1];
		if (!expectedReferer || (referer !== expectedReferer && referer !== LOOMLY_ORIGIN + expectedReferer)
			|| !csrf || !/^[\x21-\x7e]{1,2048}$/.test(csrf)) {
			throw new Error('The Loomly write path, origin or CSRF token could not be verified.');
		}
		if (Buffer.byteLength(JSON.stringify(body)) > 1024 * 1024) throw new Error('Loomly write exceeds the 1 MiB request limit.');
		const response = await this.request(method, path, 'application/json', {
			'Content-Type': 'application/json',
			'X-CSRF-Token': csrf,
			'X-Requested-With': 'XMLHttpRequest',
			Origin: LOOMLY_ORIGIN,
			Referer: LOOMLY_ORIGIN + expectedReferer,
		}, body);
		if ([400, 401, 403, 404, 409, 422, 429].includes(response.statusCode)) {
			throw new LoomlyHttpError(response.statusCode, `Loomly rejected the write (HTTP ${response.statusCode}). Check the session, permissions and input in Loomly.`);
		}
		if (response.statusCode < 200 || response.statusCode >= 300) throw new LoomlyWriteUncertainError();
		try {
			return this.decode(response, 'application/json');
		} catch {
			throw new LoomlyWriteUncertainError();
		}
	}

	async listCalendars(): Promise<IDataObject[]> {
		const $ = load(await this.read('/', 'text/html', true) as string);
		const calendars = new Map<number, IDataObject>();
		$('a.loomly-ai-calendar-panel-item').each((_index, element) => {
			const anchor = $(element);
			const match = /^\/calendars\/([1-9]\d*)(?:\/list)?$/.exec(anchor.attr('href') ?? '');
			const name = anchor.find('.loomly-ai-calendar-panel-name').text().replace(/\s+/gu, ' ').trim();
			if (!match || !name) return;
			const id = positiveId(match[1], 'Calendar ID');
			calendars.set(id, { id, name, url: `${LOOMLY_ORIGIN}/calendars/${id}` });
		});
		if (!calendars.size) throw new Error('No Loomly calendar navigation entries were found. Check the session and calendar access.');
		return [...calendars.values()];
	}

	async listLabels(calendarId: number): Promise<IDataObject[]> {
		const id = positiveId(calendarId, 'Calendar ID');
		const rows = records(await this.read(`/calendars/${id}/labels`, 'application/json'), 'Loomly labels');
		numericIds(rows.map((label) => label.id), 'Label IDs');
		return rows.map((label) => {
			if (typeof label.name !== 'string' || typeof label.color !== 'string'
				|| (label.calendar_id != null && label.calendar_id !== id)) {
				throw new Error('A Loomly label has unexpected data or belongs to a different calendar.');
			}
			return { ...project(label, ['id', 'name', 'color']), calendar_id: id };
		});
	}

	async listPostsPage(calendarId: number, options: { month?: number; year?: number; page: number }): Promise<{
		posts: IDataObject[]; serverEntries: number; fingerprint: string;
	}> {
		const id = positiveId(calendarId, 'Calendar ID');
		const query = new URLSearchParams({ sf: 'comments_count', sd: 'desc', page: String(positiveId(options.page, 'Page')) });
		if (options.month !== undefined || options.year !== undefined) {
			const month = positiveId(options.month, 'Month');
			const year = positiveId(options.year, 'Year');
			if (month > 12 || year > 9999) throw new Error('Enter a month from 1 to 12 and a year from 1 to 9999.');
			query.set('month', String(month));
			query.set('year', String(year));
		}
		const rows = records(await this.read(`/calendars/${id}/list.json?${query}`, 'application/json'), 'Loomly calendar entries');
		const keys: string[] = [];
		const posts: IDataObject[] = [];
		for (const entry of rows) {
			const postId = positiveId(entry.id, 'Calendar entry ID');
			if (typeof entry.type !== 'string' || (entry.calendar_id != null && entry.calendar_id !== id)) {
				throw new Error('A Loomly calendar entry has an unexpected type or calendar ID.');
			}
			keys.push(`${entry.type}:${postId}`);
			if (entry.type !== 'post') continue;
			if (entry.custom_channel_name != null && typeof entry.custom_channel_name !== 'string') {
				throw new Error('The Loomly custom channel name has an unexpected format.');
			}
			posts.push({
				...project(entry, ['subject', 'name', 'date', 'effective_date', 'created_at', 'updated_at', 'state', 'comments_count', 'custom_channel_name']),
				id: postId,
				calendar_id: id,
				label_ids: entry.label_ids == null ? null : numericIds(entry.label_ids, 'Post label IDs'),
				services: Array.isArray(entry.services)
					? entry.services.filter((value): value is string => typeof value === 'string')
					: LOOMLY_SERVICES.filter((service) => Boolean(entry[service])),
				url: LOOMLY_ORIGIN + postPath(id, postId),
			});
		}
		return { posts, serverEntries: rows.length, fingerprint: JSON.stringify(keys.sort()) };
	}

	async getWorkflow(calendarId: number, postId: number): Promise<{ post: IDataObject; context: IDataObject; csrf?: string }> {
		const path = postPath(calendarId, postId);
		const page = parsePage(await this.read(path, 'text/html', true) as string, 'WorkflowManagementPanel');
		const post = record(page.data.workflowable, 'Loomly post');
		if (post.id !== postId || post.calendar_id !== calendarId || typeof post.state !== 'string') {
			throw new Error('Loomly post identity or current state could not be verified.');
		}
		return { post, context: record(page.data.context, 'Loomly post context'), csrf: page.csrf };
	}

	async getBuilder(calendarId: number, postId?: number): Promise<{ bootstrap: IDataObject; csrf: string }> {
		const path = postId === undefined ? `/calendars/${positiveId(calendarId, 'Calendar ID')}/posts/new`
			: postPath(calendarId, postId) + '/edit';
		const page = parsePage(await this.read(path, 'text/html', true) as string, 'PostBuilderV2');
		if (!page.csrf) throw new Error('Loomly did not supply a valid CSRF token for the Builder.');
		return { bootstrap: page.data, csrf: page.csrf };
	}

	async getHistory(calendarId: number, postId: number): Promise<IDataObject[]> {
		const rows = records(await this.read(postPath(calendarId, postId) + '/events.json', 'application/json'), 'Loomly history');
		for (const row of rows) {
			if (typeof row.action !== 'string' || !row.action
				|| (row.calendar_id != null && row.calendar_id !== calendarId)
				|| (row.post_id != null && row.post_id !== postId)) {
				throw new Error('A Loomly history event has an unexpected action or post identity.');
			}
			if (row.action === 'comment') {
				const target = record(row.target, 'Loomly history comment');
				if ((target.calendar_id != null && target.calendar_id !== calendarId)
					|| (target.post_id != null && target.post_id !== postId)) {
					throw new Error('A Loomly history comment belongs to a different post.');
				}
			}
		}
		return rows;
	}

	private async downloadPostImage(association: PostImageAssociation): Promise<DownloadedPostImage> {
		const sources = getImageSources(association);
		const { attachment_id: attachmentId } = association.ref;
		if (!sources.length) throw new Error(`Loomly did not supply a supported storage URL for post image ${attachmentId}.`);
		for (const { url, variant } of sources) {
			let response: Response;
			try {
				response = await this.httpRequest({
					method: 'GET', url, encoding: 'arraybuffer', timeout: 30000, maxResponseBodyBytes: MAX_IMAGE,
					disableFollowRedirect: true, returnFullResponse: true, ignoreHttpStatusErrors: true,
					skipSslCertificateValidation: false,
				}) as Response;
			} catch {
				continue;
			}
			const data = Buffer.isBuffer(response?.body) ? response.body
				: response?.body instanceof ArrayBuffer ? Buffer.from(response.body) : undefined;
			if (response?.statusCode !== 200 || !data || data.length > MAX_IMAGE) continue;
			const format = imageFormat(data);
			const declared = response.headers ? readHeader(response, 'content-type').split(';', 1)[0].trim().toLowerCase() : '';
			const contentType = declared === 'image/jpg' ? 'image/jpeg' : declared;
			if (!format || (contentType && contentType !== format.mimeType
				&& contentType !== 'application/octet-stream' && contentType !== 'binary/octet-stream')) continue;
			return {
				ref: association.ref, data, mimeType: format.mimeType, variant,
				fileName: imageFilename(association.ref.file_name, attachmentId, format.extension),
			};
		}
		throw new Error(`Loomly storage did not return a supported image of up to 20 MiB for post attachment ${attachmentId}.`);
	}

	async *downloadPostImages(
		calendarId: number, postId: number, source: 'effective' | 'general', attachmentId?: number,
	): AsyncGenerator<DownloadedPostImage> {
		const { post } = await this.getWorkflow(calendarId, postId);
		const media = getPostImageAssociations(post);
		const available = source === 'general' ? media.generalImages : media.effectiveImages;
		if (!available) throw new Error('The selected post image source is unavailable in Loomly.');
		const selected = attachmentId === undefined ? available : available.filter((image) => image.ref.attachment_id === attachmentId);
		if (attachmentId !== undefined && selected.length !== 1) {
			throw new Error('The attachment ID does not identify a unique image in the selected source.');
		}
		for (const association of selected) yield await this.downloadPostImage(association);
	}

	async downloadDocument(calendarId: number, postId: number, attachmentId: number, includePrivate: boolean): Promise<{
		data: Buffer; fileName: string; commentId: number;
	}> {
		const events = await this.getHistory(calendarId, postId);
		const matches: Array<{ url: unknown; fileName: unknown; commentId: number }> = [];
		for (const event of events) {
			const comment = normalizeComment(event, calendarId, postId, includePrivate);
			if (!comment) continue;
			const target = record(event.target);
			for (const attachment of records(target.attachments ?? [], 'Loomly attachments')) {
				if (attachment.attachment_id !== attachmentId) continue;
				if ((attachment.type ?? attachment.attachable_type) !== 'Document') {
					throw new Error('Only PDF document attachments can be downloaded by this operation.');
				}
				matches.push({ url: attachment.url, fileName: attachment.file_name, commentId: positiveId(comment.id) });
			}
		}
		if (matches.length !== 1) throw new Error('The attachment ID does not identify a unique visible comment document.');
		const match = matches[0];
		let url: URL;
		try {
			url = new URL(typeof match.url === 'string' ? match.url : '');
		} catch {
			throw new Error('The Loomly document URL is missing or invalid.');
		}
		if (url.origin !== `https://${DOCUMENT_HOST}` || url.username || url.password || url.hash) {
			throw new Error('The document URL does not use the Loomly document storage host.');
		}
		let response: Response;
		try {
			response = await this.httpRequest({
				method: 'GET', url: url.href, encoding: 'arraybuffer', timeout: 30000, maxResponseBodyBytes: MAX_DOCUMENT,
				disableFollowRedirect: true, returnFullResponse: true, ignoreHttpStatusErrors: true,
			}) as Response;
		} catch {
			throw new Error('The Loomly document could not be downloaded.');
		}
		const data = Buffer.isBuffer(response?.body) ? response.body
			: response?.body instanceof ArrayBuffer ? Buffer.from(response.body) : undefined;
		if (response?.statusCode !== 200 || !data || data.length > MAX_DOCUMENT || !data.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
			throw new Error('Loomly document storage did not return a valid PDF of up to 50 MiB.');
		}
		const name = typeof match.fileName === 'string' ? match.fileName.replace(/[^\p{L}\p{N}_.-]/gu, '_').replace(/^\.+/, '').slice(0, 140) : '';
		const fileName = !name ? `loomly-${attachmentId}.pdf` : /\.pdf$/i.test(name) ? name : name + '.pdf';
		return { data, fileName, commentId: match.commentId };
	}
}

export async function loomlyClient(context: CredentialContext, itemIndex?: number, deadline?: number): Promise<LoomlyClient> {
	const credential = await context.getCredentials('loomlySessionApi', itemIndex);
	return new LoomlyClient(context.helpers.httpRequest.bind(context.helpers), credential.sessionCookie, deadline);
}
