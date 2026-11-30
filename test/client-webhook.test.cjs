const assert = require('node:assert/strict');
const { test } = require('node:test');
const { NodeHelpers } = require('n8n-workflow');
const { LoomlyClient, LoomlyHttpError, LoomlyWriteUncertainError } = require('../dist/nodes/Loomly/client');
const { Loomly } = require('../dist/nodes/Loomly/Loomly.node');
const { LoomlyWebhook } = require('../dist/nodes/Loomly/LoomlyWebhook.node');
const { projectHistoryEvent } = require('../dist/nodes/Loomly/events');
const { readEvent, sendEvent } = require('../dist/nodes/Loomly/webhooks');

const session = 'fixture-session%2Fvalue';
const secret = 'fixture-secret-for-local-loomly-tests';
const origin = 'https://app.loomly.com';
const postPath = '/calendars/12/posts/34';
const now = '2026-11-30T12:00:00.000Z';
const asHtml = (body, headers = {}) => ({ statusCode: 200, headers: { 'content-type': 'text/html; charset=utf-8', ...headers }, body });
const asJson = (value) => ({ statusCode: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });
const navigation = '<a class="loomly-ai-calendar-panel-item" href="/calendars/12/list"><span class="loomly-ai-calendar-panel-name">A &amp; B</span></a>';
const page = (component, data) => asHtml(`<meta content="fixture-csrf" name="csrf-token"><script data-component-name="${component}" type="application/json">${JSON.stringify(data)}</script>`);
const comment = (isPrivate) => ({
	action: 'comment', id: 8, created_at: now, target: { id: 90, private: isPrivate, body: 'Fixture', attachments: [] },
});

function transport(routes) {
	const requests = [];
	const request = async (options) => {
		requests.push(options);
		const response = routes[options.method + ' ' + options.url];
		assert.ok(response, 'The fixture implements the requested route');
		if (typeof response === 'function') return response(options);
		return response;
	};
	return { requests, request };
}

test('direct client reads authenticated calendar HTML and ordered month pagination, preserving post facts', async () => {
	const fixture = transport({
		['GET ' + origin + '/']: { statusCode: 302, headers: { location: '/calendars/12', 'set-cookie': ['_loomly_session=next-cookie; Secure; HttpOnly'] } },
		['GET ' + origin + '/calendars/12']: asHtml(navigation),
		['GET ' + origin + '/calendars/12/list.json?sf=comments_count&sd=desc&page=1&month=11&year=2026']: asJson([
			{ id: 2, type: 'idea', calendar_id: 12 },
			{ id: 34, type: 'post', calendar_id: 12, subject: 'Demo', state: 'draft', linkedin: true, label_ids: [5] },
		]),
	});
	const client = new LoomlyClient(fixture.request, session);
	assert.deepEqual(await client.listCalendars(), [{ id: 12, name: 'A & B', url: origin + '/calendars/12' }]);
	const result = await client.listPostsPage(12, { month: 11, year: 2026, page: 1 });
	assert.equal(result.serverEntries, 2);
	assert.deepEqual(result.posts[0].services, ['linkedin']);
	assert.deepEqual(result.posts[0].label_ids, [5]);
	assert.equal(fixture.requests[0].headers.Cookie, '_loomly_session=' + session);
	assert.equal(fixture.requests[1].headers.Cookie, '_loomly_session=next-cookie');
	assert.ok(fixture.requests.every((request) => request.disableFollowRedirect));
});

test('direct client rejects a cross-origin redirect without forwarding a session', async () => {
	const fixture = transport({
		['GET ' + origin + '/']: { statusCode: 302, headers: { location: 'https://outside.example/login' } },
	});
	await assert.rejects(new LoomlyClient(fixture.request, session).listCalendars(), LoomlyHttpError);
	assert.equal(fixture.requests.length, 1);
});

