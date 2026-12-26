import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeOperationError, sleep } from 'n8n-workflow';

import {
	CREDENTIAL_NAME,
	DEFAULT_BASE_URL,
	POLL_HINT_MAX_MS,
	USER_AGENT,
} from '../shared/constants';
import { sha256Hex } from '../shared/idempotency';
import { catalogListCache, modelDetailCache } from './cache';

export type ApiContext = IExecuteFunctions | ILoadOptionsFunctions;

/** Automatic retries after the first attempt (CONTRACT: bounded, default 2). */
export const MAX_RETRIES = 2;
const BACKOFF_BASE_MS = 500;
const BACKOFF_CAP_MS = 8000;
/** A Retry-After longer than this is surfaced as an error instead of slept through. */
const MAX_RETRY_AFTER_SECONDS = 60;
const TRANSIENT_HTTP = new Set([500, 502, 503, 504]);

const REQUEST_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 600_000;
const DOWNLOAD_TIMEOUT_MS = 900_000;
const CHAT_TIMEOUT_MS = 600_000;

/**
 * Which failures are resent automatically.
 * - `safe`: network errors, 429 and 500/502/503/504. For reads, quotes, the idempotent purge, and
 *   creates that carry an Idempotency-Key (every resend reuses the same key).
 * - `rateLimit`: only a 429 rate limit. For calls the API does not deduplicate (chat completions),
 *   where any other resend could be a second paid request.
 * - `none`: never.
 * 402, 403, 404, 409 and other 4xx are never resent, and neither is "too many active tasks".
 */
export type RetryPolicy = 'safe' | 'rateLimit' | 'none';

export interface ApiCallOptions {
	qs?: IDataObject;
	body?: IDataObject;
	headers?: IDataObject;
	timeoutMs?: number;
	/** Default `safe`. */
	retry?: RetryPolicy;
	/** The key permission this route needs, named in the error when the key lacks it. */
	capability?: string;
}

/**
 * One answer from either dialect: the `/api/v1` envelope ({code,msg,data,request_id}) or the
 * `/v1` bare body with {error:{message,type,code}} on failure.
 */
export interface ApiResult {
	ok: boolean;
	status: number;
	/** Numeric business code of the envelope dialect (200, 40201, 40901...). */
	code?: number;
	/** String code of the `/v1` dialect (invalid_api_key, task_creation_failed...). */
	errorCode?: string;
	/** Error type of the `/v1` dialect (authentication_error, api_error...). */
	errorType?: string;
	/** Machine reason of the envelope dialect (`data.reason`). */
	reason?: string;
	message: string;
	requestId: string;
	/** Envelope `data`, or the whole bare body. */
	data: IDataObject;
	headers: IDataObject;
	capability?: string;
	/** Set when no HTTP answer arrived at all. */
	networkError?: string;
}

interface FullResponse {
	statusCode: number;
	headers: IDataObject;
	body: unknown;
}

