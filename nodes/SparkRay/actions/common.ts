import type {
	IBinaryKeyData,
	IDataObject,
	IExecuteFunctions,
	ResourceMapperValue,
} from 'n8n-workflow';
import { jsonParse, NodeOperationError } from 'n8n-workflow';

import {
	DEADLINE_GRACE_SECONDS,
	DEFAULT_MAX_COST_USD,
	POLL_ERROR_MAX_MS,
	POLL_FACTOR,
	POLL_FAST_CAP_MS,
	POLL_FAST_WINDOW_MS,
	POLL_INITIAL_MS,
	POLL_MAX_MS,
	POLL_MID_CAP_MS,
	POLL_MID_WINDOW_MS,
	TASK_LIFETIME_SECONDS,
} from '../shared/constants';
import { idempotencyKey, sha256Hex } from '../shared/idempotency';
import { normalizeContentType } from '../shared/media';
import type { SpendCheck, SpendPolicy } from '../shared/quote';
import { checkPolicy, checkSpend, formatUsd } from '../shared/quote';
import type { ModelSchema } from '../shared/schema';
import { buildInput, mediaFields, missingRequiredMedia } from '../shared/schema';
import {
	binaryKeyFor,
	extensionForMime,
	isDownloadable,
	isSettledForOutput,
	outputAssets,
	taskFailureHint,
} from '../shared/task';
import type { ApiContext, ApiResult } from '../transport/api';
import {
	accountFingerprint,
	apiCall,
	apiError,
	cancellableSleep,
	classifyError,
	createDownloadUrl,
	downloadFile,
	getModelDetailCached,
	pollAfterHintMs,
	retryAfterDelayMs,
	retryAfterSeconds,
	taskPath,
	uploadFile,
} from '../transport/api';

/** Internal signal thrown only when a sibling item already triggered fail-fast abort. */
export class SiblingAbortError extends Error {
	constructor() {
		super('Sibling item aborted after fail-fast error');
		this.name = 'SiblingAbortError';
	}
}
/** State shared by the items of one node execution. */
export interface RunContext {
	models: Map<string, Promise<IDataObject>>;
	aborted: boolean;
	failFast: boolean;
}

export function newRunContext(failFast = true): RunContext {
	return { models: new Map(), aborted: false, failFast };
}

export function getModelId(this: IExecuteFunctions, itemIndex: number): string {
	const value = this.getNodeParameter('model', itemIndex, '', { extractValue: true });
	const modelId = typeof value === 'string' ? value.trim() : '';
	if (!modelId) {
		throw new NodeOperationError(this.getNode(), 'Choose a model', { itemIndex });
	}
	return modelId;
}

export async function getModelDetail(
	this: IExecuteFunctions,
	modelId: string,
	run: RunContext,
	itemIndex: number,
): Promise<IDataObject> {
	let pending = run.models.get(modelId);
	if (!pending) {
		pending = getModelDetailCached.call(this, modelId, { itemIndex });
		run.models.set(modelId, pending);
		// A failed lookup must not stay cached for the next item.
		pending.catch(() => run.models.delete(modelId));
	}
	return await pending;
}

export function parseJsonObject(
	this: IExecuteFunctions,
	value: unknown,
	label: string,
	itemIndex: number,
): IDataObject {
	if (value === undefined || value === null || value === '') {
		return {};
	}
	let parsed: unknown = value;
	if (typeof value === 'string') {
		parsed = jsonParse(value, {
			errorMessage: `${label} is not valid JSON`,
		});
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new NodeOperationError(this.getNode(), `${label} must be a JSON object`, { itemIndex });
	}
	return parsed as IDataObject;
}

// -- Uploads -----------------------------------------------------------------

const UPLOAD_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const UPLOAD_CACHE_LIMIT = 500;

/**
 * Uploaded files are kept for a day. Reusing the URI when the same bytes are sent again means a
 * "Retry On Fail" resends the identical request, which SparkRay then recognises by its
 * Idempotency-Key instead of rejecting it as a different request.
 */
