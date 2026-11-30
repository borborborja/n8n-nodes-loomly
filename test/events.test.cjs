const assert = require('node:assert/strict');
const test = require('node:test');
const {
	customChannelPublishRequired, eventTypes, pollLoomly, projectHistoryEvent, sampleLoomly,
} = require('../dist/nodes/Loomly/events');
const { getPostImageAssociations, projectPostImages } = require('../dist/nodes/Loomly/postImages');

const baseline = Date.parse('2026-11-30T12:00:00Z');
const stamp = (offset) => new Date(baseline + offset * 1000).toISOString();
const comment = (id, offset, visibility) => ({
	action: 'comment',
	target: { id, created_at: stamp(offset), private: visibility, body: 'A note' },
});
const transition = (id, offset, destination) => ({
	id,
	action: 'change_state',
	created_at: stamp(offset),
	payload: ['draft', destination],
});

const opts = {
	eventTypes,
	calendarIds: [17],
	toStates: [],
	postStates: [],
	services: [],
	labelRefs: [],
	customChannelNames: [],
	customChannelMatch: 'exact',
	includePrivate: false,
	monthsBack: 0,
	monthsAhead: 0,
	maxPages: 3,
	maxPosts: 20,
	timezone: 'Europe/Madrid',
};

function fixture() {
	const state = {
		history: [],
		posts: [{ id: 21, state: 'published', label_ids: [29], services: ['instagram'] }],
		pages: [],
		histories: [],
		fail: false,
		repeat: false,
	};
	const client = {
		listCalendars: async () => [{ id: 17 }],
		listPostsPage: async (id, page) => {
			state.pages.push({ id, ...page });
			if (page.page === 1 || state.repeat) {
				return { posts: state.posts, serverEntries: state.posts.length, fingerprint: 'posts-page' };
			}
			return { posts: [], serverEntries: 0, fingerprint: 'last-page' };
		},
		getHistory: async (calendarId, postId) => {
			state.histories.push([calendarId, postId]);
			if (state.fail) throw new Error('test history failure');
			return state.history;
		},
	};
	return { state, client };
}

test('poll establishes a baseline, sorts new events and deduplicates replayed history', async () => {
	const { client, state } = fixture();
	const data = {};
	state.history = [comment(101, -5, false)];
	assert.deepEqual(await pollLoomly(client, opts, data, baseline), []);

	state.history = [
		transition(52, 4, 'pending'),
		comment(102, 3, false),
		comment(102, 3, false),
		comment(103, 2, true),
		comment(104, 2, undefined),
		...state.history,
	];
	const result = await pollLoomly(client, opts, data, baseline + 6000);
	assert.deepEqual(result.map((event) => event.type), [
		'loomly.comment.created',
		'loomly.post.state_changed',
	]);
	assert.equal(result[0].data.comment_id, 102);
	assert.equal(result[0].data.private, false);
	assert.equal(result[1].data.to_state, 'pending_approval');
	assert.equal(result[0].data.post_url, 'https://app.loomly.com/calendars/17/posts/21');
	assert.match(result[0].id, /^loomly:[a-f0-9]{64}$/u);
	assert.deepEqual(await pollLoomly(client, opts, data, baseline + 8000), []);
	assert.equal(JSON.stringify(data).includes('A note'), false);
});

test('poll failures do not mutate a previous successful checkpoint', async () => {
	const { client, state } = fixture();
	const data = {};
	await pollLoomly(client, opts, data, baseline);
	const original = structuredClone(data);
	state.history = [comment(100, 2, false)];
	state.fail = true;
	await assert.rejects(pollLoomly(client, opts, data, baseline + 3000), /test history failure/);
	assert.deepEqual(data, original);
	state.fail = false;
	state.repeat = true;
	await assert.rejects(pollLoomly(client, opts, data, baseline + 4000), /repeated a calendar page/);
	assert.deepEqual(data, original);
	state.repeat = false;
	assert.equal((await pollLoomly(client, opts, data, baseline + 5000)).length, 1);
});

test('native history maintains a separate channel publish record and global state outcome', () => {
	const [publish] = projectHistoryEvent({ id: 51, created_at: stamp(3), action: 'publish', payload: { service: 'instagram' } }, 17, 21, false);
	assert.equal(publish.type, 'loomly.post.publish_result');
	assert.equal(publish.data.service, 'instagram');
	assert.equal(publish.data.to_state, undefined);
	const stateEvents = projectHistoryEvent(transition(52, 4, 'published'), 17, 21, false);
	assert.deepEqual(stateEvents.map(({ type }) => type), ['loomly.post.state_changed', 'loomly.post.published']);
	assert.notEqual(stateEvents[0].id, stateEvents[1].id);
	assert.deepEqual(projectHistoryEvent(transition(53, 5, 'failed'), 17, 21, false).map(({ type }) => type), [
		'loomly.post.state_changed',
		'loomly.post.publish_failed',
	]);
	assert.equal(projectHistoryEvent({ action: 'legacy', created_at: stamp(3), target: { private: true, body: 'Secret' } }, 17, 21, false).length, 0);
});

