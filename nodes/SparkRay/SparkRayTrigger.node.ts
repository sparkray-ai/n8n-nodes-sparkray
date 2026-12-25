import type {
	ICredentialsDecrypted,
	ICredentialTestFunctions,
	IDataObject,
	IHookFunctions,
	INodeCredentialTestResult,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
} from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';

import { DEFAULT_TOLERANCE_SECONDS, verifySignature } from './shared/webhook';

const EVENTS = ['task.succeeded', 'task.failed', 'webhook.test'];

function header(headers: IDataObject, name: string): string | undefined {
	const value = headers[name];
	if (Array.isArray(value)) {
		return value.map(String).join(', ');
	}
	return typeof value === 'string' ? value : undefined;
}

/**
 * Receives SparkRay webhook notifications. Every request is verified against the raw body before
 * the workflow runs; unsigned, stale or wrongly signed requests are answered 401 and dropped.
 */
export class SparkRayTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'SparkRay Trigger',
		name: 'sparkRayTrigger',
		icon: { light: 'file:sparkray.svg', dark: 'file:sparkray.dark.svg' },
		group: ['trigger'],
		version: [1],
		subtitle: '={{$parameter["events"].join(", ")}}',
		description: 'Starts the workflow when SparkRay (sparkray.ai) reports that a task finished',
		defaults: {
			name: 'SparkRay Trigger',
		},
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'sparkRayWebhookApi',
				required: true,
				testedBy: 'sparkRayWebhookSecret',
			},
		],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'POST',
				responseMode: 'onReceived',
				path: 'webhook',
			},
		],
		properties: [
			{
				displayName:
					'Use the Production URL above as the Webhook URL of a SparkRay Generate node, or register it as a webhook endpoint in the SparkRay console.',
				name: 'notice',
				type: 'notice',
				default: '',
			},
			{
				displayName: 'Events',
				name: 'events',
				type: 'multiOptions',
				options: [
					{
						name: 'Task Failed',
						value: 'task.failed',
						description: 'A task failed, expired or was canceled. Read its state field.',
					},
					{ name: 'Task Succeeded', value: 'task.succeeded' },
					{
						name: 'Webhook Test',
						value: 'webhook.test',
						description: 'A test notification sent from the SparkRay console',
					},
				],
				default: ['task.succeeded', 'task.failed', 'webhook.test'],
				description: 'Verified notifications of other events are acknowledged without running the workflow',
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				options: [
					{
						displayName: 'Timestamp Tolerance (Seconds)',
						name: 'toleranceSeconds',
						type: 'number',
						typeOptions: { minValue: 1 },
						default: DEFAULT_TOLERANCE_SECONDS,
						description:
							'Notifications signed longer ago than this (or this far in the future) are rejected',
					},
				],
			},
		],
	};

	methods = {
		credentialTest: {
			/** A signing secret cannot be checked against the API; this only checks it is set. */
			async sparkRayWebhookSecret(
				this: ICredentialTestFunctions,
				credential: ICredentialsDecrypted,
			): Promise<INodeCredentialTestResult> {
				const secret = String(credential.data?.signingSecret ?? '').trim();
				return secret
					? { status: 'OK', message: 'The signing secret is set' }
					: { status: 'Error', message: 'Enter the signing secret' };
			},
		},
	};

	webhookMethods = {
		default: {
			/**
			 * SparkRay accepts a per-task webhookUrl on POST /v1/tasks and manages account
			 * endpoints in the SparkRay console; track the active n8n webhook URL in node
			 * static data so activation/deactivation completes cleanly.
			 */
			async checkExists(this: IHookFunctions): Promise<boolean> {
				const webhookData = this.getWorkflowStaticData('node');
				const webhookUrl = this.getNodeWebhookUrl('default');
				return Boolean(webhookUrl) && webhookData.webhookUrl === webhookUrl;
			},
			async create(this: IHookFunctions): Promise<boolean> {
				const webhookData = this.getWorkflowStaticData('node');
				webhookData.webhookUrl = this.getNodeWebhookUrl('default');
				return true;
			},
			async delete(this: IHookFunctions): Promise<boolean> {
				const webhookData = this.getWorkflowStaticData('node');
				delete webhookData.webhookUrl;
				return true;
			},
		},
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const request = this.getRequestObject();
		const response = this.getResponseObject();
		const headers = this.getHeaderData() as IDataObject;
		const reject = (status: number, reason: string): IWebhookResponseData => {
			response.status(status).json({ error: reason });
			return { noWebhookResponse: true };
		};

		// n8n keeps the unparsed bytes for webhook nodes; read them if the body was not consumed yet.
		if (!Buffer.isBuffer(request.rawBody) && typeof request.readRawBody === 'function') {
			await request.readRawBody();
		}
		const rawBody = request.rawBody;
		if (!Buffer.isBuffer(rawBody)) {
			// Verifying re-serialized JSON would check the wrong bytes, so refuse instead.
			return reject(400, 'the raw request body is not available, so the signature cannot be verified');
		}

		const credentials = await this.getCredentials('sparkRayWebhookApi');
		const options = this.getNodeParameter('options', {}) as { toleranceSeconds?: number };
		const check = verifySignature({
			secret: String(credentials.signingSecret ?? ''),
			rawBody,
			timestamp: header(headers, 'x-sparkray-timestamp'),
			signature: header(headers, 'x-sparkray-signature'),
			previousSignature: header(headers, 'x-sparkray-previous-signature'),
			toleranceSeconds: Number(options.toleranceSeconds) || DEFAULT_TOLERANCE_SECONDS,
		});
		if (!check.ok) {
			return reject(401, `invalid signature: ${check.reason}`);
		}

		let payload: unknown;
		try {
			payload = JSON.parse(rawBody.toString('utf8'));
		} catch {
			return reject(400, 'the body is not JSON');
		}
		if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
			return reject(400, 'the body is not a JSON object');
		}
		const body = payload as IDataObject;
		const event = String(body.event ?? header(headers, 'x-sparkray-event') ?? '');
		const events = this.getNodeParameter('events', EVENTS) as string[];
		if (!events.includes(event)) {
			response.status(200).json({ received: true });
			return { noWebhookResponse: true };
		}

		return {
			workflowData: [
				[
					{
						json: {
							...body,
							deliveryId: header(headers, 'x-sparkray-delivery') ?? null,
						},
					},
				],
			],
		};
	}
}