const uploadCache = new Map<string, { uri: string; at: number }>();

export async function uploadCached(
	this: IExecuteFunctions,
	data: Buffer,
	contentType: string,
	itemIndex: number,
): Promise<{ uri: string; digest: string }> {
	const digest = sha256Hex(data);
	const account = await accountFingerprint.call(this);
	const cacheKey = `${account}:${contentType}:${digest}`;
	const now = Date.now();
	const cached = uploadCache.get(cacheKey);
	if (cached && now - cached.at < UPLOAD_CACHE_TTL_MS) {
		return { uri: cached.uri, digest };
	}
	const { uri } = await uploadFile.call(this, data, contentType, itemIndex);
	if (uploadCache.size >= UPLOAD_CACHE_LIMIT) {
		const oldest = uploadCache.keys().next().value;
		if (oldest !== undefined) {
			uploadCache.delete(oldest);
		}
	}
	uploadCache.set(cacheKey, { uri, at: now });
	return { uri, digest };
}

export async function readBinary(
	this: IExecuteFunctions,
	itemIndex: number,
	propertyName: string,
	contentTypeOverride?: string,
): Promise<{ data: Buffer; contentType: string; fileName?: string }> {
	const meta = this.helpers.assertBinaryData(itemIndex, propertyName);
	const data = await this.helpers.getBinaryDataBuffer(itemIndex, propertyName);
	const contentType = contentTypeOverride?.trim()
		? contentTypeOverride.trim().toLowerCase()
		: normalizeContentType(meta.mimeType, meta.fileName);
	return { data, contentType, fileName: meta.fileName };
}

// -- Task input ---------------------------------------------------------------

export interface CollectedInput {
	input: IDataObject;
	/** The same input with uploaded files replaced by a hash of their bytes. */
	fingerprint: IDataObject;
}

interface MediaEntry {
	field?: string;
	source?: string;
	binaryProperty?: string;
	url?: string;
}

/** Prompt, file inputs, model parameters and the JSON box, merged into a task's `input`. */
export async function collectInput(
	this: IExecuteFunctions,
	itemIndex: number,
	schema: ModelSchema | undefined,
): Promise<CollectedInput> {
	const prompt = this.getNodeParameter('prompt', itemIndex, '') as string;

	const mapper = this.getNodeParameter(
		'modelParameters',
		itemIndex,
		null,
	) as ResourceMapperValue | null;
	const parameters: Record<string, unknown> = {};
	const removed = new Set(
		(mapper?.schema ?? []).filter((field) => field.removed === true).map((field) => field.id),
	);
	const known = schema?.properties;
	for (const [name, value] of Object.entries(mapper?.value ?? {})) {
		// Fields left over from a previously selected model are not this model's parameters.
		if (removed.has(name) || (known && !(name in known))) {
			continue;
		}
		parameters[name] = value;
	}

	const extra = parseJsonObject.call(
		this,
		this.getNodeParameter('additionalParameters', itemIndex, '{}'),
		'Additional Parameters (JSON)',
		itemIndex,
	);

	const collection = this.getNodeParameter('mediaInputs', itemIndex, {}) as IDataObject;
	const entries = (Array.isArray(collection.input) ? collection.input : []) as MediaEntry[];
	const listFields = new Set(
		mediaFields(schema)
			.filter((f) => f.multiple)
			.map((f) => f.name),
	);
	const media: Record<string, string[]> = {};
	const mediaPrints: Record<string, string[]> = {};
	for (const entry of entries) {
		const field = String(entry.field ?? '').trim();
		if (!field) {
			throw new NodeOperationError(this.getNode(), 'A media input has no field selected', {
				itemIndex,
			});
		}
		let value: string;
		let print: string;
		if (entry.source === 'url') {
			value = String(entry.url ?? '').trim();
			if (!value) {
				throw new NodeOperationError(this.getNode(), `The media input for '${field}' has no URL`, {
					itemIndex,
				});
			}
			print = value;
		} else {
			const property = String(entry.binaryProperty ?? 'data').trim() || 'data';
			const binary = await readBinary.call(this, itemIndex, property);
			const uploaded = await uploadCached.call(this, binary.data, binary.contentType, itemIndex);
			value = uploaded.uri;
			print = `sha256:${uploaded.digest}`;
		}
		(media[field] ??= []).push(value);
		(mediaPrints[field] ??= []).push(print);
	}

	const shape = (values: Record<string, string[]>): Record<string, string | string[]> => {
		const shaped: Record<string, string | string[]> = {};
		for (const [field, list] of Object.entries(values)) {
			if (listFields.has(field)) {
				shaped[field] = list;
			} else if (list.length === 1) {
				shaped[field] = list[0];
			} else {
				throw new NodeOperationError(
					this.getNode(),
					`'${field}' takes a single file, but ${list.length} media inputs target it`,
					{ itemIndex },
				);
			}
		}
		return shaped;
	};

	const input = buildInput({ schema, prompt, parameters, media: shape(media), extra });
	const fingerprint = buildInput({ schema, prompt, parameters, media: shape(mediaPrints), extra });

	const missing = missingRequiredMedia(schema, input);
	if (missing.length > 0) {
		throw new NodeOperationError(
			this.getNode(),
			`This model needs ${missing.map((field) => `'${field.name}'`).join(', ')}`,
			{
				itemIndex,
				description:
					'Add it under Media Inputs, from a binary field of the incoming item or from a URL.',
			},
		);
	}
	return { input, fingerprint };
}