function isObject(value: unknown): value is IDataObject {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function cancelSignal(context: ApiContext): AbortSignal | undefined {
	if (
		'getExecutionCancelSignal' in context &&
		typeof context.getExecutionCancelSignal === 'function'
	) {
		return context.getExecutionCancelSignal();
	}
	return undefined;
}

/**
 * Sleep in one-second slices so a stopped execution notices within a second.
 * Returns false when the execution was stopped while waiting.
 */
export async function cancellableSleep(context: ApiContext, ms: number): Promise<boolean> {
	const signal = cancelSignal(context);
	let remaining = Math.max(0, ms);
	while (remaining > 0) {
		if (signal?.aborted) {
			return false;
		}
		const step = Math.min(1000, remaining);
		await sleep(step);
		remaining -= step;
	}
	return !signal?.aborted;
}

/** Exponential backoff with jitter: base 0.5 s, doubling, capped at 8 s. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
	const exponential = Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_CAP_MS);
	return Math.round(exponential * (0.5 + random() * 0.5));
}

function headerValue(headers: IDataObject, name: string): string {
	const wanted = name.toLowerCase();
	let raw = headers[wanted];
	if (raw === undefined) {
		for (const [key, value] of Object.entries(headers)) {
			if (key.toLowerCase() === wanted) {
				raw = value;
				break;
			}
		}
	}
	if (Array.isArray(raw)) {
		return raw.map(String).join(', ');
	}
	return typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '';
}

const MAX_PARSED_RETRY_AFTER_SECONDS = 86_400;

/** Retry-After in seconds (delta-seconds or an HTTP date), or undefined when absent / unreadable. */
export function retryAfterSeconds(headers: IDataObject, now = Date.now()): number | undefined {
	const raw = headerValue(headers, 'retry-after').trim();
	if (!raw) {
		return undefined;
	}
	if (/^\d+(?:\.\d+)?$/.test(raw)) {
		const parsed = Number(raw);
		if (!Number.isFinite(parsed)) {
			return MAX_PARSED_RETRY_AFTER_SECONDS;
		}
		return Math.min(Math.max(0, parsed), MAX_PARSED_RETRY_AFTER_SECONDS);
	}
	const at = Date.parse(raw);
	return Number.isFinite(at)
		? Math.min(Math.max(0, Math.ceil((at - now) / 1000)), MAX_PARSED_RETRY_AFTER_SECONDS)
		: undefined;
}

/**
 * Convert Retry-After seconds into milliseconds with positive jitter (+0..20%),
 * guaranteeing we never retry earlier than the server requested while breaking herd alignment.
 */
export function retryAfterDelayMs(seconds: number, random: () => number = Math.random): number {
	const clamped = Number.isFinite(seconds)
		? Math.min(Math.max(0, seconds), MAX_PARSED_RETRY_AFTER_SECONDS)
		: MAX_PARSED_RETRY_AFTER_SECONDS;
	const baseMs = clamped * 1000;
	if (baseMs === 0) {
		return 0;
	}
	return Math.round(baseMs * (1 + random() * 0.2));
}

/**
 * Parse the server's adaptive poll hint header `X-SparkRay-Poll-After-Ms`, clamped to a safe ceiling.
 */
export function pollAfterHintMs(headers: IDataObject): number | undefined {
	const raw = headerValue(headers, 'x-sparkray-poll-after-ms').trim();
	if (!raw || !/^\d+(?:\.\d+)?$/.test(raw)) {
		return undefined;
	}
	const parsed = Number(raw);
	if (!Number.isFinite(parsed)) {
		return POLL_HINT_MAX_MS;
	}
	if (parsed <= 0) {
		return undefined;
	}
	return Math.min(Math.round(parsed), POLL_HINT_MAX_MS);
}

export async function resolveBaseUrl(this: ApiContext): Promise<string> {
	const credentials = await this.getCredentials(CREDENTIAL_NAME);
	const configured = typeof credentials.baseUrl === 'string' ? credentials.baseUrl.trim() : '';
	return (configured || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

/**
 * Stable SHA-256 scope key (`sha256(baseUrl + ":" + apiKey)`) used to isolate process-level
 * catalog and model-detail caches across different credentials on the same n8n instance.
 */
export async function credentialScopeKey(this: ApiContext): Promise<string> {
	const credentials = await this.getCredentials(CREDENTIAL_NAME);
	const base = await resolveBaseUrl.call(this);
	return sha256Hex(`${base}:${String(credentials.apiKey ?? '')}`);
}

/**
 * A short, non-reversible fingerprint of the account behind the credential, used only to keep
 * cached uploads from being shared between two credentials in the same n8n process.
 */
export async function accountFingerprint(this: ApiContext): Promise<string> {
	return (await credentialScopeKey.call(this)).slice(0, 32);
}

// -- Error classification -------------------------------------------------------------------

export type ErrorKind =
	| 'invalid_key'
	| 'permission'
	| 'model_not_allowed'
	| 'ip_not_allowed'
	| 'insufficient_balance'
	| 'spend_cap'
	| 'price_changed'
	| 'idempotency_conflict'
	| 'conflict'
	| 'too_many_active_tasks'
	| 'rate_limited'
	| 'pricing_unavailable'
	| 'unavailable'
	| 'not_found'
	| 'gone'
	| 'too_large'
	| 'unsupported_parameter'
	| 'bad_request'
	| 'server_error'
	| 'network'
	| 'unknown';

/**
 * What a failed call means. Business codes and `/v1` codes come first; for `POST /v1/tasks`,
 * which only keeps the HTTP status, the stable English messages refine the class.
 */
export function classifyError(result: ApiResult): ErrorKind {
	if (result.networkError !== undefined) {
		return 'network';
	}
	const message = result.message.toLowerCase();
	switch (result.code) {
		case 40004:
			return 'unsupported_parameter';
		case 40201:
			return 'insufficient_balance';
		case 40202:
			return 'spend_cap';
		case 40301:
			return 'model_not_allowed';
		case 40302:
			return 'ip_not_allowed';
		case 40901:
			return 'price_changed';
		case 42901:
			return 'too_many_active_tasks';
	}
	switch (result.errorCode) {
		case 'invalid_api_key':
			return 'invalid_key';
		case 'spend_cap_exceeded':
			return 'spend_cap';
		case 'rate_limit_exceeded':
			return 'rate_limited';
		case 'model_not_found':
		case 'not_found':
			return 'not_found';
	}
	const status = result.status;
	if (status === 401) {
		return 'invalid_key';
	}
	if (status === 402) {
		return message.includes('spend cap') ? 'spend_cap' : 'insufficient_balance';
	}
	if (status === 403) {
		if (message.includes('model not allowed')) {
			return 'model_not_allowed';
		}
		return 'permission';
	}
	if (status === 404) {
		return 'not_found';
	}
	if (status === 409) {
		if (message.includes('review the updated price')) {
			return 'price_changed';
		}
		if (message.includes('new idempotency key') || message.includes('idempotency')) {
			return 'idempotency_conflict';
		}
		return 'conflict';
	}
	if (status === 410) {
		return 'gone';
	}
	if (status === 413) {
		return 'too_large';
	}
	if (status === 429) {
		return message.includes('too many active tasks') ? 'too_many_active_tasks' : 'rate_limited';
	}
	if (status === 503) {
		return message.includes('pricing is temporarily unavailable')
			? 'pricing_unavailable'
			: 'unavailable';
	}
	if (status === 502 || status === 504) {
		return 'unavailable';
	}
	if (status >= 500) {
		return 'server_error';
	}
	if (status === 400) {
		return 'bad_request';
	}
	return 'unknown';
}

const CONSOLE_KEYS = 'https://sparkray.ai/console/keys';

/** What to do about each class of failure. Never suggests adding funds for a permission problem. */
export function recoveryHint(kind: ErrorKind, capability?: string): string {
	switch (kind) {
		case 'invalid_key':
			return `The API key was rejected: it is missing, mistyped, revoked or expired, or the account is inactive. Check the key in the SparkRay credential; keys are managed at ${CONSOLE_KEYS}.`;
		case 'permission':
			return capability
				? `This API key lacks the ${capability} permission (or the request came from an IP address the key does not allow). Enable it for the key at ${CONSOLE_KEYS}.`
				: `This API key is not allowed to do this, or the request came from an IP address the key does not allow. Check the key's permissions at ${CONSOLE_KEYS}.`;
		case 'model_not_allowed':
			return `This API key is not allowed to use this model. Allow the model for the key at ${CONSOLE_KEYS}, or pick another model.`;
		case 'ip_not_allowed':
			return `This API key does not accept requests from the IP address of this n8n instance. Update the key's IP allowlist at ${CONSOLE_KEYS}.`;
		case 'insufficient_balance':
			return 'The account balance is too low for this request. Add funds in the SparkRay console, then run the node again. Nothing was created.';
		case 'spend_cap':
			return 'A spend cap of this key or workspace is reached. Raise the cap in the SparkRay console or wait for the period to reset. Nothing was created.';
		case 'price_changed':
			return 'The price went up after the quote, so SparkRay refused to create the task and nothing was charged. The node never resubmits at a higher price: get a new quote, check it, and run the node again.';
		case 'idempotency_conflict':
			return 'This Idempotency-Key was already used for a different request (for example a changed input or price). Nothing new was created. A changed request needs a new key: run the workflow again as a new execution, or change the custom Idempotency Key.';
		case 'conflict':
			return 'The request conflicts with the current state of the task. Nothing new was created.';
		case 'too_many_active_tasks':
			return 'Too many tasks of this account are running. This clears only when a running task finishes; run the node again later.';
		case 'rate_limited':
			return 'Too many requests. Wait a moment and run the node again.';
		case 'pricing_unavailable':
			return 'Pricing is temporarily unavailable, so nothing was created. Run the node again shortly.';
		case 'unavailable':
			return 'SparkRay or this model is temporarily unavailable. Run the node again shortly.';
		case 'not_found':
			return 'Not found. A task is only visible to the API key that created it.';
		case 'gone':
			return 'The output is no longer available: it was deleted or its retention period ended.';
		case 'too_large':
			return 'The file is larger than SparkRay accepts for this upload.';
		case 'unsupported_parameter':
			return 'No deployment serves this parameter combination. Change the parameter named in the message, or pick another model.';
		case 'bad_request':
			return 'SparkRay rejected the request parameters. The message names the problem.';
		case 'server_error':
			return 'SparkRay answered with a server error. Run the node again shortly.';
		case 'network':
			return 'No answer arrived from SparkRay. A proxy or firewall between n8n and the API may be blocking it.';
		default:
			return '';
	}
}

// -- Calls -------------------------------------------------------------------------------------

function parseBody(body: unknown): unknown {
	if (Buffer.isBuffer(body)) {
		body = body.toString('utf8');
	}
	if (typeof body === 'string') {
		try {
			return JSON.parse(body);
		} catch {
			return undefined;
		}
	}
	return body;
}

/** Read one HTTP answer of either dialect into an ApiResult. */
export function readResponse(
	path: string,
	status: number,
	headers: IDataObject,
	rawBody: unknown,
	capability?: string,
): ApiResult {
	const body = parseBody(rawBody);
	const object = isObject(body) ? body : undefined;
	const errorObject = object && isObject(object.error) ? object.error : undefined;
	const envelope =
		object && typeof object.code === 'number' && !errorObject ? object : undefined;
	const bareSurface = path.startsWith('/v1/');
	const success2xx = status >= 200 && status < 300;
	const ok = bareSurface
		? success2xx && object !== undefined && !errorObject
		: success2xx && envelope !== undefined && envelope.code === 200;

	let message = '';
	if (!ok) {
		if (errorObject && typeof errorObject.message === 'string') {
			message = errorObject.message;
		} else if (envelope && typeof envelope.msg === 'string') {
			message = envelope.msg;
		}
		if (!message) {
			message = object
				? `SparkRay request failed with HTTP ${status}`
				: `SparkRay answered HTTP ${status} with a body that is not JSON; a proxy between n8n and the API may be intercepting the request`;
		}
	}
	const envelopeData = envelope && isObject(envelope.data) ? envelope.data : undefined;
	const reason =
		envelopeData && typeof envelopeData.reason === 'string' ? envelopeData.reason : undefined;
	const requestId =
		(envelope && typeof envelope.request_id === 'string' && envelope.request_id) ||
		headerValue(headers, 'x-sparkray-request-id') ||
		headerValue(headers, 'x-request-id');

	return {
		ok,
		status,
		code: envelope ? (envelope.code as number) : undefined,
		errorCode:
			errorObject && typeof errorObject.code === 'string' ? errorObject.code : undefined,
		errorType:
			errorObject && typeof errorObject.type === 'string' ? errorObject.type : undefined,
		reason: ok ? undefined : reason,
		message,
		requestId,
		data: envelope ? (envelopeData ?? {}) : (object ?? {}),
		headers,
		capability,
	};
}

/** Whether this failure may be resent under the given policy. */
export function isRetryable(result: ApiResult, policy: RetryPolicy): boolean {
	if (policy === 'none' || result.ok) {
		return false;
	}
	const kind = classifyError(result);
	if (kind === 'too_many_active_tasks') {
		return false;
	}
	if (policy === 'rateLimit') {
		return kind === 'rate_limited';
	}
	return kind === 'network' || result.status === 429 || TRANSIENT_HTTP.has(result.status);
}

/**
 * Call the API. HTTP and business failures come back as { ok: false }; nothing throws except a
 * stopped execution. Transient failures are resent per the retry policy, with the same headers
 * (so the same Idempotency-Key) every time.
 */
export async function apiCall(
	this: ApiContext,
	method: IHttpRequestMethods,
	path: string,
	options: ApiCallOptions = {},
): Promise<ApiResult> {
	const base = await resolveBaseUrl.call(this);
	const policy = options.retry ?? 'safe';
	const signal = cancelSignal(this);

	for (let attempt = 0; ; attempt++) {
		const request: IHttpRequestOptions = {
			method,
			url: `${base}${path}`,
			qs: options.qs,
			headers: { Accept: 'application/json', 'User-Agent': USER_AGENT, ...options.headers },
			json: true,
			returnFullResponse: true,
			ignoreHttpStatusErrors: true,
			timeout: options.timeoutMs ?? REQUEST_TIMEOUT_MS,
		};
		if (options.body !== undefined) {
			request.body = options.body;
		}
		if (signal) {
			request.abortSignal = signal;
		}

		let result: ApiResult;
		try {
			const response = (
				path === '/console/v1/catalog/prompt-enhance'
					? await this.helpers.httpRequest(request)
					: await this.helpers.httpRequestWithAuthentication.call(this, CREDENTIAL_NAME, request)
			) as FullResponse;
			result = readResponse(
				path,
				Number(response.statusCode) || 0,
				isObject(response.headers) ? response.headers : {},
				response.body,
				options.capability,
			);
		} catch (error) {
			result = {
				ok: false,
				status: 0,
				message: 'Could not reach SparkRay',
				requestId: '',
				data: {},
				headers: {},
				capability: options.capability,
				networkError: error instanceof Error ? error.message : String(error),
			};
		}

		if (attempt < MAX_RETRIES && !signal?.aborted && isRetryable(result, policy)) {
			const after = retryAfterSeconds(result.headers);
			if (after === undefined || after <= MAX_RETRY_AFTER_SECONDS) {
				const delay = after !== undefined ? retryAfterDelayMs(after) : backoffMs(attempt);
				if (await cancellableSleep(this, delay)) {
					continue;
				}
			}
		}
		return result;
	}
}

/** Turn a failed call into the error n8n shows, with what to do about it and every identifier. */
export function apiError(
	context: ApiContext,
	result: ApiResult,
	itemIndex?: number,
	extraDescription?: string,
): NodeApiError {
	const kind = classifyError(result);
	const parts = [extraDescription ?? '', recoveryHint(kind, result.capability)];
	const codeText = [
		result.code !== undefined ? `code ${result.code}` : '',
		result.errorCode ?? '',
		result.reason ?? '',
	]
		.filter(Boolean)
		.join(', ');
	parts.push(
		result.networkError !== undefined
			? `Network error: ${result.networkError}.`
			: `HTTP ${result.status}${codeText ? ` (${codeText})` : ''}.`,
	);
	if (result.requestId) {
		parts.push(`Request ID: ${result.requestId}.`);
	}
	const error = new NodeApiError(
		context.getNode(),
		{
			message: result.message,
			code: result.code ?? result.errorCode ?? null,
			request_id: result.requestId,
		} as JsonObject,
		{
			message: result.message,
			description: parts.filter(Boolean).join(' '),
			httpCode: result.status ? String(result.status) : undefined,
			itemIndex,
		},
	);
	Object.assign(error.context, {
		sparkrayErrorKind: kind,
		httpStatus: result.status,
		sparkrayCode: result.code,
		errorCode: result.errorCode,
		errorType: result.errorType,
		reason: result.reason,
		requestId: result.requestId,
	});
	return error;
}

/** Like apiCall, but returns the data and throws a descriptive error on failure. */
export async function apiRequest(
	this: ApiContext,
	method: IHttpRequestMethods,
	path: string,
	options: ApiCallOptions = {},
	itemIndex?: number,
): Promise<IDataObject> {
	const result = await apiCall.call(this, method, path, options);
	if (!result.ok) {
		throw apiError(this, result, itemIndex);
	}
	return result.data;
}

export function modelPath(modelId: string): string {
	return `/api/v1/models/${modelId
		.split('/')
		.map((segment) => encodeURIComponent(segment))
		.join('/')}`;
}

/**
 * Fetch GET /api/v1/models through the bounded 5-minute process-level singleflight cache,
 * strictly isolated by `sha256(baseUrl + ":" + apiKey)`.
 */
export async function getCatalogCached(
	this: ApiContext,
	qs: IDataObject = {},
	itemIndex?: number,
): Promise<IDataObject> {
	const scope = await credentialScopeKey.call(this);
	const modality = typeof qs.modality === 'string' ? qs.modality : '';
	const search = typeof qs.search === 'string' ? qs.search : '';
	const cacheKey = `${scope}:catalog:${modality}:${search}`;
	return await catalogListCache.getOrLoad(
		cacheKey,
		async () => await apiRequest.call(this, 'GET', '/api/v1/models', { qs }, itemIndex),
	);
}

/**
 * Fetch GET /api/v1/models/{id} through the bounded 10-minute process-level singleflight cache,
 * strictly isolated by `sha256(baseUrl + ":" + apiKey)`. Failed lookups are never cached.
 */
export async function getModelDetailCached(
	this: ApiContext,
	modelId: string,
	options: { retry?: RetryPolicy; itemIndex?: number } = {},
): Promise<IDataObject> {
	const scope = await credentialScopeKey.call(this);
	const cacheKey = `${scope}:model:${modelId}`;
	return await modelDetailCache.getOrLoad(
		cacheKey,
		async () =>
			await apiRequest.call(
				this,
				'GET',
				modelPath(modelId),
				options.retry ? { retry: options.retry } : {},
				options.itemIndex,
			),
	);
}

export function taskPath(taskId: string, suffix = ''): string {
	return `/v1/tasks/${encodeURIComponent(taskId)}${suffix}`;
}

// -- Files ------------------------------------------------------------------

/** PUT the bytes to a signed storage URL. No API key: the URL is its own credential. */
async function putToSignedUrl(
	this: IExecuteFunctions,
	method: IHttpRequestMethods,
	url: string,
	headers: IDataObject,
	data: Buffer,
): Promise<number> {
	try {
		const response = (await this.helpers.httpRequest({
			method,
			url,
			body: data,
			headers,
			json: false,
			returnFullResponse: true,
			ignoreHttpStatusErrors: true,
			timeout: UPLOAD_TIMEOUT_MS,
		})) as FullResponse;
		return Number(response.statusCode) || 0;
	} catch {
		return 0;
	}
}

/**
 * Upload ticket, PUT and commit. Returns the sparkray:// URI that goes into a task's input.
 * A PUT that fails on the network or with a 5xx restarts the whole ticket flow once; the ticket
 * request itself is not resent.
 */
export async function uploadFile(
	this: IExecuteFunctions,
	data: Buffer,
	contentType: string,
	itemIndex?: number,
): Promise<{ uri: string; fileId: string }> {
	for (let round = 0; ; round++) {
		const ticket = await apiRequest.call(
			this,
			'POST',
			'/api/v1/common/upload-url',
			{ body: { contentType, bytes: data.length }, retry: 'none', capability: 'run_models' },
			itemIndex,
		);
		const maxBytes = typeof ticket.maxBytes === 'number' ? ticket.maxBytes : undefined;
		if (maxBytes !== undefined && data.length > maxBytes) {
			throw new NodeOperationError(
				this.getNode(),
				`The file is ${data.length} bytes, but SparkRay accepts at most ${maxBytes} bytes for ${contentType}`,
				{ itemIndex },
			);
		}
		const uploadUrl = typeof ticket.uploadUrl === 'string' ? ticket.uploadUrl : '';
		const fileId = typeof ticket.fileId === 'string' ? ticket.fileId : '';
		if (!uploadUrl || !fileId) {
			throw new NodeOperationError(
				this.getNode(),
				'SparkRay returned an incomplete upload ticket',
				{ itemIndex },
			);
		}
		// Every ticket header goes out exactly as received: they are part of the signature.
		const putHeaders: IDataObject = {};
		if (isObject(ticket.headers)) {
			for (const [name, value] of Object.entries(ticket.headers)) {
				putHeaders[name] = String(value);
			}
		}
		const method = (
			typeof ticket.method === 'string' ? ticket.method.toUpperCase() : 'PUT'
		) as IHttpRequestMethods;
		const status = await putToSignedUrl.call(this, method, uploadUrl, putHeaders, data);
		if (status < 200 || status >= 300) {
			if (round === 0 && (status === 0 || status >= 500)) {
				continue;
			}
			throw new NodeOperationError(
				this.getNode(),
				status
					? `Uploading the file failed with HTTP ${status}`
					: 'Uploading the file failed on the network',
				{ itemIndex, description: 'Run the node again to upload it with a new ticket.' },
			);
		}
		const committed = await apiRequest.call(
			this,
			'POST',
			`/api/v1/files/${encodeURIComponent(fileId)}/commit`,
			{ capability: 'run_models' },
			itemIndex,
		);
		const uri = typeof committed.uri === 'string' ? committed.uri : '';
		if (!uri) {
			throw new NodeOperationError(
				this.getNode(),
				'The upload was committed but no file URI came back',
				{ itemIndex },
			);
		}
		return { uri, fileId };
	}
}

/** A fresh short-lived link for one task output. Never store or log it. */
export async function createDownloadUrl(
	this: IExecuteFunctions,
	taskId: string,
	key: string,
	itemIndex?: number,
): Promise<string> {
	const body: IDataObject = { taskId };
	if (key) {
		body.key = key;
	}
	const data = await apiRequest.call(
		this,
		'POST',
		'/api/v1/common/download-url',
		{ body, capability: 'read_tasks' },
		itemIndex,
	);
	const url = typeof data.url === 'string' ? data.url : '';
	if (!url) {
		throw new NodeOperationError(this.getNode(), 'SparkRay returned no download link', {
			itemIndex,
		});
	}
	return url;
}

export interface Downloaded {
	data: Buffer;
	contentType: string;
}

/**
 * Fetch an output file. The signed URL is the credential; no API key is attached. Returns the
 * final HTTP status on failure so the caller can fetch a fresh link.
 */
export async function downloadFile(
	this: IExecuteFunctions,
	url: string,
): Promise<Downloaded | { status: number; error?: string }> {
	let lastStatus = 0;
	let lastFailure: string | undefined;
	for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
		let response: FullResponse | undefined;
		try {
			response = (await this.helpers.httpRequest({
				method: 'GET',
				url,
				encoding: 'arraybuffer',
				json: false,
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
				timeout: DOWNLOAD_TIMEOUT_MS,
			})) as FullResponse;
		} catch (error) {
			lastFailure = error instanceof Error ? error.message : String(error);
		}
		if (response) {
			lastStatus = Number(response.statusCode) || 0;
			const headers = isObject(response.headers) ? response.headers : {};
			if (lastStatus >= 200 && lastStatus < 300) {
				const body = response.body;
				const data = Buffer.isBuffer(body)
					? body
					: body instanceof ArrayBuffer
						? Buffer.from(body)
						: typeof body === 'string'
							? Buffer.from(body)
							: Buffer.from(body as Uint8Array);
				return { data, contentType: headerValue(headers, 'content-type') };
			}
			if (lastStatus !== 429 && !TRANSIENT_HTTP.has(lastStatus)) {
				break;
			}
			if (attempt < MAX_RETRIES) {
				const after = retryAfterSeconds(headers);
				if (after !== undefined && after > MAX_RETRY_AFTER_SECONDS) {
					break;
				}
				const delay = after !== undefined ? retryAfterDelayMs(after) : backoffMs(attempt);
				if (!(await cancellableSleep(this, delay))) {
					break;
				}
				continue;
			}
		} else if (attempt < MAX_RETRIES && !(await cancellableSleep(this, backoffMs(attempt)))) {
			break;
		}
	}
	return { status: lastStatus, error: lastFailure };
}

// -- Chat (OpenAI-compatible surface) ----------------------------------------

export interface ChatResult {
	body: IDataObject;
	headers: IDataObject;
}

/**
 * POST /v1/chat/completions. Every request is a separate paid call that the API does not
 * deduplicate, so only a 429 rate limit (refused before anything ran) is resent.
 */
export async function chatCompletion(
	this: IExecuteFunctions,
	body: IDataObject,
	itemIndex?: number,
): Promise<ChatResult> {
	const result = await apiCall.call(this, 'POST', '/v1/chat/completions', {
		body,
		retry: 'rateLimit',
		timeoutMs: CHAT_TIMEOUT_MS,
		capability: 'run_models',
	});
	if (!result.ok) {
		throw apiError(
			this,
			result,
			itemIndex,
			result.networkError !== undefined
				? 'The chat request may or may not have run; it is not resent automatically because a resend is a second paid request.'
				: undefined,
		);
	}
	return { body: result.data, headers: result.headers };
}