test('a later comment edit preserves its own timestamp, identity and visibility', async () => {
	const { client, state } = fixture();
	const data = {};
	const original = comment(104, -5, false);
	state.history = [original];
	await pollLoomly(client, opts, data, baseline);

	state.history = [{ ...original, target: { ...original.target, last_edited_at: stamp(2), body: 'Edited' } }];
	const [edit] = await pollLoomly(client, opts, data, baseline + 3000);
	assert.equal(edit.type, 'loomly.comment.edited');
	assert.equal(edit.timestamp, stamp(2));
	assert.equal(edit.data.comment_created_at, stamp(-5));
	assert.equal(edit.data.body, 'Edited');
	assert.deepEqual(await pollLoomly(client, opts, data, baseline + 4000), []);

	const [editedRow] = state.history;
	assert.deepEqual(projectHistoryEvent({ ...editedRow, target: { ...editedRow.target, private: true } }, 17, 21, false), []);
});

test('composed filters and a manual sample apply the same privacy policy', async () => {
	const { client, state } = fixture();
	state.posts = [
		{ id: 21, state: 'published', label_ids: [29], services: ['custom_channel'], custom_channel_name: 'Boleti\u0301' },
		{ id: 22, state: 'published', label_ids: [29], services: ['instagram'], custom_channel_name: 'Boletí' },
		{ id: 23, state: 'published', label_ids: null, services: ['custom_channel'], custom_channel_name: 'Boletí' },
	];
	state.history = [comment(121, -5, true), comment(122, -6, undefined), transition(123, -3, 'scheduled')];
	const result = await sampleLoomly(client, {
		...opts,
		toStates: ['approved'],
		postStates: ['published'],
		services: ['custom_channel'],
		labelRefs: ['17:29'],
		customChannelNames: ['boletí'],
		includePrivate: true,
	}, baseline);
	assert.deepEqual(state.histories, [[17, 21]]);
	assert.equal(result.length, 1);
	assert.equal(result[0].data.comment_id, 121);
	assert.equal(result[0].data.private, true);
});

test('scans through a calendar page containing only non-post entries', async () => {
	const { client, state } = fixture();
	let calls = 0;
	const list = client.listPostsPage;
	client.listPostsPage = async (id, page) => {
		calls += 1;
		if (page.page === 1) return { posts: [], serverEntries: 3, fingerprint: 'post-ideas-only' };
		return await list(id, { ...page, page: page.page - 1 });
	};
	state.history = [comment(101, -6, false)];
	const result = await sampleLoomly(client, opts, baseline);
	assert.equal(result.length, 1);
	assert.equal(calls, 3);
});

function customChannelFixture() {
	const { client, state } = fixture();
	state.posts = [{ id: 21, state: 'scheduled', services: ['instagram', 'custom_channel'], effective_date: stamp(5) }];
	state.post = {
		id: 21, calendar_id: 17, state: 'scheduled', date: stamp(5), subject: 'Agenda',
		services: { instagram: true, custom_channel: true }, custom_channel_name: 'Boleti\u0301n  Semanal',
		state_context: { publishing_manually: false },
		publishing_manually: false,
		copy: 'Generic post',
		bare_copy: 'Generic post',
		attachments: [{
			id: 100, attachable_type: 'Photo', attachable_id: 200,
			attachable: { id: 200, file_name: 'General.png', large_url: 'https://imagecdn.loomly.com/general?signature=fixture' },
		}],
		media_overrides: { custom_channel: true },
		overrides: { custom_channel: { date: stamp(30), copy: 'First caption', attachments: [] } },
	};
	state.workflowReads = 0;
	client.getWorkflow = async () => {
		state.workflowReads += 1;
		return { post: state.post };
	};
	return { client, state };
}

const customOptions = { ...opts, eventTypes: [customChannelPublishRequired], customChannelNames: ['boletín semanal'] };