// -- Price ------------------------------------------------------------------

/** The spend policy of a paid operation; refuses at once when no usable limit is set. */
export function spendPolicy(this: IExecuteFunctions, itemIndex: number): SpendPolicy {
	const policy: SpendPolicy = {
		allowAnyPrice: this.getNodeParameter('allowAnyPrice', itemIndex, false) === true,
		maxCostUsd: this.getNodeParameter('maxCost', itemIndex, DEFAULT_MAX_COST_USD),
	};
	const check = checkPolicy(policy);
	if (!check.ok) {
		throw spendRefusedError.call(this, check, itemIndex);
	}
	return policy;
}

function spendRefusedError(
	this: IExecuteFunctions,
	check: Extract<SpendCheck, { ok: false }>,
	itemIndex: number,
): NodeOperationError {
	const description =
		check.refusal === 'over_limit'
			? 'Raise "Max Cost per Item (USD)" to allow it, or change what drives the price (duration, resolution, number of outputs).'
			: check.refusal === 'no_limit'
				? 'Every paid run needs a limit, or an explicit "Allow Any Price".'
				: 'A usable quote is required before anything is created. Run the node again later.';
	const error = new NodeOperationError(this.getNode(), check.message, { itemIndex, description });
	error.context.spendRefusal = check.refusal;
	return error;
}

/**
 * Quote (free, creates nothing), then apply the spend guard. Any failure to get a usable price
 * blocks the spend. Returns the quote and the exact amount to send as `expectedCost`.
 */
export async function quoteAndCheck(
	this: IExecuteFunctions,
	itemIndex: number,
	modelId: string,
	input: IDataObject,
	policy: SpendPolicy,
	run?: RunContext,
): Promise<{ quote: IDataObject; expectedCost: string }> {
	const result = await apiCall.call(this, 'POST', '/api/v1/jobs/quote', {
		body: { model: modelId, input },
		capability: 'run_models',
	});
	if (!result.ok) {
		if (run?.failFast) {
			run.aborted = true;
		}
		const error = apiError(
			this,
			result,
			itemIndex,
			'The price could not be checked, so nothing was created or charged.',
		);
		error.context.spendRefusal = 'quote_failed';
		throw error;
	}
	const check = checkSpend(result.data, policy);
	if (!check.ok) {
		if (run?.failFast) {
			run.aborted = true;
		}
		throw spendRefusedError.call(this, check, itemIndex);
	}
	return { quote: result.data, expectedCost: check.expectedCost };
}

// -- Idempotency ----------------------------------------------------------------

