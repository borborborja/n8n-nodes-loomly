import type { ICredentialType, INodeProperties } from 'n8n-workflow';

export class LoomlyWebhookDestinationApi implements ICredentialType {
	name = 'loomlyWebhookDestinationApi';

	displayName = 'Loomly Webhook Destination';

	properties: INodeProperties[] = [
		{
			displayName: 'Destination URL', name: 'url', type: 'string', default: '', required: true,
			description: 'HTTPS endpoint that your workflow sends events to',
		},
		{
			displayName: 'Shared Secret', name: 'secret', type: 'string', default: '', required: true,
			typeOptions: { password: true },
			description: 'At least 32 characters. Sent in the X-Loomly-Webhook-Secret header.',
		},
	];
}