test('Custom Channel fires once at its own due time with fresh copy, media and normalized routing key', async () => {
	const { client, state } = customChannelFixture();
	const data = {};
	await pollLoomly(client, customOptions, data, baseline);
	assert.deepEqual(await pollLoomly(client, customOptions, data, baseline + 6000), []);
	state.post.overrides.custom_channel.copy = '<p>Agenda <a href="https://example.com/programa">completa</a></p><p>Nos vemos</p>';
	state.post.overrides.custom_channel.bare_copy = 'Agenda completa\nNos vemos';
	const [event] = await pollLoomly(client, customOptions, data, baseline + 30000);
	assert.equal(event.type, customChannelPublishRequired);
	assert.equal(event.timestamp, stamp(30));
	assert.equal(event.data.scheduled_at, stamp(30));
	assert.equal(event.data.service, 'custom_channel');
	assert.equal(event.data.custom_channel_name, 'Boleti\u0301n  Semanal');
	assert.equal(event.data.custom_channel_key, 'boletín semanal');
	assert.equal(event.data.subject, 'Agenda');
	assert.equal(event.data.copy_mode, 'custom');
	assert.equal(event.data.copy, 'Agenda completa (https://example.com/programa)\nNos vemos');
	assert.equal(event.data.bare_copy, 'Agenda completa\nNos vemos');
	assert.equal(event.data.media_status, 'known');
	assert.equal(event.data.has_media, false);
	assert.equal(event.data.media_count, 0);
	assert.equal(event.data.media_mode, 'custom');
	assert.deepEqual(event.data.images, []);
	assert.deepEqual(event.data.general_images, [{ attachment_id: 100, media_id: 200, file_name: 'General.png' }]);
	assert.doesNotMatch(JSON.stringify(event), /signature|imagecdn/);

	state.post.custom_channel_name = '  BOLETÍN SEMANAL ';
	state.post.overrides.custom_channel.copy = 'Copy changed after delivery';
	state.post.overrides.custom_channel.date = '2026-11-30T13:00:30+01:00';
	const historyReads = state.histories.length;
	assert.deepEqual(await pollLoomly(client, customOptions, data, baseline + 31000), []);
	assert.equal(state.histories.length, historyReads);

	state.post.overrides.custom_channel.date = stamp(60);
	assert.deepEqual(await pollLoomly(client, customOptions, data, baseline + 59000), []);
	const [rescheduled] = await pollLoomly(client, customOptions, data, baseline + 60000);
	assert.notEqual(rescheduled.id, event.id);
	assert.equal(rescheduled.data.copy, 'Copy changed after delivery');
	assert.equal(rescheduled.data.scheduled_at, stamp(60));
});

test('Custom Channel excludes a prior channel success, stale state, and manually marked posts', async () => {
	const { client, state } = customChannelFixture();
	const data = {};
	await pollLoomly(client, customOptions, data, baseline);
	state.history = [{ action: 'publish', created_at: stamp(29), target: { provider: 'custom_channel', successful: true } }];
	assert.deepEqual(await pollLoomly(client, customOptions, data, baseline + 30000), []);
	state.history = [{ action: 'publish', created_at: stamp(29), target: { provider: 'instagram', successful: true } }];
	state.post.state = 'canceled';
	assert.deepEqual(await pollLoomly(client, customOptions, data, baseline + 31000), []);
	state.post.state = 'scheduled';
	state.post.publishing_manually = true;
	assert.deepEqual(await pollLoomly(client, customOptions, data, baseline + 32000), []);
	state.post.publishing_manually = false;
	state.post.state_context.publishing_manually = true;
	assert.deepEqual(await pollLoomly(client, customOptions, data, baseline + 33000), []);
	state.post.state_context.publishing_manually = false;
	assert.equal((await pollLoomly(client, customOptions, data, baseline + 34000)).length, 1);
});

test('Custom Channel retains unknown media and excludes overdue posts from baseline and manual samples', async () => {
	const { client, state } = customChannelFixture();
	const data = {};
	state.posts[0].effective_date = stamp(-10);
	state.post.overrides.custom_channel.date = stamp(-10);
	assert.deepEqual(await pollLoomly(client, customOptions, data, baseline), []);
	assert.deepEqual(await pollLoomly(client, customOptions, data, baseline + 5000), []);
	const beforeSample = state.workflowReads;
	assert.deepEqual(await sampleLoomly(client, customOptions, baseline + 60000), []);
	assert.equal(state.workflowReads, beforeSample);

	delete state.post.overrides.custom_channel;
	delete state.post.attachments;
	state.post.media_overrides = {};
	state.post.date = stamp(50);
	const [event] = await pollLoomly(client, customOptions, data, baseline + 50000);
	assert.equal(event.data.copy, 'Generic post');
	assert.equal(event.data.copy_mode, 'inherit');
	assert.equal(event.data.media_status, 'unavailable');
	assert.equal(event.data.media_mode, 'inherit');
	assert.equal(event.data.images, null);
	assert.equal(event.data.general_images, null);
	assert.equal(Object.hasOwn(event.data, 'has_media'), false);
	assert.equal(Object.hasOwn(event.data, 'media_count'), false);
});