/**
 * The Idempotency-Key of one paid create. A custom key (an option) wins; otherwise the key is
 * derived from the execution, node, run index, item index and the request itself, so n8n's
 * "Retry On Fail" and the node's own network retries reuse it, while a changed request, another
 * item, another loop pass or a new execution gets a new one.
 */
export function keyFor(
	this: IExecuteFunctions,
	itemIndex: number,
	request: unknown,
	customKey?: string,
): string {
	const custom = customKey?.trim();
	if (custom) {
		return custom;
	}
	let runIndex = 0;
	try {
		const proxyRunIndex = this.getWorkflowDataProxy(itemIndex).$thisRunIndex;
		runIndex = typeof proxyRunIndex === 'number' ? proxyRunIndex : 0;
	} catch {
		runIndex = 0;
	}
	const executionId = this.getExecutionId?.() ?? '';
	return idempotencyKey({
		// Without an execution ID two separate runs would share keys, and the second would get the
		// first run's task back. A per-call value keeps them apart in that (unexpected) case.
		executionId: executionId || `no-execution-${Date.now()}-${Math.random()}`,
		nodeId: this.getNode().id,
		runIndex,
		itemIndex,
		request,
	});
}

export function checkKeyLength(
	this: IExecuteFunctions,
	key: string,
	max: number,
	itemIndex: number,
): void {
	if (key.length > max) {
		throw new NodeOperationError(
			this.getNode(),
			`The Idempotency Key is ${key.length} characters; SparkRay accepts at most ${max} here`,
			{ itemIndex },
		);
	}
}

// -- Waiting ----------------------------------------------------------------------

/** When to stop waiting: the user's limit, or the task's own deadline plus a 60 s grace. */
export function waitDeadline(maxWaitSeconds: number, task: IDataObject, now = Date.now()): number {
	if (maxWaitSeconds > 0) {
		return now + maxWaitSeconds * 1000;
	}
	let deadlineAt = typeof task.deadlineAt === 'string' ? Date.parse(task.deadlineAt) : Number.NaN;
	if (!Number.isFinite(deadlineAt)) {
		const createdAt = typeof task.createdAt === 'string' ? Date.parse(task.createdAt) : Number.NaN;
		deadlineAt = (Number.isFinite(createdAt) ? createdAt : now) + TASK_LIFETIME_SECONDS * 1000;
	}
	return Math.max(deadlineAt, now) + DEADLINE_GRACE_SECONDS * 1000;
}

function stillRunningError(
	this: IExecuteFunctions,
	taskId: string,
	lastState: string,
	itemIndex: number,
	stopped: boolean,
): NodeOperationError {
	const error = new NodeOperationError(
		this.getNode(),
		stopped
			? `Stopped waiting for task ${taskId}`
			: `Task ${taskId} did not finish within the wait time`,
		{
			itemIndex,
			description: `The task keeps running on SparkRay${lastState ? ` (last state: ${lastState})` : ''} and is billed normally. Do not resubmit it: fetch the result later with Task > Get and task ID ${taskId}, or raise "Max Wait Time".`,
		},
	);
	error.context.taskId = taskId;
	error.context.waitTimeout = true;
	return error;
}

export interface PollDelayParams {
	attempt: number;
	elapsedMs: number;
	intervalMs?: number;
	maxIntervalMs?: number;
	random?: () => number;
}

/**
 * Compute the next polling sleep duration with +/-25% jitter applied after capping so the cap
 * never flattens jitter to a constant. Default curve stays snappy (<= 5 s) for the first 15 s,
 * steps up to 12 s (15-60 s), and caps at 20 s beyond 60 s; custom intervals are respected.
 */
