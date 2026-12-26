import type { IDataObject, IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import { checkSpend } from '../shared/quote';
import { isDownloadable, isSettledForOutput } from '../shared/task';
import {
	apiCall,
	apiError,
	apiRequest,
	chatCompletion,
	getCatalogCached,
	taskPath,
	uploadFile,
} from '../transport/api';
import type { RunContext } from './common';
import {
	checkKeyLength,
	downloadOutputs,
	getModelDetail,
	getModelId,
	keyFor,
	parseJsonObject,
	quoteAndCheck,
	readBinary,
	spendPolicy,
	taskFailedError,
	waitDeadline,
	waitForTask,
} from './common';

// -- Task -----------------------------------------------------------------------

interface TaskOptions {
	binaryPropertyName?: string;
	downloadOutput?: boolean;
	idempotencyKey?: string;
	maxWaitTime?: number;
	waitForCompletion?: boolean;
}

function taskIdParameter(this: IExecuteFunctions, itemIndex: number): string {
	const taskId = String(this.getNodeParameter('taskId', itemIndex, '')).trim();
	if (!taskId) {
		throw new NodeOperationError(this.getNode(), 'Task ID is empty', { itemIndex });
	}
	return taskId;
}

async function readTask(
	this: IExecuteFunctions,
	taskId: string,
	itemIndex: number,
): Promise<IDataObject> {
	return await apiRequest.call(
		this,
		'GET',
		taskPath(taskId),
		{ capability: 'read_tasks' },
		itemIndex,
	);
}

/** Wait (optional) and download (optional) for Task > Get and Task > Retry. */
async function finishTask(
	this: IExecuteFunctions,
	task: IDataObject,
	options: TaskOptions,
	itemIndex: number,
	failOnFailure: boolean,
	run?: RunContext,
): Promise<INodeExecutionData[]> {
	const taskId = String(task.taskId ?? '');
	if (options.waitForCompletion === true && !isSettledForOutput(task)) {
		task = await waitForTask.call(
			this,
			taskId,
			waitDeadline(Number(options.maxWaitTime) || 0, task),
			itemIndex,
			{ run },
		);
		if (failOnFailure && task.state !== 'succeeded') {
			throw taskFailedError.call(this, task, itemIndex);
		}
	}
	if (options.downloadOutput === false || !isDownloadable(task)) {
		return [{ json: task }];
	}
	const binaryBase = options.binaryPropertyName?.trim() || 'data';
	const binary = await downloadOutputs.call(this, task, binaryBase, itemIndex);
	return Object.keys(binary).length > 0 ? [{ json: task, binary }] : [{ json: task }];
}

/** Task > Get: read a task, optionally wait for it and download its files. */
export async function getTask(
	this: IExecuteFunctions,
	itemIndex: number,
	run: RunContext,
): Promise<INodeExecutionData[]> {
	const taskId = taskIdParameter.call(this, itemIndex);
	const options = this.getNodeParameter('taskOptions', itemIndex, {}) as TaskOptions;
	const task = await readTask.call(this, taskId, itemIndex);
	return await finishTask.call(this, task, options, itemIndex, false, run);
}

interface TaskFilters {
	from?: string;
	model?: string;
	state?: string[] | string;
	to?: string;
}

/** Task > Get Many: tasks created by this API key, newest first, with cursor pagination. */
export async function getManyTasks(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const returnAll = this.getNodeParameter('returnAll', itemIndex, false) as boolean;
	const limit = returnAll ? Infinity : Number(this.getNodeParameter('limit', itemIndex, 50));
	const filters = this.getNodeParameter('taskFilters', itemIndex, {}) as TaskFilters;
	const qs: IDataObject = {};
	const states = Array.isArray(filters.state)
		? filters.state
		: String(filters.state ?? '')
				.split(',')
				.map((state) => state.trim());
	if (states.filter(Boolean).length > 0) {
		qs.state = states.filter(Boolean).join(',');
	}
	const models = String(filters.model ?? '')
		.split(',')
		.map((model) => model.trim())
		.filter(Boolean);
	if (models.length > 0) {
		qs.model = models.join(',');
	}
	if (filters.from?.trim()) {
		qs.from = filters.from.trim();
	}
	if (filters.to?.trim()) {
		qs.to = filters.to.trim();
	}

	const results: INodeExecutionData[] = [];
	let cursor = '';
	for (;;) {
		const pageSize = Math.min(100, Math.max(1, limit - results.length));
		const page = await apiRequest.call(
			this,
			'GET',
			'/v1/tasks',
			{
				qs: { ...qs, limit: pageSize, ...(cursor ? { cursor } : {}) },
				capability: 'read_tasks',
			},
			itemIndex,
		);
		const data = Array.isArray(page.data) ? (page.data as IDataObject[]) : [];
		for (const task of data) {
			if (results.length >= limit) {
				break;
			}
			results.push({ json: task });
		}
		const next = typeof page.next_cursor === 'string' ? page.next_cursor : '';
		if (results.length >= limit || page.has_more !== true || !next || data.length === 0) {
			break;
		}
		cursor = next;
	}
	return results;
}

/** Task > Delete Content: permanently remove a finished task's input and output. Not a cancel. */
export async function purgeTask(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const taskId = taskIdParameter.call(this, itemIndex);
	const data = await apiRequest.call(
		this,
		'DELETE',
		taskPath(taskId, '/content'),
		{ capability: 'purge_tasks' },
		itemIndex,
	);
	return [{ json: data }];
}

/** The retry endpoint accepts an Idempotency-Key of at most 200 characters. */
const RETRY_KEY_MAX = 200;

/**
 * Task > Retry: a NEW paid task from a task's stored request. The stored input is quoted and
 * checked against the limit first; without a stored input the retry cannot be priced and nothing
 * is created.
 */
export async function retryTask(
	this: IExecuteFunctions,
	itemIndex: number,
	run: RunContext,
): Promise<INodeExecutionData[]> {
	const policy = spendPolicy.call(this, itemIndex);
	const taskId = taskIdParameter.call(this, itemIndex);
	const options = this.getNodeParameter('taskOptions', itemIndex, {}) as TaskOptions;
	const source = await readTask.call(this, taskId, itemIndex);
	const model = typeof source.model === 'string' ? source.model : '';
	const input = source.input;
	if (!model || !input || typeof input !== 'object' || Array.isArray(input)) {
		const error = new NodeOperationError(
			this.getNode(),
			`The stored input of task ${taskId} is no longer available, so the retry cannot be priced. Nothing was created or charged.`,
			{ itemIndex, description: 'Submit the request again with Generate instead.' },
		);
		error.context.taskId = taskId;
		error.context.spendRefusal = 'no_price';
		throw error;
	}
	const { expectedCost } = await quoteAndCheck.call(
		this,
		itemIndex,
		model,
		input as IDataObject,
		policy,
		run,
	);
	const idempotencyKey = keyFor.call(
		this,
		itemIndex,
		{ op: 'retry', taskId, expectedCost },
		options.idempotencyKey,
	);
	checkKeyLength.call(this, idempotencyKey, RETRY_KEY_MAX, itemIndex);
	if (run.aborted) {
		return [];
	}
	const result = await apiCall.call(this, 'POST', '/api/v1/jobs/retry', {
		body: { taskId, expectedCost },
		headers: { 'Idempotency-Key': idempotencyKey },
		capability: 'run_models',
	});
	if (!result.ok) {
		const error = apiError(this, result, itemIndex);
		error.context.taskId = taskId;
		throw error;
	}
	const created = result.data;
	const newTaskId = String(created.taskId ?? '');
	if (options.waitForCompletion !== true || !newTaskId) {
		return [{ json: created }];
	}
	return await finishTask.call(this, created, options, itemIndex, true, run);
}

/** Task > Download Output: every output file of a succeeded task, as binary data. */
export async function downloadTaskOutput(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const taskId = taskIdParameter.call(this, itemIndex);
	const binaryBase =
		String(this.getNodeParameter('outputBinaryPropertyName', itemIndex, 'data')).trim() || 'data';
	const task = await readTask.call(this, taskId, itemIndex);
	if (!isDownloadable(task)) {
		const error = new NodeOperationError(
			this.getNode(),
			`Task ${taskId} has no files to download`,
			{
				itemIndex,
				description: `State: ${String(task.state)}; content: ${String(task.contentState ?? 'unknown')}. Only a succeeded task whose content was not deleted or expired has files.`,
			},
		);
		error.context.taskId = taskId;
		throw error;
	}
	const binary = await downloadOutputs.call(this, task, binaryBase, itemIndex);
	return [{ json: task, binary }];
}

// -- File -------------------------------------------------------------------------

/** File > Upload: a binary from the incoming item becomes a sparkray:// URI for task input. */
export async function uploadBinary(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const property =
		String(this.getNodeParameter('binaryPropertyName', itemIndex, 'data')).trim() || 'data';
	const options = this.getNodeParameter('fileOptions', itemIndex, {}) as { contentType?: string };
	const { data, contentType, fileName } = await readBinary.call(
		this,
		itemIndex,
		property,
		options.contentType,
	);
	const { uri, fileId } = await uploadFile.call(this, data, contentType, itemIndex);
	return [
		{
			json: { uri, fileId, fileName: fileName ?? null, mimeType: contentType, bytes: data.length },
		},
	];
}

// -- Model ----------------------------------------------------------------------------

const LIST_FIELDS_DROPPED = new Set(['inputSchema', 'examples']);

function cloneJson(value: IDataObject): IDataObject {
	return JSON.parse(JSON.stringify(value)) as IDataObject;
}

/** Model > Get Many: the catalogue, with prices, filtered by modality and keyword. */
export async function getManyModels(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const modality = String(this.getNodeParameter('modality', itemIndex, 'all'));
	const search = String(this.getNodeParameter('search', itemIndex, '')).trim();
	const returnAll = this.getNodeParameter('returnAll', itemIndex, false) as boolean;
	const limit = returnAll ? Infinity : Number(this.getNodeParameter('limit', itemIndex, 50));
	const data = await getCatalogCached.call(
		this,
		{
			...(modality !== 'all' ? { modality } : {}),
			...(search ? { search } : {}),
		},
		itemIndex,
	);
	const items = Array.isArray(data.items) ? (data.items as IDataObject[]) : [];
	return items
		.filter((item) => !!item && typeof item === 'object')
		.slice(0, limit)
		.map((item) => {
			const json: IDataObject = {};
			for (const [key, value] of Object.entries(item)) {
				if (!LIST_FIELDS_DROPPED.has(key)) {
					json[key] = value;
				}
			}
			return { json: cloneJson(json) };
		});
}

/** Model > Get: one model with its input schema, examples and prices. */
export async function getModel(
	this: IExecuteFunctions,
	itemIndex: number,
	run: RunContext,
): Promise<INodeExecutionData[]> {
	const modelId = getModelId.call(this, itemIndex);
	const detail = await getModelDetail.call(this, modelId, run, itemIndex);
	return [{ json: cloneJson(detail) }];
}

// -- Account ------------------------------------------------------------------------------

/** Account > Get Balance: available and held balance, in US dollars. */
export async function getBalance(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const data = await apiRequest.call(
		this,
		'GET',
		'/api/v1/chat/credit',
		{ capability: 'read_balance' },
		itemIndex,
	);
	return [{ json: data }];
}

interface UsageFilters {
	from?: string;
	model?: string;
	origin?: string;
	state?: string[] | string;
	to?: string;
}

/** Account > Get Usage: calls and spend of this API key per day, model and origin. */
export async function getUsage(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const filters = this.getNodeParameter('usageFilters', itemIndex, {}) as UsageFilters;
	const qs: IDataObject = {};
	for (const name of ['from', 'to', 'model', 'origin'] as const) {
		const value = String(filters[name] ?? '').trim();
		if (value) {
			qs[name] = value;
		}
	}
	const states = Array.isArray(filters.state) ? filters.state : [];
	if (states.length > 0) {
		qs.state = states.join(',');
	}
	const data = await apiRequest.call(
		this,
		'GET',
		'/api/v1/usage',
		{ qs, capability: 'read_usage' },
		itemIndex,
	);
	return [{ json: data }];
}

// -- Chat ---------------------------------------------------------------------------------

interface ChatOptions {
	additionalBody?: string | IDataObject;
	jsonOutput?: boolean;
	maxTokens?: number;
	systemMessage?: string;
	temperature?: number;
}

function headerText(headers: IDataObject, name: string): string | undefined {
	const raw = headers[name];
	if (Array.isArray(raw)) {
		return raw.map(String).join(', ');
	}
	return typeof raw === 'string' && raw ? raw : undefined;
}

function messageText(message: IDataObject | undefined): string {
	const content = message?.content;
	if (typeof content === 'string') {
		return content;
	}
	if (Array.isArray(content)) {
		return content
			.map((part) =>
				part && typeof part === 'object' && typeof (part as IDataObject).text === 'string'
					? ((part as IDataObject).text as string)
					: '',
			)
			.join('');
	}
	return '';
}

/** Chat > Message a Model: one non-streaming chat completion (a paid call). */
export async function messageModel(
	this: IExecuteFunctions,
	itemIndex: number,
	run: RunContext,
): Promise<INodeExecutionData[]> {
	const modelId = getModelId.call(this, itemIndex);
	const prompt = String(this.getNodeParameter('chatPrompt', itemIndex, ''));
	if (!prompt.trim()) {
		throw new NodeOperationError(this.getNode(), 'The prompt is empty', { itemIndex });
	}
	const options = this.getNodeParameter('chatOptions', itemIndex, {}) as ChatOptions;
	const simplify = this.getNodeParameter('simplifyOutput', itemIndex, true) as boolean;

	const messages: IDataObject[] = [];
	if (options.systemMessage?.trim()) {
		messages.push({ role: 'system', content: options.systemMessage });
	}
	messages.push({ role: 'user', content: prompt });
	const body: IDataObject = { model: modelId, messages };
	if (typeof options.maxTokens === 'number' && options.maxTokens > 0) {
		body.max_tokens = Math.floor(options.maxTokens);
	}
	if (typeof options.temperature === 'number') {
		body.temperature = options.temperature;
	}
	if (options.jsonOutput === true) {
		body.response_format = { type: 'json_object' };
	}
	Object.assign(
		body,
		parseJsonObject.call(this, options.additionalBody, 'Additional Body Fields (JSON)', itemIndex),
	);
	if (body.stream === true) {
		throw new NodeOperationError(this.getNode(), 'Streaming is not supported by this node', {
			itemIndex,
			description: 'Remove "stream" from Additional Body Fields (JSON).',
		});
	}

	if (run.aborted) {
		return [];
	}
	const { body: response, headers } = await chatCompletion.call(this, body, itemIndex);

	const taskId = headerText(headers, 'x-sparkray-task-id');
	const extras: IDataObject = {};
	if (taskId) {
		extras.taskId = taskId;
	}
	if (!simplify) {
		return [{ json: { ...response, ...extras } }];
	}
	const choices = Array.isArray(response.choices) ? (response.choices as IDataObject[]) : [];
	const choice = choices[0];
	const message = choice?.message as IDataObject | undefined;
	const json: IDataObject = {
		text: messageText(message),
		model: response.model ?? modelId,
		finishReason: choice?.finish_reason ?? null,
		usage: response.usage ?? null,
		...extras,
	};
	const reasoning = message?.reasoning_content ?? message?.reasoning;
	if (typeof reasoning === 'string' && reasoning) {
		json.reasoning = reasoning;
	}
	return [{ json }];
}

export async function library(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const character = this.getNodeParameter('resource', itemIndex) === 'character';
	const operation = this.getNodeParameter('operation', itemIndex);
	const path = character ? '/api/v1/assets/entities' : '/api/v1/assets';
	const read = { capability: 'read_assets' };
	if (operation === 'usage') {
		return [{ json: await apiRequest.call(this, 'GET', path + '/usage', read, itemIndex) }];
	}
	if (operation !== 'getAll') {
		const raw = String(
			this.getNodeParameter(character ? 'entityId' : 'assetId', itemIndex, ''),
		).trim();
		const id = character ? raw : raw.replace(/^sparkray:\/\/a\//, '');
		if (!/^[a-zA-Z0-9_-]+$/.test(id) || (!character && ['entities', 'usage'].includes(id))) {
			throw new NodeOperationError(this.getNode(), 'Enter a valid library ID', { itemIndex });
		}
		const remove = operation === 'delete';
		const data = await apiRequest.call(
			this,
			remove ? 'DELETE' : 'GET',
			path + '/' + encodeURIComponent(id),
			remove ? { capability: 'manage_assets', retry: 'none' } : read,
			itemIndex,
		);
		if (character && data.kind !== 'character')
			throw new NodeOperationError(this.getNode(), 'This record is not a character', { itemIndex });
		return [{ json: data }];
	}
	const all = this.getNodeParameter('returnAll', itemIndex, false) === true;
	const limit = all ? Infinity : Number(this.getNodeParameter('limit', itemIndex, 50));
	const records: INodeExecutionData[] = [];
	const seen = new Set<string>();
	let cursor = '';
	do {
		const qs: IDataObject = {};
		if (character) {
			qs.kind = 'character';
			qs.limit = Math.min(100, limit - records.length);
			if (cursor) qs.cursor = cursor;
		} else {
			const q = String(this.getNodeParameter('assetQuery', itemIndex, '')).trim();
			if (q) qs.q = q;
			const filters = this.getNodeParameter('assetFilters', itemIndex, {}) as IDataObject;
			for (const field of ['kind', 'model', 'sort', 'source', 'tag']) {
				const value = String(filters[field] ?? '').trim();
				if (value) qs[field] = value;
			}
			if (typeof filters.favorite === 'boolean') qs.favorite = String(filters.favorite);
		}
		const page = await apiRequest.call(this, 'GET', path, { ...read, qs }, itemIndex);
		const items = Array.isArray(page.items) ? (page.items as IDataObject[]) : [];
		for (const json of items.slice(0, limit - records.length)) records.push({ json });
		cursor = character && typeof page.nextCursor === 'string' ? page.nextCursor : '';
		if (cursor && seen.has(cursor))
			throw new NodeOperationError(this.getNode(), 'The library returned the same page twice', {
				itemIndex,
			});
		seen.add(cursor);
	} while (cursor && records.length < limit);
	return records;
}

export async function importFile(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const url = String(this.getNodeParameter('fileUrl', itemIndex, '')).trim();
	let parsed: URL;
	try {
		parsed = new URL(url);
		if (parsed.protocol !== 'https:' || parsed.username || parsed.password || url.includes('#'))
			throw new Error();
	} catch {
		throw new NodeOperationError(
			this.getNode(),
			'Use a direct HTTPS file link without credentials or a fragment',
			{ itemIndex },
		);
	}
	return [
		{
			json: await apiRequest.call(
				this,
				'POST',
				'/api/v1/files/import',
				{ body: { url }, retry: 'none', capability: 'run_models' },
				itemIndex,
			),
		},
	];
}

export async function enhancePrompt(
	this: IExecuteFunctions,
	itemIndex: number,
	run: RunContext,
): Promise<INodeExecutionData[]> {
	if (this.getNodeParameter('approveEnhance', itemIndex, false) !== true)
		throw new NodeOperationError(
			this.getNode(),
			'Approve the paid rewrite before running this operation',
			{ itemIndex },
		);
	const prompt = String(this.getNodeParameter('enhancePrompt', itemIndex, '')).trim();
	if (!prompt)
		throw new NodeOperationError(this.getNode(), 'Enter a prompt to enhance', { itemIndex });
	const maxCostUsd = this.getNodeParameter('enhanceMaxCost', itemIndex, 0);
	const offer = await apiRequest.call(
		this,
		'GET',
		'/console/v1/catalog/prompt-enhance',
		{},
		itemIndex,
	);
	const check = checkSpend(
		{ amountUsd: offer.available === true ? offer.maxCostUsd : undefined },
		{ maxCostUsd },
	);
	if (!check.ok)
		throw new NodeOperationError(
			this.getNode(),
			check.refusal === 'no_limit' ? 'Set a positive USD limit for the rewrite' : check.message,
			{ itemIndex },
		);
	const task = this.getNodeParameter('enhanceTask', itemIndex, 'text-to-image');
	const options = this.getNodeParameter('enhanceOptions', itemIndex, {}) as IDataObject;
	const body: IDataObject = { prompt, task, approach: options.approach || 'balanced' };
	for (const key of ['look', 'direction', 'model', 'locale', 'language'])
		if (options[key]) body[key] = options[key];
	if (run.aborted) {
		return [];
	}
	const headers = { 'Idempotency-Key': keyFor.call(this, itemIndex, { op: 'enhance', body }) };
	return [
		{
			json: await apiRequest.call(
				this,
				'POST',
				'/api/v1/prompts/enhance',
				{ body, headers, retry: 'none', capability: 'run_models' },
				itemIndex,
			),
		},
	];
}