test('native write obtains CSRF from the Builder and sends once on ambiguous failures', async () => {
	const fixture = transport({
		['GET ' + origin + postPath + '/edit']: page('PostBuilderV2', { post: { id: 34 } }),
		['PUT ' + origin + postPath + '.json']: () => { throw new Error('Failure contains ' + session); },
	});
	const client = new LoomlyClient(fixture.request, session);
	const { csrf } = await client.getBuilder(12, 34);
	await assert.rejects(client.write('PUT', postPath + '.json', postPath + '/edit', csrf, { v2: true }), (error) => {
		assert.ok(error instanceof LoomlyWriteUncertainError);
		assert.ok(!error.message.includes(session));
		return true;
	});
	assert.equal(fixture.requests.length, 2);
	const [request] = fixture.requests.slice(1);
	assert.equal(request.headers['X-CSRF-Token'], 'fixture-csrf');
	assert.equal(request.headers.Referer, origin + postPath + '/edit');
	await assert.rejects(client.write('PUT', postPath + '.json', 'https://outside.example', csrf, {}), /could not be verified/);
	assert.equal(fixture.requests.length, 2);
});

test('document action downloads the exact visible attachment without sending the session to storage', async () => {
	const documentUrl = 'https://loomly-prod-document-uploads.s3.amazonaws.com/test.pdf?Signature=fixture';
	const visible = comment(false);
	visible.target.attachments = [{ attachment_id: 5, attachable_type: 'Document', url: documentUrl, file_name: '../résumé.pdf' }];
	const bytes = Buffer.from('%PDF-1.7\nSynthetic');
	const fixture = transport({
		['GET ' + origin + postPath + '/events.json']: asJson([visible]),
		['GET ' + documentUrl]: { statusCode: 200, headers: {}, body: bytes },
	});
	const value = await new LoomlyClient(fixture.request, session).downloadDocument(12, 34, 5, false);
	assert.deepEqual(value.data, bytes);
	assert.equal(value.fileName, '_résumé.pdf');
	assert.equal(fixture.requests[1].headers, undefined);
});

test('Loomly action keeps item associations and excludes private and unknown-visibility comments', async () => {
	const fixture = transport({
		['GET ' + origin + postPath + '/events.json']: asJson([comment(false), comment(true), comment(undefined)]),
	});
	const context = {
		getInputData: () => [{ json: {} }, { json: {} }],
		getNodeParameter: (key, index) => ({ resource: 'comment', operation: 'list', calendarId: '12', postId: index ? 'invalid' : '34' })[key],
		getCredentials: async () => ({ sessionCookie: session }),
		helpers: { httpRequest: fixture.request },
		continueOnFail: () => true,
	};
	const [items] = await new Loomly().execute.call(context);
	assert.equal(items.length, 2);
	assert.deepEqual(items.map((item) => item.pairedItem), [{ item: 0 }, { item: 1 }]);
	assert.equal(items[0].json.comments.length, 1);
	assert.equal(items[0].json.comments[0].private, false);
	assert.match(items[1].json.error, /Post ID/);
});

function webhook(event, requestSecret = secret, options = {}) {
	const response = {
		statusCode: undefined,
		status(status) { this.statusCode = status; return this; },
		json(body) { this.body = body; },
		end() {},
	};
	const context = {
		getCredentials: async () => ({ secret }),
		getHeaderData: () => ({ 'content-type': 'application/json', 'x-loomly-webhook-secret': requestSecret }),
		getBodyData: () => event,
		getNodeParameter: (key, fallback) => options[key] ?? fallback,
		getResponseObject: () => response,
	};
	return { response, execute: () => new LoomlyWebhook().webhook.call(context) };
}

test('an event from the web history retains its ID as it is relayed to the authenticated receiver', async () => {
	const [event] = projectHistoryEvent({ id: 9, action: 'change_state', payload: ['draft', 'pending'], created_at: now }, 12, 34, false);
	const credential = { secret, url: 'https://receiver.example/webhook/loomly-events' };
	const result = await sendEvent(async (options) => {
		assert.equal(options.headers['Idempotency-Key'], event.id);
		assert.equal(options.headers.Cookie, undefined);
		assert.equal(options.disableFollowRedirect, true);
		assert.equal(options.url, credential.url);
		const receiver = webhook(options.body, options.headers['x-loomly-webhook-secret'], { events: [event.type], calendarIds: '12' });
		const received = await receiver.execute();
		assert.deepEqual(received.workflowData, [[{ json: event }]]);
		return { statusCode: 202 };
	}, credential, readEvent(event));
	assert.deepEqual(result, { event_id: event.id, status_code: 202, acknowledged: true });
});