export function pollDelayMs(params: PollDelayParams): number {
	const rand = params.random ?? Math.random;
	let initial: number;
	let cap: number;
	if (params.intervalMs !== undefined && params.intervalMs > 0) {
		initial = params.intervalMs;
		cap =
			params.maxIntervalMs !== undefined && params.maxIntervalMs > 0
				? Math.max(initial, params.maxIntervalMs)
				: initial;
	} else {
		initial = POLL_INITIAL_MS;
		if (params.maxIntervalMs !== undefined && params.maxIntervalMs > 0) {
			cap = params.maxIntervalMs;
		} else if (params.elapsedMs < POLL_FAST_WINDOW_MS) {
			cap = POLL_FAST_CAP_MS;
		} else if (params.elapsedMs < POLL_MID_WINDOW_MS) {
			cap = POLL_MID_CAP_MS;
		} else {
			cap = POLL_MAX_MS;
		}
	}
	const base = Math.min(initial * POLL_FACTOR ** params.attempt, cap);
	return Math.max(1, Math.round(base * (0.75 + rand() * 0.5)));
}

export interface WaitForTaskOptions {
	intervalMs?: number;
	maxIntervalMs?: number;
	random?: () => number;
	now?: () => number;
	sleepFn?: (context: ApiContext, ms: number) => Promise<boolean>;
	run?: RunContext;
}

/**
 * Poll GET /v1/tasks/{id} without inner retry amplification: start snappy (2 s -> 3 s -> 4.5 s
 * for the first 15 s), progressively back off up to 20 s with jitter, honor server
 * `X-SparkRay-Poll-After-Ms` hints, and strictly honor `Retry-After` (with positive jitter) on
 * 429/503 responses.
 */
export async function waitForTask(
	this: IExecuteFunctions,
	taskId: string,
	deadlineMs: number,
	itemIndex: number,
	options: WaitForTaskOptions = {},
): Promise<IDataObject> {
	const random = options.random ?? Math.random;
	const now = options.now ?? Date.now;
	const sleepFn = options.sleepFn ?? cancellableSleep;
	const startedAt = now();
	let attempt = 0;
	let consecutiveErrors = 0;
	let lastState = '';

	for (;;) {
		if (options.run?.aborted) {
			throw new SiblingAbortError();
		}
		const result: ApiResult = await apiCall.call(this, 'GET', taskPath(taskId), {
			retry: 'none',
			capability: 'read_tasks',
		});
		const currentNow = now();
		const elapsedMs = Math.max(0, currentNow - startedAt);
		let delayMs: number;

		if (result.ok) {
			consecutiveErrors = 0;
			lastState = typeof result.data.state === 'string' ? result.data.state : lastState;
			if (isSettledForOutput(result.data)) {
				return result.data;
			}
			const hasCustomPoll =
				(options.intervalMs !== undefined && options.intervalMs > 0) ||
				(options.maxIntervalMs !== undefined && options.maxIntervalMs > 0);
			const hintMs = hasCustomPoll ? undefined : pollAfterHintMs(result.headers);
			if (hintMs !== undefined) {
				// Apply positive jitter (+0..15%) so clients do not resynchronize on server hints.
				delayMs = Math.max(1, Math.round(hintMs * (1 + random() * 0.15)));
			} else {
				delayMs = pollDelayMs({
					attempt,
					elapsedMs,
					intervalMs: options.intervalMs,
					maxIntervalMs: options.maxIntervalMs,
					random,
				});
			}
			attempt += 1;
		} else {
			const kind = classifyError(result);
			const transient =
				kind === 'network' ||
				kind === 'rate_limited' ||
				kind === 'unavailable' ||
				kind === 'server_error' ||
				kind === 'pricing_unavailable';
			if (!transient) {
				const error = apiError(this, result, itemIndex);
				error.context.taskId = taskId;
				throw error;
			}
			consecutiveErrors += 1;
			const basePoll = pollDelayMs({
				attempt,
				elapsedMs,
				intervalMs: options.intervalMs,
				maxIntervalMs: options.maxIntervalMs,
				random,
			});
			const errInitial =
				options.intervalMs !== undefined && options.intervalMs > 0
					? options.intervalMs
					: POLL_INITIAL_MS;
			const errBase = Math.min(POLL_ERROR_MAX_MS, errInitial * 2 ** (consecutiveErrors - 1));
			const errDelay = Math.max(1, Math.round(errBase * (0.75 + random() * 0.5)));
			const retryAfter = retryAfterSeconds(result.headers, currentNow);
			const retryDelay = retryAfter !== undefined ? retryAfterDelayMs(retryAfter, random) : 0;
			delayMs = Math.max(basePoll, errDelay, retryDelay);
		}

		if (currentNow + delayMs > deadlineMs) {
			throw stillRunningError.call(this, taskId, lastState, itemIndex, false);
		}
		if (!(await sleepFn(this, delayMs))) {
			throw stillRunningError.call(this, taskId, lastState, itemIndex, true);
		}
	}
}

