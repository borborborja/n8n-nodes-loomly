import type { ICredentialType, INodeProperties } from 'n8n-workflow';

export class LoomlyWebhookApi implements ICredentialType {
	name = 'loomlyWebhookApi';

	displayName = 'Loomly Webhook Secret';

	properties: INodeProperties[] = [
		{
			displayName: 'Shared Secret',
			name: 'secret',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			description: 'At least 32 characters. Configure the sender to use the same value in the X-Loomly-Webhook-Secret header.',
		},
	];
}