test('the receiver rejects incorrect secrets and filters private creation and edits', async () => {
	const [event] = projectHistoryEvent(comment(true), 12, 34, true);
	const rejected = webhook(event, 'wrong');
	assert.deepEqual(await rejected.execute(), { noWebhookResponse: true });
	assert.equal(rejected.response.statusCode, 401);
	for (const type of ['loomly.comment.created', 'loomly.comment.edited']) {
		const privateEvent = { ...event, type };
		const filtered = webhook(privateEvent);
		assert.deepEqual(await filtered.execute(), { noWebhookResponse: true });
		assert.equal(filtered.response.statusCode, 204);
		const accepted = webhook({ ...privateEvent, data: { ...privateEvent.data, unrelated: { private: true, body: 'Ignored' } } }, secret, { includePrivate: true });
		const received = (await accepted.execute()).workflowData[0][0].json;
		assert.equal(received.type, type);
		assert.equal(received.data.unrelated, undefined);
		const malformed = webhook({ ...privateEvent, data: { ...privateEvent.data, private: undefined } });
		assert.deepEqual(await malformed.execute(), { noWebhookResponse: true });
		assert.equal(malformed.response.statusCode, 400);
	}
	const invalidType = webhook({ ...event, type: 'loomly.unknown' });
	assert.deepEqual(await invalidType.execute(), { noWebhookResponse: true });
	assert.equal(invalidType.response.statusCode, 400);
});

test('the action shows precisely the Post ID and credentials needed by the selected operation', () => {
	const { description } = new Loomly();
	for (const [resource, operation, needsId] of [
		['post', 'list', false], ['post', 'get', true], ['post', 'create', false],
		['calendar', 'list', false], ['comment', 'list', true], ['history', 'list', true], ['event', 'sendWebhook', false],
	]) {
		const display = (property) => NodeHelpers.displayParameter({ resource, operation }, property, null, description);
		const idFields = description.properties.filter((property) => property.name === 'postId' && display(property));
		assert.equal(idFields.length, needsId ? 1 : 0);
		assert.deepEqual(description.credentials.filter(display).map(({ name }) => name), [
			resource === 'event' ? 'loomlyWebhookDestinationApi' : 'loomlySessionApi',
		]);
	}
});

test('Custom Channel due events keep the routing name, copy and media decision through a webhook', async () => {
	const type = 'loomly.custom_channel.publish_required';
	const event = {
		type, id: 'loomly:12:34:fixture', timestamp: now,
		data: {
			calendar_id: 12, post_id: 34, service: 'custom_channel',
			custom_channel_name: 'Telegram', custom_channel_key: 'telegram', scheduled_at: now,
			copy: 'Schedule fixture', copy_mode: 'custom', media_status: 'known', has_media: false, media_count: 0,
		},
	};
	const accepted = await webhook(event, secret, { events: [type] }).execute();
	assert.equal(accepted.workflowData[0][0].json.data.custom_channel_name, 'Telegram');
	assert.equal(accepted.workflowData[0][0].json.data.copy, 'Schedule fixture');
	assert.equal(accepted.workflowData[0][0].json.data.has_media, false);
	const wrongChannel = webhook({ ...event, data: { ...event.data, custom_channel_key: 'x' } });
	assert.deepEqual(await wrongChannel.execute(), { noWebhookResponse: true });
	assert.equal(wrongChannel.response.statusCode, 400);
	const unknownMedia = readEvent({ ...event, data: { ...event.data, media_count: 3 } });
	assert.equal(unknownMedia.data.media_status, 'unavailable');
	assert.equal(unknownMedia.data.has_media, undefined);
});

const samplePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==', 'base64');
const originalPhoto = 'https://s3.amazonaws.com/calendy/photos/photos/1/2/3/general/original/general.png?fixture';
const previewPhoto = 'https://imagecdn.loomly.com/photos/photos/1/2/3/channel/original/channel.png?fit=cover&sig=fixture';

function imagePost(overrides = {}) {
	return {
		id: 34, calendar_id: 12, state: 'scheduled', services: { custom_channel: true },
		attachments: [{
			id: 70, attachable_type: 'Photo', attachable_id: 80,
			attachable: { id: 80, file_name: 'general.png', url: originalPhoto },
		}, { id: 71, attachable_type: 'Video', attachable_id: 81 }],
		media_overrides: { custom_channel: true },
		overrides: { custom_channel: { attachments: [{
			id: 72, attachable_type: 'Photo', attachable_id: 82,
			attachable: { id: 82, photo_file_name: 'channel.png', instagram_url: previewPhoto },
		}] } },
		...overrides,
	};
}