test('effective image references follow the channel override and exclude video thumbnails', () => {
	const { state } = customChannelFixture();
	const photo = {
		id: 300, attachable_type: 'Photo', attachable_id: 400,
		attachable: { id: 400, photo_file_name: 'Canal específico.png', large_url: 'https://imagecdn.loomly.com/custom?signature=fixture' },
	};
	const video = {
		id: 500, attachable_type: 'Video', attachable_id: 600,
		cover_photo: { id: 800, file_name: 'Video cover.png' },
	};
	state.post.overrides.custom_channel.attachments = [photo, video];
	const custom = projectPostImages(state.post);
	assert.equal(custom.media_mode, 'custom');
	assert.equal(custom.media_count, 2);
	assert.deepEqual(custom.images, [{ attachment_id: 300, media_id: 400, file_name: 'Canal específico.png' }]);
	assert.deepEqual(custom.general_images, [{ attachment_id: 100, media_id: 200, file_name: 'General.png' }]);
	assert.doesNotMatch(JSON.stringify(custom), /signature|imagecdn|Video cover/);

	const resolved = getPostImageAssociations(state.post);
	assert.equal(resolved.effectiveImages[0].raw, photo);
	assert.equal(resolved.effectiveImages[0].asset, photo.attachable);
	assert.equal(resolved.generalImages[0].ref.attachment_id, 100);

	state.post.media_overrides = {};
	const inherited = projectPostImages(state.post);
	assert.equal(inherited.media_mode, 'inherit');
	assert.deepEqual(inherited.images, inherited.general_images);
	assert.equal(inherited.media_count, 1);
});

test('an unavailable effective override never silently falls back to general images', () => {
	const { state } = customChannelFixture();
	delete state.post.overrides.custom_channel.attachments;
	const unknown = projectPostImages(state.post);
	assert.equal(unknown.media_mode, 'custom');
	assert.equal(unknown.media_status, 'unavailable');
	assert.equal(unknown.images, null);
	assert.deepEqual(unknown.general_images, [{ attachment_id: 100, media_id: 200, file_name: 'General.png' }]);

	state.post.overrides.custom_channel.attachments = [{ attachable_type: 'Photo', attachable_id: 400 }];
	const missingAssociation = projectPostImages(state.post);
	assert.equal(missingAssociation.images, null);
	assert.equal(missingAssociation.has_media, true);
	assert.equal(missingAssociation.media_count, 1);
});

test('a post without Custom Channel retains its general images only', () => {
	const { state } = customChannelFixture();
	state.post.services = { linkedin: true, custom_channel: false };
	const result = projectPostImages(state.post);
	assert.equal(result.media_mode, 'unavailable');
	assert.equal(result.images, null);
	assert.deepEqual(result.general_images, [{ attachment_id: 100, media_id: 200, file_name: 'General.png' }]);
});

test('turning on image URLs preserves the due cursor and includes only approved temporary links', async () => {
	const { client, state } = customChannelFixture();
	const data = {};
	const largeUrl = 'https://imagecdn.loomly.com/photos/photos/001/002/003/3020abcd/original/post.png?fit=max&height=2400&sig=abcdef1234567890&width=2400';
	state.post.media_overrides = {};
	state.post.attachments[0].attachable.large_url = largeUrl;
	state.post.attachments.push({
		id: 320, attachable_type: 'Photo', attachable_id: 420,
		attachable: { id: 420, large_url: 'https://storage.example/file.jpg' },
	});

	await pollLoomly(client, customOptions, data, baseline);
	const withUrls = { ...customOptions, includeImageUrls: true };
	const [event] = await pollLoomly(client, withUrls, data, baseline + 30000);
	assert.equal(event.data.images[0].url, largeUrl);
	assert.deepEqual(event.data.images[1], { attachment_id: 320, media_id: 420 });
	assert.deepEqual(event.data.general_images, event.data.images);
	assert.ok(getPostImageAssociations(state.post).effectiveImages.every(({ ref }) => !Object.hasOwn(ref, 'url')));
	assert.deepEqual(await pollLoomly(client, customOptions, data, baseline + 31000), []);
});
