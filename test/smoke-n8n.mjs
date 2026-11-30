import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer as createHttpsServer } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [n8nExecutable, archive] = process.argv.slice(2);
assert(n8nExecutable && archive, 'Usage: node test/smoke-n8n.mjs /path/to/.bin/n8n /path/to/package.tgz');

const n8nBin = await realpath(n8nExecutable);
const n8nPackage = dirname(dirname(n8nBin));
const packagePath = await realpath(archive);
const instance = await mkdtemp(join(tmpdir(), 'loomly-n8n-smoke-'));
const nodesDirectory = join(instance, '.n8n', 'nodes');
const nodeTypes = ['loomly', 'loomlyTrigger', 'loomlyWebhook'].map((name) => `n8n-nodes-loomly.${name}`);
const webhookSecret = randomBytes(32).toString('hex');
const destinationSecret = randomBytes(32).toString('hex');
const deliveries = [];
let runtime;
let runtimeLog = '';
let receiver;

async function listenLocal(server) {
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return server.address().port;
}

function closeServer(server) {
	return new Promise((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	});
}

try {
	await mkdir(nodesDirectory, { recursive: true });
	const install = spawnSync(
		'npm',
		['install', '--prefix', nodesDirectory, '--no-audit', '--no-fund',
			'--ignore-scripts', '--legacy-peer-deps', packagePath],
		{ stdio: 'inherit', timeout: 60_000 },
	);
	if (install.error) throw install.error;
	assert.equal(install.status, 0, 'Unable to install the packaged node');

	const keyPath = join(instance, 'receiver-key.pem');
	const certPath = join(instance, 'receiver-cert.pem');
	const certificate = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
		'-keyout', keyPath, '-out', certPath, '-days', '1',
		'-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1']);
	if (certificate.error) throw certificate.error;
	assert.equal(certificate.status, 0, certificate.stderr?.toString());
	receiver = createHttpsServer({
		key: await readFile(keyPath),
		cert: await readFile(certPath),
	}, async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		deliveries.push({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString() });
		response.writeHead(204).end();
	});
	const receiverPort = await listenLocal(receiver);

	const probe = createServer();
	const port = await listenLocal(probe);
	await closeServer(probe);

	const base = `http://127.0.0.1:${port}`;
	runtime = spawn(process.execPath, [n8nBin, 'start'], {
		cwd: instance,
		env: {
			PATH: process.env.PATH,
			NODE_PATH: [join(n8nPackage, 'node_modules'), dirname(n8nPackage)].join(delimiter),
			NODE_EXTRA_CA_CERTS: certPath,
			N8N_USER_FOLDER: instance,
			N8N_HOST: '127.0.0.1',
			N8N_LISTEN_ADDRESS: '127.0.0.1',
			N8N_PORT: String(port),
			N8N_LOG_LEVEL: 'warn',
			N8N_SECURE_COOKIE: 'false',
			N8N_DIAGNOSTICS_ENABLED: 'false',
			N8N_VERSION_NOTIFICATIONS_ENABLED: 'false',
			N8N_TEMPLATES_ENABLED: 'false',
			N8N_UNVERIFIED_PACKAGES_ENABLED: 'true',
			NODES_INCLUDE: JSON.stringify(nodeTypes),
			N8N_RUNNERS_MODE: 'external',
			N8N_RUNNERS_AUTH_TOKEN: randomBytes(32).toString('hex'),
			N8N_RUNNERS_BROKER_PORT: '0',
			N8N_WEBHOOK_URL: `${base}/`,
		},
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	for (const stream of [runtime.stdout, runtime.stderr]) {
		stream.on('data', (data) => { runtimeLog = (runtimeLog + data.toString()).slice(-8000); });
	}

	async function jsonRequest(path, { data, cookie, headers: extraHeaders, ...options } = {}) {
		const headers = new Headers(extraHeaders);
		if (data !== undefined) headers.set('content-type', 'application/json');
		if (cookie) headers.set('cookie', cookie);
		return await fetch(`${base}${path}`, {
			method: data === undefined ? 'GET' : 'POST',
			headers,
			body: data === undefined ? undefined : JSON.stringify(data),
			signal: AbortSignal.timeout(3000),
			...options,
		});
	}

	async function requireOk(response) {
		if (!response.ok) {
			throw new Error(`${response.status} ${response.url}: ${await response.text()}`);
		}
	}

	let ready = false;
	const readyBy = Date.now() + 30_000;
	while (Date.now() < readyBy && runtime.exitCode === null) {
		try {
			const health = await jsonRequest('/healthz/readiness', { signal: AbortSignal.timeout(250) });
			if (health.ok) {
				ready = true;
				break;
			}
		} catch {
			// n8n may still be starting.
		}
		await delay(250);
	}
	assert(ready, 'The isolated n8n instance did not become ready');

	const owner = await jsonRequest('/rest/owner/setup', {
		data: {
			email: 'loomly-smoke@example.invalid',
			firstName: 'Loomly',
			lastName: 'Smoke',
			password: `LoomlyLocalSmoke1${randomBytes(12).toString('hex')}`,
		},
	});
	await requireOk(owner);
	const cookie = owner.headers.getSetCookie()[0]?.split(';')[0];
	assert(cookie, 'n8n did not start a session for the local test owner');

	const nodesResponse = await jsonRequest('/types/nodes.json', { cookie });
	await requireOk(nodesResponse);
	const nodes = await nodesResponse.json();
	for (const name of nodeTypes) assert(nodes.some((node) => node.name === name), `Missing ${name}`);
	const credentialsResponse = await jsonRequest('/types/credentials.json', { cookie });
	await requireOk(credentialsResponse);
	const credentials = await credentialsResponse.json();
	for (const name of ['loomlySessionApi', 'loomlyWebhookApi', 'loomlyWebhookDestinationApi']) {
		assert(credentials.some((credential) => credential.name === name), `Missing ${name}`);
	}

	async function createCredential(name, type, data) {
		const created = await jsonRequest('/rest/credentials', { cookie, data: { name, type, data } });
		await requireOk(created);
		const { data: credential } = await created.json();
		return { id: credential.id, name: credential.name };
	}

	const credential = await createCredential('Loomly Smoke Webhook', 'loomlyWebhookApi', { secret: webhookSecret });
	const destination = await createCredential('Loomly Smoke Destination', 'loomlyWebhookDestinationApi', {
		url: `https://127.0.0.1:${receiverPort}/outgoing`, secret: destinationSecret,
	});
	const webhookId = randomUUID();
	const createWorkflow = await jsonRequest('/rest/workflows', {
		cookie,
		data: {
			name: 'Loomly Webhook Smoke',
			nodes: [
				{
					id: randomUUID(),
					name: 'Loomly Webhook',
					type: nodeTypes[2],
					typeVersion: 1,
					webhookId,
					position: [0, 0],
					parameters: {},
					credentials: { loomlyWebhookApi: credential },
				},
				{
					id: randomUUID(),
					name: 'Send Loomly Event',
					type: nodeTypes[0],
					typeVersion: 1,
					position: [150, 0],
					parameters: { resource: 'event', operation: 'sendWebhook', eventPayload: '={{ $json }}' },
					credentials: { loomlyWebhookDestinationApi: destination },
				},
			],
			connections: { 'Loomly Webhook': { main: [[{ node: 'Send Loomly Event', type: 'main', index: 0 }]] } },
		},
	});
	await requireOk(createWorkflow);
	const { data: workflow } = await createWorkflow.json();
	const published = await jsonRequest(`/rest/workflows/${workflow.id}/activate`, {
		cookie,
		data: { versionId: workflow.versionId },
	});
	await requireOk(published);
	const { data: activeWorkflow } = await published.json();
	assert.equal(activeWorkflow.active, true, 'n8n did not publish the webhook workflow');
	const publicationDeadline = Date.now() + 15_000;
	let publishedStatus = false;
	while (Date.now() < publicationDeadline) {
		const publication = await jsonRequest(`/rest/workflows/${workflow.id}/publication-status`, { cookie });
		await requireOk(publication);
		const { data } = await publication.json();
		if (data.status === 'published') {
			publishedStatus = true;
			break;
		}
		assert(!['failed', 'partial'].includes(data.status), JSON.stringify(data.triggers));
		await delay(250);
	}
	assert(publishedStatus, 'n8n did not finish publishing the webhook workflow');

	const webhook = nodes.find((node) => node.name === nodeTypes[2]).webhooks[0];
	assert.equal(webhook.path, 'loomly-events');
	const storedWebhook = activeWorkflow.nodes.find((node) => node.type === nodeTypes[2]);
	const prefix = storedWebhook.webhookId ?? `${workflow.id}/${encodeURIComponent(storedWebhook.name.toLowerCase())}`;
	const path = webhook.isFullPath ? webhook.path : `${prefix}/${webhook.path}`;
	const event = {
		type: 'loomly.post.edited',
		id: 'event-fixture-1',
		timestamp: '2026-11-30T12:00:00Z',
		data: { calendar_id: 12, post_id: 34 },
	};
	const denied = await jsonRequest(`/webhook/${path}`, { data: event });
	assert([401, 403].includes(denied.status), `Unauthenticated webhook returned ${denied.status}: ${await denied.text()}`);
	const accepted = await jsonRequest(`/webhook/${path}`, {
		data: event,
		headers: { 'X-Loomly-Webhook-Secret': webhookSecret },
	});
	assert.equal(accepted.status, 202, await accepted.text());

	let successfulExecution;
	for (let attempt = 0; attempt < 30; attempt++) {
		const response = await jsonRequest('/rest/executions?limit=10', { cookie });
		await requireOk(response);
		const { data } = await response.json();
		const executions = data.results.filter((execution) => execution.workflowId === workflow.id);
		assert(executions.length <= 1, 'The rejected webhook created an execution');
		assert.notEqual(executions[0]?.status, 'error', 'The webhook workflow failed');
		if (executions[0]?.status === 'success') {
			successfulExecution = executions[0];
			break;
		}
		await delay(100);
	}
	assert(successfulExecution, 'No successful webhook execution was recorded');
	const recorded = await jsonRequest(`/rest/executions/${successfulExecution.id}`, { cookie });
	await requireOk(recorded);
	const { data: execution } = await recorded.json();
	assert(execution.data.includes(event.id), 'The workflow did not receive the synthetic event ID');
	assert.equal(deliveries.length, 1, 'Expected exactly one outbound webhook');
	const [delivery] = deliveries;
	assert.equal(delivery.method, 'POST');
	assert.equal(delivery.url, '/outgoing');
	assert(delivery.headers['x-loomly-webhook-secret'] === destinationSecret, 'The sender did not authenticate the outbound webhook');
	assert.equal(delivery.headers['idempotency-key'], event.id);
	assert.equal(JSON.parse(delivery.body).id, event.id);

	console.log('n8n registered 3 Loomly nodes and 3 credentials, rejected unauthenticated delivery, and forwarded the authenticated sample over HTTPS.');
} catch (error) {
	if (runtimeLog) console.error(runtimeLog.trim());
	throw error;
} finally {
	if (runtime && runtime.exitCode === null && runtime.signalCode === null) {
		const exited = once(runtime, 'exit');
		runtime.kill('SIGTERM');
		const forceShutdown = setTimeout(() => runtime.kill('SIGKILL'), 10_000);
		try {
			await exited;
		} finally {
			clearTimeout(forceShutdown);
		}
	}
	if (receiver?.listening) await closeServer(receiver);
	await rm(instance, { recursive: true, force: true });
}
