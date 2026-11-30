const assert = require('node:assert/strict');
const { test } = require('node:test');
const { NodeHelpers } = require('n8n-workflow');
const { LoomlyTrigger } = require('../dist/nodes/Loomly/LoomlyTrigger.node');

const origin = 'https://app.loomly.com';
const session = 'fixture-loomly-calendar-session';
const navigation = [
	'<a class="loomly-ai-calendar-panel-item" href="/calendars/34/list"><span class="loomly-ai-calendar-panel-name">Equipo &amp; Cultura</span></a>',
	'<a class="loomly-ai-calendar-panel-item" href="/calendars/12"><span class="loomly-ai-calendar-panel-name">Equipo &amp; Cultura</span></a>',
	'<a class="loomly-ai-calendar-panel-item" href="/calendars/56/list"><span class="loomly-ai-calendar-panel-name">Agenda</span></a>',
	'<a href="/calendars/78/list"><span>Unavailable</span></a>',
].join('');

function fixture(typeVersion, parameters = {}) {
	const trigger = new LoomlyTrigger();
	const { description } = trigger;
	const node = {
		id: 'loomly-trigger-test',
		name: 'Loomly Trigger',
		type: 'n8n-nodes-loomly.loomlyTrigger',
		typeVersion,
		parameters: { monthsBack: 0, monthsAhead: 0, ...parameters },
		credentials: { loomlySessionApi: { id: 'fixture', name: 'Loomly Web Session' } },
	};
	node.parameters = NodeHelpers.getNodeParameters(description.properties, node.parameters, true, false, node, description);
	const requests = [];
	const state = {};
	const context = {
		getNode: () => node,
		getNodeParameter: (key, fallback) => node.parameters[key] ?? fallback,
		getMode: () => 'trigger',
		getPollBudgetMs: () => 60000,
		getWorkflow: () => ({ id: 'test-workflow' }),
		getWorkflowStaticData: () => state,
		getTimezone: () => 'Europe/Madrid',
		getCredentials: async (name) => {
			assert.equal(name, 'loomlySessionApi');
			return { sessionCookie: session };
		},
		helpers: {
			httpRequest: async (options) => {
				const url = new URL(options.url);
				assert.equal(options.method, 'GET');
				assert.equal(url.origin, origin);
				assert.equal(options.headers.Cookie, `_loomly_session=${session}`);
				requests.push(url);
				if (url.pathname === '/') {
					return { body: navigation, statusCode: 200, headers: { 'content-type': 'text/html' } };
				}
				assert.match(url.pathname, /^\/calendars\/\d+\/list\.json$/u);
				return { body: '[]', statusCode: 200, headers: { 'content-type': 'application/json' } };
			},
		},
	};
	return {
		trigger,
		node,
		context,
		requests,
		visibleFields: () => description.properties.filter((property) =>
			property.type !== 'hidden' && NodeHelpers.displayParameter(node.parameters, property, node, description)),
		listedCalendarIds: () => requests.filter(({ pathname }) => pathname !== '/')
			.map(({ pathname }) => Number(pathname.split('/')[2])).sort((a, b) => a - b),
		poll: () => trigger.poll.call(context),
	};
}

test('Loomly Trigger keeps the manual calendar field in v1 and exposes a dynamic selector in v2', () => {
	const v1 = fixture(1);
	assert.deepEqual(v1.trigger.description.version, [1, 2]);
	assert.equal(v1.visibleFields().find(({ name }) => name === 'calendarIds')?.type, 'string');
	assert.equal(v1.visibleFields().some(({ name }) => name === 'calendarScope' || name === 'calendars'), false);

	const v2 = fixture(2);
	assert.equal(v2.node.parameters.calendarScope, 'selected');
	const selector = v2.visibleFields().find(({ name }) => name === 'calendars');
	assert.equal(selector?.displayName, 'Calendars');
	assert.equal(selector.type, 'multiOptions');
	assert.equal(selector.typeOptions.loadOptionsMethod, 'getCalendars');
	assert.equal(v2.visibleFields().some(({ name }) => name === 'calendarIds'), false);

	const manual = fixture(2, { calendarScope: 'manual' });
	assert.equal(manual.visibleFields().find(({ name }) => name === 'calendarIds')?.type, 'string');
	assert.equal(manual.visibleFields().some(({ name }) => name === 'calendars'), false);
});

test('the calendar options include visible names and stable IDs, including calendars with the same name', async () => {
	const { trigger, context, requests } = fixture(2);
	const options = await trigger.methods.loadOptions.getCalendars.call(context);
	assert.deepEqual([...options].sort((a, b) => Number(a.value) - Number(b.value)), [
		{ name: 'Equipo & Cultura (ID 12)', value: '12' },
		{ name: 'Equipo & Cultura (ID 34)', value: '34' },
		{ name: 'Agenda (ID 56)', value: '56' },
	]);
	assert.deepEqual(requests.map(({ pathname }) => pathname), ['/']);
});

test('v1 retains the saved calendar scope and still scans all visible calendars when empty', async () => {
	const scoped = fixture(1, { calendarIds: '34' });
	assert.equal(await scoped.poll(), null);
	assert.deepEqual(scoped.listedCalendarIds(), [34]);

	const unscoped = fixture(1);
	assert.equal(await unscoped.poll(), null);
	assert.deepEqual(unscoped.listedCalendarIds(), [12, 34, 56]);
});

test('v2 preserves the old saved ID after n8n normalizes parameters during migration', async () => {
	const migrated = fixture(2, { calendarIds: '34' });
	assert.equal(migrated.node.parameters.calendarIds, '34');
	assert.deepEqual(migrated.node.parameters.calendars, []);
	assert.equal(await migrated.poll(), null);
	assert.deepEqual(migrated.listedCalendarIds(), [34]);
});

test('v2 uses newly selected calendars in preference to the saved legacy ID', async () => {
	const selected = fixture(2, { calendars: ['12', '56'], calendarIds: '34' });
	assert.equal(await selected.poll(), null);
	assert.deepEqual(selected.listedCalendarIds(), [12, 56]);
});

test('v2 accepts optional manual IDs and scans every visible calendar only in explicit all mode', async () => {
	const manual = fixture(2, { calendarScope: 'manual', calendarIds: '34, 56' });
	assert.equal(await manual.poll(), null);
	assert.deepEqual(manual.listedCalendarIds(), [34, 56]);

	const unrestricted = fixture(2, { calendarScope: 'all', calendarIds: '12', calendars: ['56'] });
	assert.equal(await unrestricted.poll(), null);
	assert.deepEqual(unrestricted.listedCalendarIds(), [12, 34, 56]);
});

test('a fresh or inaccessible v2 calendar scope fails instead of widening to all calendars', async () => {
	const missing = fixture(2);
	await assert.rejects(missing.poll(), /select|choose|calendar/iu);
	assert.deepEqual(missing.requests, []);

	const manual = fixture(2, { calendarScope: 'manual' });
	await assert.rejects(manual.poll(), /enter|calendar/iu);
	assert.deepEqual(manual.requests, []);

	const inaccessible = fixture(2, { calendars: ['78'] });
	await assert.rejects(inaccessible.poll(), /no longer visible/iu);
	assert.deepEqual(inaccessible.listedCalendarIds(), []);
});
