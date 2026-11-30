import type { ICredentialType, INodeProperties } from 'n8n-workflow';

export class LoomlySessionApi implements ICredentialType {
	name = 'loomlySessionApi';

	displayName = 'Loomly Web Session';

	documentationUrl = 'https://loomly.zendesk.com/hc/en-us/articles/38970621662619-How-to-Use-Zapier-to-Connect-Loomly-with-Other-Apps';

	properties: INodeProperties[] = [
		{
			displayName: 'Session Cookie',
			name: 'sessionCookie',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			description: 'Value of the _loomly_session cookie for app.loomly.com from your own signed-in browser',
		},
	];
}
