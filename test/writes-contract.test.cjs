const assert = require('node:assert/strict');
const test = require('node:test');
const { LoomlyWriteUncertainError } = require('../dist/nodes/Loomly/client.js');
const { LoomlyWrites } = require('../dist/nodes/Loomly/writes.js');

const calendarId = 9;
const draftId = 12;
const userId = 3;
const future = '2099-12-02T09:00:00Z';

function fakeLoomly({ builderFields = {}, newPostFields = {} } = {}) {
	const calendar = { id: calendarId, publishing_type: 'native', identities: { facebook: { id: 2 }, linkedin: { id: 7 } } };
	const attachment = {
		id: 29, attachable_type: 'Video', attachable_id: 65, metadata: { alt: 'Synthetic' },
		cover_photo: { id: 8, signed_url: 'https://fixture.invalid/signed-a' },
		must_not_send: 'synthetic read-only field',
	};
	const state = {
		id: draftId, calendar_id: calendarId, type: 'post', state: 'draft', publishing_locked: false,
		date: future, services: { facebook: true, linkedin: true }, template: false, subject: 'Initial',
		copy: 'Common caption', shorten_urls: true, note_ids: [80], label_ids: [10], attachments: [attachment],
		overrides: { linkedin: { copy: 'LinkedIn caption', note_ids: [81] } },
		build_version: 7, publishing_strategy_overrides: null, post_type_overrides: { linkedin: 'video' },
		media_overrides: null, available_states: ['scheduled', 'pending_approval'],
		permissions: {
			edit: true, update: true, set_state_to_scheduled: true, set_state_to_pending_approval: true,
			schedule: true, create_comment: true, make_comment_private: true,
		},
		state_context: { guard_blocked_states: [], publishing_manually: false },
	};
	const calls = [];
	const events = [{
		action: 'comment',
		target: { id: 66, body: 'Private feedback', private: true, user: { id: 6 } },
	}];
	const client = {
		uncertain: false,
		async getBuilder(cid, id) {
			assert.equal(cid, calendarId);
			const post = id === undefined ? {
				id: null, calendar_id: cid, date: future, build_version: 7, template: false,
				clone_to_calendar_ids: [], clone_to_calendars_attributes: {}, ...newPostFields,
			} : state;
			const bootstrap = { calendar, user: { id: userId }, post, publishFailures: {}, cloneToCalendarIds: [], ...builderFields };
			return { bootstrap: structuredClone(bootstrap), csrf: 'fixture-csrf' };
		},
		async getWorkflow(cid, id) {
			assert.equal(cid, calendarId);
			assert.equal(id, draftId);
			return { post: structuredClone(state), context: { calendar, current_user: { id: userId } }, csrf: 'fixture-csrf' };
		},
		async getHistory(cid, id) {
			assert.equal(cid, calendarId);
			assert.equal(id, draftId);
			return structuredClone(events);
		},
		async listLabels(cid) {
			assert.equal(cid, calendarId);
			return [{ id: 10 }, { id: 11 }];
		},
		async write(method, path, referer, csrf, body) {
			calls.push({ method, path, referer, csrf, body: structuredClone(body) });
			if (body.post) {
				const post = structuredClone(body.post);
				const noteIds = post.assign_note_ids;
				delete post.assign_note_ids;
				for (const override of Object.values(post.overrides)) {
					if ('assign_note_ids' in override) {
						override.note_ids = override.assign_note_ids;
						delete override.assign_note_ids;
					}
				}
				Object.assign(state, post, { note_ids: noteIds });
				if (state.attachments[0]) state.attachments[0].cover_photo.signed_url = 'https://fixture.invalid/signed-b';
			} else if (body.comment) {
				events.push({
					action: 'comment',
					target: { id: 67, body: body.comment.body, private: body.comment.make_private, user: { id: userId } },
				});
			} else {
				state.state = body.state ?? 'scheduled';
			}
			if (client.uncertain) throw new LoomlyWriteUncertainError();
			return { id: body.comment ? 67 : draftId, calendar_id: calendarId };
		},
	};
	return { client, calls, state, actions: new LoomlyWrites(client) };
}

test('creates a single draft with empty Builder failure and clone collections and verifies the returned ID', async () => {
	const { actions, calls } = fakeLoomly();
	const result = await actions.createDraft(calendarId, {
		subject: 'Synthetic draft',
		services: ['linkedin'],
		copy: 'Generic copy',
		label_ids: [11],
		channels: { linkedin: { copy: 'Channel copy' } },
	});
	assert.equal(result.verified, true);
	assert.equal(result.post_id, draftId);
	assert.equal(result.post.channels.linkedin.copy, 'Channel copy');
	assert.equal(calls.length, 1);
	assert.equal(calls[0].method, 'POST');
	assert.equal(calls[0].path, '/calendars/9/posts.json');
	assert.equal(calls[0].referer, '/calendars/9/posts/new');
	assert.equal(calls[0].csrf, 'fixture-csrf');
	assert.equal(calls[0].body.isNew, true);
	assert.equal(calls[0].body.remain, true);
	assert.equal(calls[0].body.save_as_template, false);
	assert.ok(!('state' in calls[0].body.post));
});

