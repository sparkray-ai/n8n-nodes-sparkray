import type { Icon, ICredentialType, INodeProperties } from 'n8n-workflow';

/** The secret that SparkRay signs webhook notifications with. Used by the SparkRay Trigger node. */
export class SparkRayWebhookApi implements ICredentialType {
	name = 'sparkRayWebhookApi';

	displayName = 'SparkRay (sparkray.ai) Webhook API';

	icon: Icon = {
		light: 'file:../nodes/SparkRay/sparkray.svg',
		dark: 'file:../nodes/SparkRay/sparkray.dark.svg',
	};

	documentationUrl = 'https://github.com/sparkray-ai/n8n-nodes-sparkray#webhooks';

	properties: INodeProperties[] = [
		{
			displayName: 'Signing Secret',
			name: 'signingSecret',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			description:
				"The account webhook signing key for per-task webhook URLs, or the endpoint's own secret for a webhook endpoint registered in the SparkRay console",
		},
	];
}