test('downloads the selected scope as binary using fresh post associations and no cookie on image storage', async () => {
	const fixture = transport({
		['GET ' + origin + postPath]: page('WorkflowManagementPanel', { workflowable: imagePost(), context: {} }),
		['GET ' + originalPhoto]: { statusCode: 200, headers: { 'content-type': 'image/png' }, body: samplePng },
		['GET ' + previewPhoto]: { statusCode: 200, headers: { 'content-type': 'image/png' }, body: samplePng },
	});
	const context = {
		getInputData: () => [{ json: {} }, { json: {} }],
		getNodeParameter: (key, index) => ({
			resource: 'attachment', operation: 'downloadPostImages', calendarId: '12', postId: '34',
			mediaSource: index === 0 ? 'effective' : 'general', attachmentId: index === 0 ? '72' : '', binaryProperty: 'data',
		})[key],
		getCredentials: async () => ({ sessionCookie: session }),
		helpers: {
			httpRequest: fixture.request,
			prepareBinaryData: async (bytes, fileName, mimeType) => ({ data: bytes.toString('base64'), fileName, mimeType }),
		},
		continueOnFail: () => false,
	};
	const [items] = await new Loomly().execute.call(context);
	assert.deepEqual(items.map(({ json }) => json.attachment_id), [72, 70]);
	assert.deepEqual(items.map(({ json }) => json.media_id), [82, 80]);
	assert.deepEqual(items.map(({ binary }) => binary.data.fileName), ['channel.png', 'general.png']);
	assert.deepEqual(items.map(({ pairedItem }) => pairedItem.item), [0, 1]);
	assert.deepEqual(Buffer.from(items[0].binary.data.data, 'base64'), samplePng);
	const storage = fixture.requests.filter((request) => !request.url.startsWith(origin));
	assert.deepEqual(storage.map((request) => request.url), [previewPhoto, originalPhoto]);
	assert.ok(storage.every((request) => request.headers === undefined && request.disableFollowRedirect));
});

test('rejects attachments from the wrong scope and rejects binary responses mislabeled as pictures', async () => {
	const post = imagePost();
	post.attachments[0].attachable.large_url = 'https://s3.amazonaws.com/unrelated-bucket/photos/photos/picture.png';
	const fixture = transport({
		['GET ' + origin + postPath]: page('WorkflowManagementPanel', { workflowable: post, context: {} }),
		['GET ' + originalPhoto]: { statusCode: 200, headers: { 'content-type': 'image/png' }, body: Buffer.from('<html>') },
	});
	const client = new LoomlyClient(fixture.request, session);
	await assert.rejects(Array.fromAsync(client.downloadPostImages(12, 34, 'effective', 70)), /selected source/);
	await assert.rejects(Array.fromAsync(client.downloadPostImages(12, 34, 'general')), /did not return a supported image/);
	assert.deepEqual(fixture.requests.map(({ url }) => url), [origin + postPath, origin + postPath, originalPhoto]);
});

test('webhook keeps separate image scopes and strips external or credential-shaped URL fields', async () => {
	const event = {
		type: 'loomly.custom_channel.publish_required', id: 'loomly:12:34:fixture-images', timestamp: now,
		data: {
			calendar_id: 12, post_id: 34, service: 'custom_channel',
			custom_channel_name: 'Telegram', custom_channel_key: 'telegram', scheduled_at: now,
			media_mode: 'custom', media_status: 'known', has_media: true, media_count: 3,
			images: [
				{ attachment_id: 72, media_id: 82, url: previewPhoto },
				{ attachment_id: 73, media_id: 83, url: 'https://other.example/photos/photos/file.png', cookie: 'fixture' },
				{ attachment_id: 74, media_id: 84, url: previewPhoto + '&_loomly_session=invalid-fixture' },
			],
			general_images: [{ attachment_id: 70, media_id: 80, url: originalPhoto }],
		},
	};
	const result = await webhook(event).execute();
	const { data } = result.workflowData[0][0].json;
	assert.deepEqual(data.images, [
		{ attachment_id: 72, media_id: 82, url: previewPhoto },
		{ attachment_id: 73, media_id: 83 },
		{ attachment_id: 74, media_id: 84 },
	]);
	assert.deepEqual(data.general_images, [{ attachment_id: 70, media_id: 80, url: originalPhoto }]);
	assert.equal(data.media_mode, 'custom');
});