/** A failed, expired or canceled task, with its code, message, settled flag and cost. */
export function taskFailedError(
	this: IExecuteFunctions,
	task: IDataObject,
	itemIndex: number,
): NodeOperationError {
	const code =
		typeof task.errorCode === 'string' && task.errorCode ? task.errorCode : String(task.state);
	const message =
		typeof task.errorMessage === 'string' && task.errorMessage
			? task.errorMessage
			: `the task ended as ${String(task.state)}`;
	const cost =
		task.cost !== undefined && task.cost !== null
			? ` ${task.settled === true ? 'Final charge' : 'Currently reserved'}: ${formatUsd(task.cost)}.`
			: '';
	const error = new NodeOperationError(this.getNode(), `${code}: ${message}`, {
		itemIndex,
		description: `${taskFailureHint(task.errorCode)}${cost} Task ID: ${String(task.taskId ?? '')}.`,
	});
	Object.assign(error.context, {
		taskId: task.taskId,
		state: task.state,
		errorCode: task.errorCode ?? null,
		errorMessage: task.errorMessage ?? null,
		settled: task.settled ?? null,
		cost: task.cost ?? null,
	});
	return error;
}

/**
 * Download every output file into n8n binary fields: data, data_1, data_2... An entry's own link
 * is tried first; when it is missing or has expired, a fresh one is requested by output key.
 */
export async function downloadOutputs(
	this: IExecuteFunctions,
	task: IDataObject,
	binaryBase: string,
	itemIndex: number,
): Promise<IBinaryKeyData> {
	const binary: IBinaryKeyData = {};
	if (!isDownloadable(task)) {
		return binary;
	}
	const taskId = String(task.taskId ?? '');
	let index = 0;
	for (const asset of outputAssets(task)) {
		if (asset.pending === true || asset.unavailable === true) {
			continue;
		}
		const key = typeof asset.key === 'string' ? asset.key : '';
		let result =
			typeof asset.url === 'string' && asset.url
				? await downloadFile.call(this, asset.url)
				: undefined;
		if ((!result || !('data' in result)) && key && taskId) {
			result = await downloadFile.call(
				this,
				await createDownloadUrl.call(this, taskId, key, itemIndex),
			);
		}
		if (!result) {
			continue;
		}
		if (!('data' in result)) {
			const error = new NodeOperationError(
				this.getNode(),
				result.status
					? `Downloading the result failed with HTTP ${result.status}`
					: `Downloading the result failed: ${result.error ?? 'network error'}`,
				{
					itemIndex,
					description: `Result links are short-lived. Run Task > Download Output with task ID ${taskId} to fetch the files again.`,
				},
			);
			error.context.taskId = taskId;
			throw error;
		}
		const mime =
			(typeof asset.mime === 'string' && asset.mime) ||
			result.contentType.split(';')[0] ||
			'application/octet-stream';
		const fileName = `${taskId || 'output'}${index > 0 ? `-${index}` : ''}.${extensionForMime(mime)}`;
		binary[binaryKeyFor(binaryBase, index)] = await this.helpers.prepareBinaryData(
			result.data,
			fileName,
			mime,
		);
		index += 1;
	}
	return binary;
}

export function describeCost(task: IDataObject, estimatedCost: unknown): string {
	if (task.cost !== undefined && task.cost !== null) {
		return `${task.settled ? 'Charged' : 'Held'} ${formatUsd(task.cost)}`;
	}
	return `Estimated ${formatUsd(estimatedCost)}`;
}