test('rejects active Builder template, resubmission and clone flows before sending a write', async () => {
	const templateOrResubmission = /template or resubmission flow/i;
	const clone = /blank Builder for a single calendar/i;
	const cases = [
		[{ builderFields: { resubmitting: true } }, templateOrResubmission],
		[{ builderFields: { publishFailures: { linkedin: 'Publishing failed' } } }, templateOrResubmission],
		[{ newPostFields: { template: true } }, templateOrResubmission],
		[{ newPostFields: { from_template_id: 35 } }, clone],
		[{ builderFields: { cloneToCalendarIds: [35] } }, clone],
		[{ newPostFields: { clone_to_calendar_ids: [35] } }, clone],
		[{ newPostFields: { clone_to_calendars_attributes: { 0: { calendar_id: 35 } } } }, clone],
	];
	for (const [options, error] of cases) {
		const { actions, calls } = fakeLoomly(options);
		await assert.rejects(actions.createDraft(calendarId, { services: ['linkedin'] }), error);
		assert.equal(calls.length, 0);
	}
});

test('updates only fields requested and leaves associations and channel copy in the native save payload', async () => {
	const { actions, calls } = fakeLoomly();
	const changes = { subject: 'New title', label_ids: [11] };
	const preview = await actions.prepareDraftUpdate(calendarId, draftId, changes);
	assert.equal(calls.length, 0);
	assert.deepEqual(preview.diff.label_ids, { before: [10], after: [10, 11] });
	const result = await actions.updateDraft(calendarId, draftId, changes, preview.revision);
	assert.equal(result.verified, true);
	assert.equal(result.post.subject, 'New title');
	assert.equal(calls.length, 1);
	const [{ method, path, body }] = calls;
	assert.equal(method, 'PUT');
	assert.equal(path, '/calendars/9/posts/12.json');
	assert.equal(body.isNew, false);
	assert.deepEqual(body.post.assign_note_ids, [80]);
	assert.deepEqual(body.post.overrides.linkedin, { copy: 'LinkedIn caption', assign_note_ids: [81] });
	assert.deepEqual(body.post.label_ids, [10, 11]);
	assert.equal(body.post.attachments[0].id, 29);
	assert.equal(body.post.attachments[0].attachable_id, 65);
	assert.ok(!('must_not_send' in body.post.attachments[0]));
});

test('rejects stale draft revisions and unavailable labels before sending a write', async () => {
	const { actions, calls, state } = fakeLoomly();
	const next = { subject: 'New title' };
	const preview = await actions.prepareDraftUpdate(calendarId, draftId, next);
	state.subject = 'Changed from Loomly web';
	await assert.rejects(actions.updateDraft(calendarId, draftId, next, preview.revision), /changed after preparation/i);
	await assert.rejects(actions.updateDraft(calendarId, draftId, { label_ids: [99] }), /does not belong/i);
	assert.equal(calls.length, 0);
});

test('serializes competing writes to the same draft within one process', async () => {
	const { actions, calls } = fakeLoomly();
	await Promise.all([
		actions.updateDraft(calendarId, draftId, { subject: 'First update' }),
		actions.updateDraft(calendarId, draftId, { copy: 'Second update' }),
	]);
	assert.equal(calls.length, 2);
	assert.equal(calls[1].body.post.subject, 'First update');
	assert.equal(calls[1].body.post.copy, 'Second update');
});

test('applies only the native scheduling event after checking guards and effective dates', async () => {
	const { actions, calls, state } = fakeLoomly();
	state.state_context.guard_blocked_states = ['scheduled'];
	await assert.rejects(actions.changeState(calendarId, draftId, 'scheduled'), /guard prevents/i);
	state.state_context.guard_blocked_states = [];
	state.overrides.linkedin.date = '2000-01-01T10:00:00+01:00';
	await assert.rejects(actions.changeState(calendarId, draftId, 'scheduled'), /future publishing date/i);
	assert.equal(calls.length, 0);
	state.overrides.linkedin.date = future;
	const result = await actions.changeState(calendarId, draftId, 'scheduled');
	assert.equal(result.state, 'scheduled');
	assert.deepEqual(calls.map((call) => call.body), [{ event: 'schedule' }]);
});

test('a reply inherits private visibility and a matching ambiguous POST is never retried', async () => {
	const { actions, calls, client } = fakeLoomly();
	await assert.rejects(actions.replyComment(calendarId, draftId, 66, 'Reply', false), /remain private/i);
	assert.equal(calls.length, 0);
	client.uncertain = true;
	await assert.rejects(actions.replyComment(calendarId, draftId, 66, 'Reply'), (error) => {
		assert.ok(error instanceof LoomlyWriteUncertainError);
		assert.match(error.message, /post 12/i);
		assert.match(error.message, /comment IDs: 67/);
		return true;
	});
	assert.equal(calls.length, 1);
	assert.equal(calls[0].path, '/calendars/9/posts/12/comments.json');
	assert.deepEqual(calls[0].body, { comment: { body: 'Reply', make_private: true, attachments: [] } });
});

test('a queued write is discarded when the preceding write on that post cannot be verified', async () => {
	const { actions, calls, client } = fakeLoomly();
	client.uncertain = true;
	const [comment, update] = await Promise.allSettled([
		actions.addComment(calendarId, draftId, 'Pending confirmation'),
		actions.updateDraft(calendarId, draftId, { subject: 'Must not run concurrently' }),
	]);
	assert.equal(comment.status, 'rejected');
	assert.equal(update.status, 'rejected');
	assert.match(update.reason.message, /preceding write/i);
	assert.equal(calls.length, 1);
});
