'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { dist } = require('./helpers');
const {
	backoffMs,
	classifyError,
	isRetryable,
	readResponse,
	recoveryHint,
	retryAfterSeconds,
} = require(dist('nodes', 'SparkRay', 'transport', 'api.js'));

const openAIError = (message, type, code) => ({ error: { message, type, code, param: null } });

describe('readResponse: both dialects', () => {
	it('reads an envelope success and error', () => {
		const ok = readResponse('/api/v1/jobs/quote', 200, {}, {
			code: 200,
			msg: 'success',
			data: { amountUsd: '0.05' },
			request_id: 'req_1',
		});
		assert.equal(ok.ok, true);
		assert.deepEqual(ok.data, { amountUsd: '0.05' });

		const failed = readResponse(
			'/api/v1/jobs/retry',
			409,
			{},
			{ code: 409, msg: 'retry unavailable', data: { reason: 'RETRY_UNAVAILABLE' }, request_id: 'req_2' },
		);
		assert.equal(failed.ok, false);
		assert.equal(failed.status, 409);
		assert.equal(failed.code, 409);
		assert.equal(failed.reason, 'RETRY_UNAVAILABLE');
		assert.equal(failed.message, 'retry unavailable');
		assert.equal(failed.requestId, 'req_2');
	});

	it('treats a 2xx envelope with a non-200 code as a failure', () => {
		assert.equal(readResponse('/api/v1/usage', 200, {}, { code: 40201, msg: 'x' }).ok, false);
	});

	it('reads a bare /v1 success and the /v1 error object with the request ID header', () => {
		const ok = readResponse('/v1/tasks', 202, {}, { taskId: 'sr_1', id: 'sr_1', state: 'queued' });
		assert.equal(ok.ok, true);
		assert.equal(ok.data.taskId, 'sr_1');

		const failed = readResponse(
			'/v1/tasks',
			401,
			{ 'x-sparkray-request-id': 'req_3' },
			openAIError('invalid api key', 'authentication_error', 'invalid_api_key'),
		);
		assert.equal(failed.ok, false);
		assert.equal(failed.errorCode, 'invalid_api_key');
		assert.equal(failed.errorType, 'authentication_error');
		assert.equal(failed.requestId, 'req_3');
		assert.equal(classifyError(failed), 'invalid_key');
	});

	it('reads the envelope 400 that the unified task list uses for a bad filter', () => {
		const failed = readResponse('/v1/tasks', 400, {}, {
			code: 400,
			msg: 'invalid filter',
			data: { reason: 'INVALID_FILTER' },
		});
		assert.equal(failed.ok, false);
		assert.equal(failed.reason, 'INVALID_FILTER');
		assert.equal(classifyError(failed), 'bad_request');
	});

	it('survives a body that is not JSON', () => {
		const failed = readResponse('/v1/tasks', 502, { 'x-request-id': 'req_4' }, '<html>bad gateway</html>');
		assert.equal(failed.ok, false);
		assert.match(failed.message, /not JSON/);
		assert.equal(failed.requestId, 'req_4');
	});
});

describe('classifyError', () => {
	const create = (status, message) =>
		readResponse('/v1/tasks', status, {}, openAIError(message, 'api_error', 'task_creation_failed'));

	it('refines POST /v1/tasks failures from the stable messages', () => {
		assert.equal(classifyError(create(409, 'review the updated price')), 'price_changed');
		assert.equal(
			classifyError(create(409, 'use a new idempotency key for a different request')),
			'idempotency_conflict',
		);
		assert.equal(classifyError(create(402, 'insufficient balance')), 'insufficient_balance');
		assert.equal(classifyError(create(402, 'key spend cap exceeded')), 'spend_cap');
		assert.equal(classifyError(create(403, 'model not allowed for this API key')), 'model_not_allowed');
		assert.equal(
			classifyError(create(429, 'too many active tasks, wait for a running task to finish')),
			'too_many_active_tasks',
		);
		assert.equal(
			classifyError(create(503, 'pricing is temporarily unavailable; please retry shortly')),
			'pricing_unavailable',
		);
		assert.equal(
			classifyError(create(503, 'this model is temporarily unavailable; please retry shortly')),
			'unavailable',
		);
		assert.equal(classifyError(create(409, 'something else')), 'conflict');
	});

	it('maps envelope business codes', () => {
		const envelope = (status, code) => readResponse('/api/v1/jobs/createTask', status, {}, { code, msg: 'x' });
		assert.equal(classifyError(envelope(400, 40004)), 'unsupported_parameter');
		assert.equal(classifyError(envelope(402, 40201)), 'insufficient_balance');
		assert.equal(classifyError(envelope(402, 40202)), 'spend_cap');
		assert.equal(classifyError(envelope(403, 40301)), 'model_not_allowed');
		assert.equal(classifyError(envelope(403, 40302)), 'ip_not_allowed');
		assert.equal(classifyError(envelope(409, 40901)), 'price_changed');
		assert.equal(classifyError(envelope(429, 42901)), 'too_many_active_tasks');
		assert.equal(classifyError(envelope(410, 410)), 'gone');
		assert.equal(classifyError(envelope(413, 413)), 'too_large');
	});

	it('names the missing permission instead of suggesting a top-up', () => {
		const hint = recoveryHint('permission', 'read_tasks');
		assert.match(hint, /lacks the read_tasks permission/);
		assert.doesNotMatch(hint, /funds|top/i);
	});
});

describe('retry policy', () => {
	const result = (status, extra = {}) => ({ ok: false, status, message: '', requestId: '', data: {}, headers: {}, ...extra });

	it('resends network errors, 429 and 5xx under the safe policy, never other 4xx', () => {
		assert.equal(isRetryable(result(0, { networkError: 'ECONNRESET' }), 'safe'), true);
		for (const status of [429, 500, 502, 503, 504]) {
			assert.equal(isRetryable(result(status), 'safe'), true, String(status));
		}
		for (const status of [400, 401, 402, 403, 404, 409, 410, 413]) {
			assert.equal(isRetryable(result(status), 'safe'), false, String(status));
		}
	});

	it('never resends "too many active tasks"', () => {
		assert.equal(isRetryable(result(429, { code: 42901 }), 'safe'), false);
		assert.equal(
			isRetryable(result(429, { message: 'too many active tasks, wait for a running task to finish' }), 'safe'),
			false,
		);
	});

	it('resends only a rate limit under the rateLimit policy, and nothing under none', () => {
		assert.equal(isRetryable(result(429), 'rateLimit'), true);
		assert.equal(isRetryable(result(503), 'rateLimit'), false);
		assert.equal(isRetryable(result(0, { networkError: 'x' }), 'rateLimit'), false);
		assert.equal(isRetryable(result(429), 'none'), false);
	});

	it('backs off exponentially with jitter, capped at 8 s', () => {
		assert.equal(backoffMs(0, () => 1), 500);
		assert.equal(backoffMs(0, () => 0), 250);
		assert.equal(backoffMs(1, () => 1), 1000);
		assert.equal(backoffMs(10, () => 1), 8000);
	});

	it('reads Retry-After as seconds or as an HTTP date', () => {
		assert.equal(retryAfterSeconds({ 'retry-after': '3' }), 3);
		assert.equal(retryAfterSeconds({}), undefined);
		const now = Date.parse('2026-12-12T00:00:00Z');
		assert.equal(retryAfterSeconds({ 'retry-after': 'Sat, 12 Dec 2026 00:00:10 GMT' }, now), 10);
		assert.equal(retryAfterSeconds({ 'retry-after': 'soon' }), undefined);
	});
});
