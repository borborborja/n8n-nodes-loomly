import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import type { INodeType, INodeTypeDescription, IWebhookFunctions, IWebhookResponseData } from 'n8n-workflow';
import { eventOptions, isCommentEvent, isEventType } from './events';
import { calendarFilter, matchesWebhookSecret, readEvent, webhookSecret, webhookSecretHeader } from './webhooks';

export class LoomlyWebhook implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Loomly Webhook',
		name: 'loomlyWebhook',
		icon: 'file:loomly.svg',
		group: ['trigger'],
		version: 1,
		description: 'Receive events from Loomly web history forwarded by another workflow',
		defaults: { name: 'Loomly Webhook' },
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'loomlyWebhookApi', required: true }],
		webhooks: [{
			name: 'default', httpMethod: 'POST', path: 'loomly-events', responseMode: 'onReceived',
			responseCode: '={{ 202 }}',
		}],
		properties: [
			{
				displayName: 'Events', name: 'events', type: 'multiOptions', default: [],
				options: [...eventOptions], description: 'Leave empty to accept all supported event types',
			},
			{
				displayName: 'Calendar IDs', name: 'calendarIds', type: 'string', default: '',
				description: 'Comma-separated calendar IDs. Leave empty to accept any calendar.',
			},
			{
				displayName: 'Include Private Comments', name: 'includePrivate', type: 'boolean', default: false,
				description: 'Whether to start workflows for explicitly private internal comments',
			},
		],
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const credential = await this.getCredentials('loomlyWebhookApi');
		function stop(context: IWebhookFunctions, status: number, message?: string): IWebhookResponseData {
			const response = context.getResponseObject().status(status);
			if (message) response.json({ error: message });
			else response.end();
			return { noWebhookResponse: true };
		}
		const headers = this.getHeaderData();
		const expected = webhookSecret(credential.secret);
		if (!matchesWebhookSecret(expected, headers[webhookSecretHeader])) {
			return stop(this, 401, 'Invalid webhook secret.');
		}

		const contentType = headers['content-type'];
		if (typeof contentType !== 'string' || contentType.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
			return stop(this, 415, 'Send an application/json body.');
		}

		let event: ReturnType<typeof readEvent>;
		try {
			event = readEvent(this.getBodyData());
		} catch (error) {
			return stop(this, 400, error instanceof Error ? error.message : 'Invalid event body.');
		}

		const selected = this.getNodeParameter('events', []);
		if (!Array.isArray(selected) || !selected.every(isEventType)) {
			throw new NodeOperationError(this.getNode(), 'Choose supported Loomly event types.');
		}
		const calendars = calendarFilter(this.getNodeParameter('calendarIds', ''));
		if ((selected.length > 0 && !selected.includes(event.type))
			|| (calendars.size > 0 && !calendars.has(event.data.calendar_id))
			|| (isCommentEvent(event.type) && event.data.private === true && this.getNodeParameter('includePrivate', false) !== true)) {
			return stop(this, 204);
		}
		return { workflowData: [[{ json: event }]] };
	}
}
