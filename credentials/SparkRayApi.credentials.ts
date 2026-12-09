import type {
	IAuthenticateGeneric,
	Icon,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

/**
 * Credential for SparkRay (sparkray.ai). The name is deliberately not "sparkrayApi": n8n registers
 * credential types by their bare name across all installed packages, and an unrelated package
 * already uses that one.
 */
export class SparkRayApi implements ICredentialType {
	name = 'sparkRayApi';

	displayName = 'SparkRay (sparkray.ai) API';

	icon: Icon = {
		light: 'file:../nodes/SparkRay/sparkray.svg',
		dark: 'file:../nodes/SparkRay/sparkray.dark.svg',
	};

	documentationUrl = 'https://github.com/sparkray-ai/n8n-nodes-sparkray#credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			description: 'A key from https://sparkray.ai/console/keys. It starts with sk-sr-.',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://api.sparkray.ai',
			description: 'Leave as is unless SparkRay support tells you otherwise',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl}}',
			url: '/api/v1/chat/credit',
			method: 'GET',
		},
	};
}
