import type { IDataObject, IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import type { ModelSchema } from '../shared/schema';
import { apiCall, apiError, apiRequest } from '../transport/api';
import type { RunContext } from './common';
import {
	checkKeyLength,
	collectInput,
	downloadOutputs,
	getModelDetail,
	getModelId,
	keyFor,
	quoteAndCheck,
	spendPolicy,
	taskFailedError,
	waitDeadline,
	waitForTask,
} from './common';

interface GenerateOptions {
	binaryPropertyName?: string;
	callbackUrl?: string;
	concurrency?: number;
	downloadOutput?: boolean;
	idempotencyKey?: string;
	maxWaitTime?: number;
	waitForCompletion?: boolean;
}

/** The Idempotency-Key header accepts at most 255 characters on create. */
const CREATE_KEY_MAX = 255;

/**
 * Image / Video / Audio > Generate: quote (free), check the price against the limit, create the
 * task with `expectedCost`, wait, download. Nothing is created when the price cannot be checked.
 */
export async function generate(
	this: IExecuteFunctions,
	itemIndex: number,
	run: RunContext,
): Promise<INodeExecutionData[]> {
	const policy = spendPolicy.call(this, itemIndex);
	const modelId = getModelId.call(this, itemIndex);
	const model = await getModelDetail.call(this, modelId, run, itemIndex);
	const schema = model.inputSchema as ModelSchema | undefined;
	const { input, fingerprint } = await collectInput.call(this, itemIndex, schema);

	const options = this.getNodeParameter('generateOptions', itemIndex, {}) as GenerateOptions;
	const webhookUrl = options.callbackUrl?.trim() || undefined;
	const wait = options.waitForCompletion !== false;
	const binaryBase = options.binaryPropertyName?.trim() || 'data';

	const { expectedCost } = await quoteAndCheck.call(this, itemIndex, modelId, input, policy, run);

	// The key covers everything SparkRay compares (model, input, expectedCost, webhook URL) plus
	// where in the workflow this item is, with uploaded files identified by their bytes.
	const idempotencyKey = keyFor.call(
		this,
		itemIndex,
		{
			op: 'createTask',
			model: modelId,
			input: fingerprint,
			expectedCost,
			webhookUrl: webhookUrl ?? null,
		},
		options.idempotencyKey,
	);
	checkKeyLength.call(this, idempotencyKey, CREATE_KEY_MAX, itemIndex);

	const body: IDataObject = { model: modelId, input, expectedCost };
	if (webhookUrl) {
		body.webhookUrl = webhookUrl;
	}
	if (run.aborted) {
		return [];
	}
	// Resent on network errors, 429 and 5xx under the same key, so the server returns the task it
	// may already have created instead of a second one. A 409 (price changed, or this key used for
	// a different request) is final: nothing is resubmitted.
	const result = await apiCall.call(this, 'POST', '/v1/tasks', {
		body,
		headers: { 'Idempotency-Key': idempotencyKey },
		capability: 'run_models',
	});
	if (!result.ok) {
		const error = apiError(
			this,
			result,
			itemIndex,
			result.networkError !== undefined
				? 'The task may or may not have been created. Running the node again within this execution (Retry On Fail) sends the same Idempotency-Key, which returns the existing task instead of creating a second one.'
				: undefined,
		);
		error.context.idempotencyKey = idempotencyKey;
		throw error;
	}
	const created = result.data;
	const taskId = String(created.taskId ?? created.id ?? '');
	if (!taskId) {
		throw new NodeOperationError(this.getNode(), 'SparkRay accepted the task but returned no task ID', {
			itemIndex,
		});
	}
	if (!wait) {
		return [{ json: { ...created, taskId, model: created.model ?? modelId } }];
	}

	const task = await waitForTask.call(
		this,
		taskId,
		waitDeadline(Number(options.maxWaitTime) || 0, created),
		itemIndex,
		{ run },
	);
	if (task.state !== 'succeeded') {
		throw taskFailedError.call(this, task, itemIndex);
	}
	const json: IDataObject = { ...task, estimatedCost: created.estimatedCost ?? null };
	if (options.downloadOutput === false) {
		return [{ json }];
	}
	const binary = await downloadOutputs.call(this, task, binaryBase, itemIndex);
	return Object.keys(binary).length > 0 ? [{ json, binary }] : [{ json }];
}

/** Model > Get Quote: what a request would reserve, without creating or reserving anything. */
export async function getQuote(
	this: IExecuteFunctions,
	itemIndex: number,
	run: RunContext,
): Promise<INodeExecutionData[]> {
	const modelId = getModelId.call(this, itemIndex);
	const model = await getModelDetail.call(this, modelId, run, itemIndex);
	const { input } = await collectInput.call(
		this,
		itemIndex,
		model.inputSchema as ModelSchema | undefined,
	);
	const quote = await apiRequest.call(
		this,
		'POST',
		'/api/v1/jobs/quote',
		{ body: { model: modelId, input }, capability: 'run_models' },
		itemIndex,
	);
	return [{ json: { ...quote, model: quote.model ?? modelId, input } }];
}
