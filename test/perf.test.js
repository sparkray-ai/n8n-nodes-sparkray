'use strict';

const assert = require('node:assert/strict');
const { beforeEach, describe, it } = require('node:test');

const { dist, envelope, fakeApi, fakeExecuteContext, fixtures, response, runNode } = require('./helpers');
const { clearUploadCache, pollDelayMs, waitForTask } = require(
	dist('nodes', 'SparkRay', 'actions', 'common.js'),
);
const { listSearch, loadOptions, resourceMapping } = require(dist('nodes', 'SparkRay', 'methods.js'));
const { resolveConcurrency } = require(dist('nodes', 'SparkRay', 'SparkRay.node.js'));
const { sha256Hex } = require(dist('nodes', 'SparkRay', 'shared', 'idempotency.js'));
const {
	apiCall,
	credentialScopeKey,
	pollAfterHintMs,
	retryAfterDelayMs,
} = require(dist('nodes', 'SparkRay', 'transport', 'api.js'));
const {
	TtlSingleflightCache,
	clearModelCaches,
} = require(dist('nodes', 'SparkRay', 'transport', 'cache.js'));

const T2I = 'alibaba/z-image-turbo/text-to-image';
const I2V = 'bytedance/seedance-1.5-pro/image-to-video';
const CREATED_AT = '2026-12-12T10:00:00Z';

const modelResponse = (id, overrides = {}) => response(200, envelope({ ...fixtures[id], ...overrides }));
const quoteResponse = (fields) =>
	response(200, envelope({ model: T2I, currency: 'USD', priceType: 'estimate', ...fields }));

function fakeLoadOptionsContext({
	api,
	apiKey = 'sk-sr-key-a',
	baseUrl = 'https://api.test',
	resource = 'image',
	model = T2I,
}) {
	const node = {
		id: 'node-editor',
		name: 'SparkRay',
		type: '@sparkray/n8n-nodes-sparkray.sparkRay',
		typeVersion: 1,
		position: [0, 0],
		parameters: {},
	};
	return {
		getNode: () => node,
		getCredentials: async () => ({ apiKey, baseUrl }),
		getCurrentNodeParameter(name, options) {
			if (name === 'resource') {
				return resource;
			}
			if (name === 'model') {
				return options && options.extractValue ? model : { mode: 'list', value: model };
			}
			return undefined;
		},
		helpers: {
			httpRequestWithAuthentication: async (_cred, options) => api.handle('auth', options),
			httpRequest: async (options) => api.handle('plain', options),
		},
	};
}

function runningTask(taskId, fields = {}) {
	return {
		taskId,
		model: T2I,
		state: 'running',
		settled: false,
		createdAt: CREATED_AT,
		deadlineAt: '2026-12-12T10:20:00Z',
		contentState: 'present',
		...fields,
	};
}

function succeededTask(taskId, fields = {}) {
	return {
		taskId,
		model: T2I,
		state: 'succeeded',
		cost: '0.010000000',
		settled: true,
		createdAt: CREATED_AT,
		deadlineAt: '2026-12-12T10:20:00Z',
		contentState: 'present',
		output: {
			assets: [{ key: 'out/0.png', url: `https://files.test/${taskId}.png`, mime: 'image/png' }],
		},
		...fields,
	};
}

function delayMs(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

beforeEach(() => {
	clearModelCaches();
	clearUploadCache();
});

describe('E-01: task polling, Retry-After with positive jitter, progressive cap, and poll hints', () => {
	it('adds positive jitter (+0..20%) to Retry-After and parses X-SparkRay-Poll-After-Ms', () => {
		assert.equal(retryAfterDelayMs(0, () => 0.9), 0);
		assert.equal(retryAfterDelayMs(10, () => 0), 10_000);
		assert.equal(retryAfterDelayMs(10, () => 0.5), 11_000);
		assert.equal(retryAfterDelayMs(10, () => 1), 12_000);

		assert.equal(pollAfterHintMs({ 'X-SparkRay-Poll-After-Ms': '8500' }), 8500);
		assert.equal(pollAfterHintMs({ 'x-sparkray-poll-after-ms': '9999999' }), 120_000);
		assert.equal(pollAfterHintMs({ 'x-sparkray-poll-after-ms': '0' }), undefined);
		assert.equal(pollAfterHintMs({ 'x-sparkray-poll-after-ms': '-50' }), undefined);
		assert.equal(pollAfterHintMs({ 'x-sparkray-poll-after-ms': 'abc' }), undefined);
	});

	it('keeps first 15 s snappy (<= 5 s), progresses to 20 s cap, preserves jitter at cap, and honors custom interval', () => {
		// Snappy first 15 s (random=0.5 -> multiplier 1.0 gives exact base).
		assert.equal(pollDelayMs({ attempt: 0, elapsedMs: 0, random: () => 0.5 }), 2000);
		assert.equal(pollDelayMs({ attempt: 1, elapsedMs: 2000, random: () => 0.5 }), 3000);
		assert.equal(pollDelayMs({ attempt: 2, elapsedMs: 5000, random: () => 0.5 }), 4500);
		assert.equal(pollDelayMs({ attempt: 3, elapsedMs: 9500, random: () => 0.5 }), 5000);

		// 15-60 s window steps up to 12 s cap.
		assert.equal(pollDelayMs({ attempt: 6, elapsedMs: 25_000, random: () => 0.5 }), 12_000);

		// 60 s+ window caps at 20 s, and jitter is STILL applied AFTER capping (never flattened).
		assert.equal(pollDelayMs({ attempt: 10, elapsedMs: 70_000, random: () => 0 }), 15_000);
		assert.equal(pollDelayMs({ attempt: 10, elapsedMs: 70_000, random: () => 0.5 }), 20_000);
		assert.equal(pollDelayMs({ attempt: 10, elapsedMs: 70_000, random: () => 1 }), 25_000);

		// Custom intervalMs is strictly honored even after 60 s.
		assert.equal(
			pollDelayMs({ attempt: 8, elapsedMs: 90_000, intervalMs: 750, random: () => 0.5 }),
			750,
		);
		assert.equal(
			pollDelayMs({
				attempt: 8,
				elapsedMs: 90_000,
				intervalMs: 1000,
				maxIntervalMs: 4000,
				random: () => 0.5,
			}),
			4000,
		);
	});

	it('disables inner 3x retry amplification during waitForTask', async () => {
		let now = 1_000_000;
		const sleeps = [];
		const api = fakeApi({
			'GET /v1/tasks/sr_amp': [
				response(503, { error: { message: 'busy', type: 'api_error', code: 'unavailable' } }),
				response(503, { error: { message: 'busy', type: 'api_error', code: 'unavailable' } }),
				response(200, succeededTask('sr_amp')),
			],
		});
		const ctx = fakeExecuteContext({ params: {}, api });
		const task = await waitForTask.call(ctx, 'sr_amp', now + 300_000, 0, {
			now: () => now,
			random: () => 0.5,
			sleepFn: async (_ctx, ms) => {
				sleeps.push(ms);
				now += ms;
				return true;
			},
		});
		assert.equal(task.state, 'succeeded');
		// Strictly 3 HTTP calls (2 transient 503s + 1 final 200), NOT 7 from 3x inner retries.
		assert.equal(api.calls.length, 3);
		assert.deepEqual(sleeps, [2000, 4000]);
	});

	it('strictly honors Retry-After (seconds and HTTP-Date) with positive jitter on 429 and 503', async () => {
		let now = Date.parse('2026-12-26T00:00:00Z');
		const sleeps = [];
		const api = fakeApi({
			'GET /v1/tasks/sr_ra': [
				response(
					429,
					{ error: { message: 'rate limited', type: 'rate_limit_error', code: 'rate_limit_exceeded' } },
					{ 'retry-after': '120' },
				),
				response(
					503,
					{ error: { message: 'overloaded', type: 'api_error', code: 'unavailable' } },
					// 45 seconds after now + 132s (2026-12-26T00:02:12Z + 45s = 00:02:57Z).
					{ 'retry-after': 'Sat, 26 Dec 2026 00:02:57 GMT' },
				),
				response(200, succeededTask('sr_ra')),
			],
		});
		const ctx = fakeExecuteContext({ params: {}, api });
		const task = await waitForTask.call(ctx, 'sr_ra', now + 600_000, 0, {
			now: () => now,
			random: () => 0.5, // +10% positive jitter on Retry-After
			sleepFn: async (_ctx, ms) => {
				sleeps.push(ms);
				now += ms;
				return true;
			},
		});
		assert.equal(task.state, 'succeeded');
		assert.equal(api.calls.length, 3);
		// 120s * 1.10 = 132000ms (strictly >= 120s, never collapsed to 5s!)
		assert.equal(sleeps[0], 132_000);
		// 45s * 1.10 = 49500ms
		assert.equal(sleeps[1], 49_500);
	});

	it('throws wait timeout instead of violating Retry-After when deadline is shorter than Retry-After', async () => {
		let now = 1_000_000;
		const sleeps = [];
		const api = fakeApi({
			'GET /v1/tasks/sr_deadline': [
				response(
					429,
					{ error: { message: 'rate limited', type: 'rate_limit_error', code: 'rate_limit_exceeded' } },
					{ 'retry-after': '120' },
				),
			],
		});
		const ctx = fakeExecuteContext({ params: {}, api });
		await assert.rejects(
			waitForTask.call(ctx, 'sr_deadline', now + 30_000, 0, {
				now: () => now,
				random: () => 0.5,
				sleepFn: async (_ctx, ms) => {
					sleeps.push(ms);
					now += ms;
					return true;
				},
			}),
			/did not finish within the wait time/,
		);
		assert.equal(api.calls.length, 1);
		assert.equal(sleeps.length, 0);
	});

	it('honors X-SparkRay-Poll-After-Ms hint header with positive jitter', async () => {
		let now = 1_000_000;
		const sleeps = [];
		const api = fakeApi({
			'GET /v1/tasks/sr_hint': [
				response(200, runningTask('sr_hint'), { 'X-SparkRay-Poll-After-Ms': '9000' }),
				response(200, runningTask('sr_hint'), { 'X-SparkRay-Poll-After-Ms': '14000' }),
				response(200, succeededTask('sr_hint')),
			],
		});
		const ctx = fakeExecuteContext({ params: {}, api });
		const task = await waitForTask.call(ctx, 'sr_hint', now + 300_000, 0, {
			now: () => now,
			random: () => 0.5, // +7.5% positive jitter on hint
			sleepFn: async (_ctx, ms) => {
				sleeps.push(ms);
				now += ms;
				return true;
			},
		});
		assert.equal(task.state, 'succeeded');
		assert.equal(api.calls.length, 3);
		assert.equal(sleeps[0], 9675);
		assert.equal(sleeps[1], 15_050);
	});

	it('ignores X-SparkRay-Poll-After-Ms when caller specifies custom interval while still obeying Retry-After', async () => {
		let now = 1_000_000;
		const sleeps = [];
		const api = fakeApi({
			'GET /v1/tasks/sr_custom': [
				response(200, runningTask('sr_custom'), { 'X-SparkRay-Poll-After-Ms': '15000' }),
				response(
					429,
					{ error: { message: 'rate limited', type: 'rate_limit_error', code: 'rate_limit_exceeded' } },
					{ 'retry-after': '10' },
				),
				response(200, succeededTask('sr_custom')),
			],
		});
		const ctx = fakeExecuteContext({ params: {}, api });
		const task = await waitForTask.call(ctx, 'sr_custom', now + 300_000, 0, {
			intervalMs: 750,
			now: () => now,
			random: () => 0.5,
			sleepFn: async (_ctx, ms) => {
				sleeps.push(ms);
				now += ms;
				return true;
			},
		});
		assert.equal(task.state, 'succeeded');
		assert.equal(api.calls.length, 3);
		// Custom 750ms interval beats X-SparkRay-Poll-After-Ms: 15000.
		assert.equal(sleeps[0], 750);
		// 429 Retry-After: 10s with +10% positive jitter is STILL strictly obeyed!
		assert.equal(sleeps[1], 11_000);
	});

	it('treats transient non-JSON HTML 502/503 gateway errors as retryable polls honoring Retry-After, and clamps huge header values', async () => {
		let now = 1_000_000;
		const sleeps = [];
		const api = fakeApi({
			'GET /v1/tasks/sr_html': [
				response(502, '<html><body>502 Bad Gateway</body></html>'),
				response(503, '<html><body>503 Overloaded</body></html>', { 'retry-after': '12' }),
				response(200, succeededTask('sr_html')),
			],
		});
		const ctx = fakeExecuteContext({ params: {}, api });
		const task = await waitForTask.call(ctx, 'sr_html', now + 300_000, 0, {
			now: () => now,
			random: () => 0.5,
			sleepFn: async (_ctx, ms) => {
				sleeps.push(ms);
				now += ms;
				return true;
			},
		});
		assert.equal(task.state, 'succeeded');
		assert.equal(api.calls.length, 3);
		assert.equal(sleeps[0], 2000);
		assert.equal(sleeps[1], 13_200);

		// Huge numeric Retry-After and X-SparkRay-Poll-After-Ms values clamp cleanly without overflow.
		const huge = '9'.repeat(400);
		assert.equal(pollAfterHintMs({ 'X-SparkRay-Poll-After-Ms': huge }), 120_000);
		assert.equal(retryAfterDelayMs(Number.POSITIVE_INFINITY, () => 0), 86_400_000);
		assert.ok(Number.isFinite(retryAfterDelayMs(1e300, () => 1)));
	});

	it('honors Retry-After with positive jitter in apiCall retries too', async () => {
		const api = fakeApi({
			'GET /api/v1/chat/credit': [
				response(429, envelope(null, 429, 'rate limited'), { 'retry-after': '0' }),
				response(200, envelope({ available: '10.00' })),
			],
		});
		const ctx = fakeExecuteContext({ params: {}, api });
		const result = await apiCall.call(ctx, 'GET', '/api/v1/chat/credit');
		assert.equal(result.ok, true);
		assert.equal(api.calls.length, 2);
	});
});

describe('E-03: bounded TTL caches, singleflight dedup, and strict multi-credential isolation', () => {
	it('computes credentialScopeKey as sha256(baseUrl + ":" + apiKey)', async () => {
		const ctx = fakeLoadOptionsContext({
			api: fakeApi({}),
			apiKey: 'sk-sr-alpha',
			baseUrl: 'https://api.sparkray.ai/',
		});
		const scope = await credentialScopeKey.call(ctx);
		assert.equal(scope, sha256Hex('https://api.sparkray.ai:sk-sr-alpha'));
	});

	it('STRICT GUARDRAIL: never shares cached catalog or model schema across different credentials', async () => {
		const apiA = fakeApi({
			'GET /api/v1/models': () =>
				response(200, envelope({ items: [{ model: 'org-a/only-model', displayName: 'Model A', enabled: true }] })),
			[`GET /api/v1/models/${T2I}`]: () => modelResponse(T2I, { displayName: 'Tenant A Schema' }),
		});
		const apiB = fakeApi({
			'GET /api/v1/models': () =>
				response(200, envelope({ items: [{ model: 'org-b/only-model', displayName: 'Model B', enabled: true }] })),
			[`GET /api/v1/models/${T2I}`]: () => modelResponse(T2I, { displayName: 'Tenant B Schema' }),
		});

		const ctxA = fakeLoadOptionsContext({ api: apiA, apiKey: 'sk-sr-key-A', baseUrl: 'https://api.test' });
		const ctxB = fakeLoadOptionsContext({ api: apiB, apiKey: 'sk-sr-key-B', baseUrl: 'https://api.test' });
		const ctxSameKeyDiffBase = fakeLoadOptionsContext({
			api: apiB,
			apiKey: 'sk-sr-key-A',
			baseUrl: 'https://staging.api.test',
		});

		// Catalog isolation between apiKey A and apiKey B on same baseUrl & modality.
		const listA = await listSearch.searchModels.call(ctxA, '');
		const listB = await listSearch.searchModels.call(ctxB, '');
		const listStaging = await listSearch.searchModels.call(ctxSameKeyDiffBase, '');

		assert.deepEqual(listA.results.map((r) => r.value), ['org-a/only-model']);
		assert.deepEqual(listB.results.map((r) => r.value), ['org-b/only-model']);
		assert.deepEqual(listStaging.results.map((r) => r.value), ['org-b/only-model']);
		assert.equal(apiA.calls.length, 1);
		assert.equal(apiB.calls.length, 2);

		// Model detail isolation across apiKey A vs apiKey B for identical modelId.
		const execA = fakeExecuteContext({
			params: { resource: 'model', operation: 'get', model: { mode: 'id', value: T2I } },
			api: apiA,
		});
		execA.getCredentials = async () => ({ apiKey: 'sk-sr-key-A', baseUrl: 'https://api.test' });

		const execB = fakeExecuteContext({
			params: { resource: 'model', operation: 'get', model: { mode: 'id', value: T2I } },
			api: apiB,
		});
		execB.getCredentials = async () => ({ apiKey: 'sk-sr-key-B', baseUrl: 'https://api.test' });

		const [[modelA]] = await runNode(execA);
		const [[modelB]] = await runNode(execB);
		assert.equal(modelA.json.displayName, 'Tenant A Schema');
		assert.equal(modelB.json.displayName, 'Tenant B Schema');

		// Repeat calls hit each credential's own cache without extra HTTP calls.
		const [[modelA2]] = await runNode(execA);
		const [[modelB2]] = await runNode(execB);
		assert.equal(modelA2.json.displayName, 'Tenant A Schema');
		assert.equal(modelB2.json.displayName, 'Tenant B Schema');
		assert.equal(apiA.calls.filter((c) => c.key === `GET /api/v1/models/${T2I}`).length, 1);
		assert.equal(apiB.calls.filter((c) => c.key === `GET /api/v1/models/${T2I}`).length, 1);
	});

	it('caches catalog across editor search keystrokes and deduplicates concurrent requests via singleflight', async () => {
		const catalogItems = [
			{ model: 'bfl/flux-pro/text-to-image', displayName: 'Flux Pro', enabled: true },
			{ model: 'alibaba/z-image-turbo/text-to-image', displayName: 'Z Image Turbo', enabled: true },
		];
		const api = fakeApi({
			'GET /api/v1/models': async () => {
				await delayMs(25);
				return response(200, envelope({ items: catalogItems }));
			},
			[`GET /api/v1/models/${I2V}`]: async () => {
				await delayMs(25);
				return modelResponse(I2V);
			},
		});
		const ctx = fakeLoadOptionsContext({ api, apiKey: 'sk-sr-editor', model: I2V });

		// 4 concurrent keystrokes share 1 in-flight request (singleflight).
		const concurrent = await Promise.all([
			listSearch.searchModels.call(ctx, 'f'),
			listSearch.searchModels.call(ctx, 'fl'),
			listSearch.searchModels.call(ctx, 'flu'),
			listSearch.searchModels.call(ctx, 'flux'),
		]);
		// Subsequent keystroke hits the 5-minute TTL cache.
		const cached = await listSearch.searchModels.call(ctx, 'turbo');

		assert.equal(api.calls.filter((c) => c.key === 'GET /api/v1/models').length, 1);
		assert.deepEqual(concurrent[3].results.map((r) => r.value), ['bfl/flux-pro/text-to-image']);
		assert.deepEqual(cached.results.map((r) => r.value), ['alibaba/z-image-turbo/text-to-image']);

		// Concurrent editor schema calls (getMediaFields + getModelParameters) share 1 GET /api/v1/models/{id}.
		const [fields, params] = await Promise.all([
			loadOptions.getMediaFields.call(ctx),
			resourceMapping.getModelParameters.call(ctx),
		]);
		assert.equal(api.calls.filter((c) => c.key === `GET /api/v1/models/${I2V}`).length, 1);
		assert.ok(fields.length > 0);
		assert.ok(params.fields.length > 0);
	});

	it('never caches failed model lookups and enforces TTL expiry + bounded LRU eviction', async () => {
		let now = 1000;
		const cache = new TtlSingleflightCache(5000, 2, () => now);
		let loads = 0;

		await assert.rejects(
			cache.getOrLoad('bad', async () => {
				loads += 1;
				throw new Error('boom');
			}),
			/boom/,
		);
		assert.equal(cache.size, 0);
		assert.equal(cache.inflightSize, 0);

		const recovered = await cache.getOrLoad('bad', async () => {
			loads += 1;
			return 'ok';
		});
		assert.equal(recovered, 'ok');
		assert.equal(loads, 2);

		// Bounded to maxEntries=2 with LRU eviction.
		await cache.getOrLoad('k1', async () => 'v1');
		await cache.getOrLoad('k2', async () => 'v2');
		assert.equal(cache.size, 2);
		assert.equal(cache.get('bad'), undefined);
		assert.equal(cache.get('k1'), 'v1'); // touch k1 so k2 is oldest
		await cache.getOrLoad('k3', async () => 'v3');
		assert.equal(cache.get('k2'), undefined);
		assert.equal(cache.get('k1'), 'v1');
		assert.equal(cache.get('k3'), 'v3');

		// TTL expiry.
		now += 5001;
		assert.equal(cache.get('k1'), undefined);
	});
});

describe('E-03: sliding concurrency pool preserving pairedItem order and continueOnFail semantics', () => {
	it('clamps concurrency to [1, 8] with default 4', () => {
		assert.equal(resolveConcurrency(undefined), 4);
		assert.equal(resolveConcurrency(null), 4);
		assert.equal(resolveConcurrency(''), 4);
		assert.equal(resolveConcurrency(0), 1);
		assert.equal(resolveConcurrency(-5), 1);
		assert.equal(resolveConcurrency(6), 6);
		assert.equal(resolveConcurrency(99), 8);
	});

	it('uses a sliding concurrency window (no chunk barrier) and strictly preserves pairedItem order', async () => {
		let active = 0;
		let peak = 0;
		let item0Finished = false;
		let finishedBeforeItem0 = 0;
		const delays = [90, 10, 15, 20, 5, 8, 12, 6];

		const api = fakeApi({
			[`GET /api/v1/models/${T2I}`]: () => modelResponse(T2I),
			'POST /api/v1/jobs/quote': () => quoteResponse({ amountUsd: '0.010000000' }),
			'POST /v1/tasks': async (options) => {
				const idx = Number(options.body.input.prompt);
				active += 1;
				peak = Math.max(peak, active);
				await delayMs(delays[idx]);
				active -= 1;
				if (idx === 0) {
					item0Finished = true;
				} else if (!item0Finished) {
					finishedBeforeItem0 += 1;
				}
				return response(202, {
					taskId: `sr_${idx}`,
					id: `sr_${idx}`,
					model: T2I,
					state: 'queued',
					estimatedCost: '0.010000000',
					createdAt: CREATED_AT,
				});
			},
		});

		const items = delays.map((_, i) => ({ json: { i } }));
		const params = (itemIndex) => ({
			resource: 'image',
			operation: 'generate',
			model: { mode: 'list', value: T2I },
			prompt: String(itemIndex),
			mediaInputs: {},
			modelParameters: { mappingMode: 'defineBelow', value: {}, schema: [] },
			additionalParameters: '{}',
			maxCost: 2,
			allowAnyPrice: false,
			generateOptions: { waitForCompletion: false },
		});

		const [out] = await runNode(fakeExecuteContext({ params, api, items }));
		assert.equal(peak, 4, 'default concurrency pool reaches 4 and never exceeds 4');
		assert.ok(
			finishedBeforeItem0 >= 5,
			`sliding window must start items 4..7 while item 0 is still running (finishedBeforeItem0=${finishedBeforeItem0})`,
		);
		assert.deepEqual(
			out.map((item) => item.json.taskId),
			['sr_0', 'sr_1', 'sr_2', 'sr_3', 'sr_4', 'sr_5', 'sr_6', 'sr_7'],
		);
		assert.deepEqual(
			out.map((item) => item.pairedItem),
			delays.map((_, i) => ({ item: i })),
		);
		// Model detail fetched once across all 8 concurrent items.
		assert.equal(api.calls.filter((c) => c.key === `GET /api/v1/models/${T2I}`).length, 1);
	});

	it('respects configurable concurrency up to 8 and preserves multi-output pairedItem ordering', async () => {
		let active = 0;
		let peak = 0;
		const counts = [2, 3, 1, 2, 1, 2];
		const delays = [60, 10, 40, 5, 25, 15];

		const api = fakeApi({
			'GET /v1/tasks': async (options) => {
				const idx = Number(options.qs.model.replace('m_', ''));
				active += 1;
				peak = Math.max(peak, active);
				await delayMs(delays[idx]);
				active -= 1;
				const data = Array.from({ length: counts[idx] }, (_, n) => ({
					taskId: `item${idx}_res${n}`,
				}));
				return response(200, { object: 'list', data, has_more: false, next_cursor: '' });
			},
		});

		const items = counts.map(() => ({ json: {} }));
		const params = (itemIndex) => ({
			resource: 'task',
			operation: 'getAll',
			returnAll: false,
			limit: 10,
			concurrency: 6,
			taskFilters: { model: `m_${itemIndex}` },
		});

		const [out] = await runNode(fakeExecuteContext({ params, api, items }));
		assert.equal(peak, 6);
		assert.deepEqual(
			out.map((item) => [item.pairedItem.item, item.json.taskId]),
			[
				[0, 'item0_res0'],
				[0, 'item0_res1'],
				[1, 'item1_res0'],
				[1, 'item1_res1'],
				[1, 'item1_res2'],
				[2, 'item2_res0'],
				[3, 'item3_res0'],
				[3, 'item3_res1'],
				[4, 'item4_res0'],
				[5, 'item5_res0'],
				[5, 'item5_res1'],
			],
		);
	});

	it('preserves exact pairedItem order and error fields under continueOnFail with out-of-order completion', async () => {
		const delays = [50, 5, 35, 10, 2, 20];
		const api = fakeApi({
			[`GET /api/v1/models/${T2I}`]: () => modelResponse(T2I),
			'POST /api/v1/jobs/quote': async (options) => {
				const idx = Number(options.body.input.prompt);
				await delayMs(delays[idx]);
				return quoteResponse({ amountUsd: idx === 1 || idx === 4 ? '5.000000000' : '0.010000000' });
			},
			'POST /v1/tasks': (options) =>
				response(202, {
					taskId: `sr_${options.body.input.prompt}`,
					id: `sr_${options.body.input.prompt}`,
					model: T2I,
					state: 'queued',
					estimatedCost: '0.010000000',
					createdAt: CREATED_AT,
				}),
		});

		const items = delays.map(() => ({ json: {} }));
		const params = (itemIndex) => ({
			resource: 'image',
			operation: 'generate',
			model: { mode: 'list', value: T2I },
			prompt: String(itemIndex),
			mediaInputs: {},
			modelParameters: { mappingMode: 'defineBelow', value: {}, schema: [] },
			additionalParameters: '{}',
			maxCost: 2,
			allowAnyPrice: false,
			generateOptions: { waitForCompletion: false, concurrency: 4 },
		});

		const [out] = await runNode(
			fakeExecuteContext({ params, api, items, continueOnFail: true }),
		);
		assert.equal(out.length, 6);
		assert.deepEqual(
			out.map((item) => item.pairedItem),
			delays.map((_, i) => ({ item: i })),
		);
		assert.equal(out[0].json.taskId, 'sr_0');
		assert.equal(out[1].json.spendRefusal, 'over_limit');
		assert.equal(out[2].json.taskId, 'sr_2');
		assert.equal(out[3].json.taskId, 'sr_3');
		assert.equal(out[4].json.spendRefusal, 'over_limit');
		assert.equal(out[5].json.taskId, 'sr_5');
	});

	it('stops launching remaining queued items on failure when continueOnFail is false', async () => {
		const started = [];
		const api = fakeApi({
			[`GET /api/v1/models/${T2I}`]: () => modelResponse(T2I),
			'POST /api/v1/jobs/quote': async (options) => {
				const idx = Number(options.body.input.prompt);
				started.push(idx);
				await delayMs(idx === 1 ? 5 : 40);
				return quoteResponse({ amountUsd: idx === 1 ? '5.000000000' : '0.010000000' });
			},
			'POST /v1/tasks': (options) =>
				response(202, {
					taskId: `sr_${options.body.input.prompt}`,
					id: `sr_${options.body.input.prompt}`,
					model: T2I,
					state: 'queued',
					estimatedCost: '0.010000000',
					createdAt: CREATED_AT,
				}),
		});

		const items = Array.from({ length: 10 }, () => ({ json: {} }));
		const params = (itemIndex) => ({
			resource: 'image',
			operation: 'generate',
			model: { mode: 'list', value: T2I },
			prompt: String(itemIndex),
			mediaInputs: {},
			modelParameters: { mappingMode: 'defineBelow', value: {}, schema: [] },
			additionalParameters: '{}',
			maxCost: 2,
			allowAnyPrice: false,
			generateOptions: { waitForCompletion: false, concurrency: 3 },
		});

		await assert.rejects(runNode(fakeExecuteContext({ params, api, items })), (error) => {
			assert.match(error.message, /above the limit/);
			assert.equal(error.context.itemIndex, 1);
			return true;
		});
		// Only the initial 3 slots could start; queued items 3..9 were never launched.
		assert.ok(started.length <= 3, `expected <= 3 items started, got ${started.length}`);
		// Sibling items 0 and 2 saw run.aborted before POST /v1/tasks, so 0 tasks were charged!
		assert.equal(api.calls.filter((c) => c.key === 'POST /v1/tasks').length, 0);
	});

	it('deduplicates concurrent uploads of the same file via singleflight so Retry On Fail never hits 409', async () => {
		const sharedPng = Buffer.from('89504e470d0a1a0a0000000d49484452deadbeef', 'hex');
		let uploadCount = 0;
		const byIdempotencyKey = new Map();
		let created = 0;
		let failItem2Once = true;

		const routes = {
			[`GET /api/v1/models/${I2V}`]: () => modelResponse(I2V),
			'POST /api/v1/common/upload-url': async () => {
				uploadCount += 1;
				const id = `fil_${uploadCount}`;
				await delayMs(25);
				return response(
					200,
					envelope({
						fileId: id,
						key: `uploads/${id}`,
						uploadUrl: `https://upload.test/put/${id}`,
						method: 'PUT',
						headers: { 'Content-Type': 'image/png', 'Content-Length': String(sharedPng.length) },
						expiresAt: '2026-12-12T11:00:00Z',
						maxBytes: 10485760,
					}),
				);
			},
			'PUT *': () => response(200, ''),
			'POST /api/v1/files/fil_1/commit': () =>
				response(200, envelope({ fileId: 'fil_1', status: 'ready', uri: 'sparkray://f/fil_1' })),
			'POST /api/v1/jobs/quote': () =>
				response(200, envelope({ model: I2V, currency: 'USD', amountUsd: '0.050000000' })),
			'POST /v1/tasks': (options) => {
				const key = options.headers['Idempotency-Key'];
				const fingerprint = JSON.stringify(options.body);
				if (options.body.input.prompt === 'shot 2' && failItem2Once) {
					failItem2Once = false;
					return response(402, {
						error: { message: 'insufficient balance', type: 'api_error', code: 'insufficient_balance' },
					});
				}
				const existing = byIdempotencyKey.get(key);
				if (existing) {
					if (existing.fingerprint !== fingerprint) {
						return response(409, {
							error: {
								message: 'use a new idempotency key for a different request',
								type: 'api_error',
								code: 'idempotency_conflict',
							},
						});
					}
					return response(202, existing.accepted);
				}
				created += 1;
				const accepted = {
					taskId: `sr_u_${created}`,
					id: `sr_u_${created}`,
					model: I2V,
					state: 'queued',
					estimatedCost: options.body.expectedCost,
					createdAt: CREATED_AT,
				};
				byIdempotencyKey.set(key, { fingerprint, accepted });
				return response(202, accepted);
			},
		};

		const makeItems = () =>
			Array.from({ length: 4 }, () => ({
				json: {},
				binary: {
					photo: { data: sharedPng.toString('base64'), mimeType: 'image/png', fileName: 'ref.png' },
				},
			}));
		const params = (itemIndex) => ({
			resource: 'video',
			operation: 'generate',
			model: { mode: 'id', value: I2V },
			prompt: `shot ${itemIndex}`,
			mediaInputs: { input: [{ field: 'image_url', source: 'binary', binaryProperty: 'photo' }] },
			modelParameters: { mappingMode: 'defineBelow', value: { resolution: '480p' }, schema: [] },
			additionalParameters: '{}',
			maxCost: 2,
			allowAnyPrice: false,
			generateOptions: { waitForCompletion: false, concurrency: 4 },
		});

		// First run: all 4 concurrent items share 1 singleflight upload, shot 2 fails with 402.
		const api1 = fakeApi(routes);
		await assert.rejects(
			runNode(fakeExecuteContext({ params, api: api1, items: makeItems(), executionId: 'exec-dedup' })),
			/insufficient balance/,
		);
		assert.equal(uploadCount, 1, '4 concurrent items sharing the same image must upload strictly once');
		const urisRun1 = api1.calls
			.filter((c) => c.key === 'POST /v1/tasks')
			.map((c) => c.options.body.input.image_url);
		assert.ok(urisRun1.length >= 1);
		for (const uri of urisRun1) {
			assert.equal(uri, 'sparkray://f/fil_1');
		}

		// Retry On Fail (same execution): every item resends the exact same URI & Idempotency-Key -> zero 409!
		const api2 = fakeApi(routes);
		const [out] = await runNode(
			fakeExecuteContext({ params, api: api2, items: makeItems(), executionId: 'exec-dedup' }),
		);
		assert.equal(uploadCount, 1, 'retry reuses cached URI without re-uploading');
		assert.equal(out.length, 4);
		assert.equal(created, 4);
		for (const call of api2.calls.filter((c) => c.key === 'POST /v1/tasks')) {
			assert.equal(call.options.body.input.image_url, 'sparkray://f/fil_1');
		}
	});

	it('clones cached model responses so downstream mutation cannot poison the cache, and guards concurrency expression errors under continueOnFail', async () => {
		const api = fakeApi({
			[`GET /api/v1/models/${T2I}`]: [modelResponse(T2I)],
		});
		const exec = fakeExecuteContext({
			params: { resource: 'model', operation: 'get', model: { mode: 'id', value: T2I } },
			api,
		});
		const [[first]] = await runNode(exec);
		first.json.displayName = 'MUTATED';
		first.json.inputSchema.properties.prompt = { mutated: true };

		const [[second]] = await runNode(exec);
		assert.notEqual(second.json.displayName, 'MUTATED');
		assert.notDeepEqual(second.json.inputSchema.properties.prompt, { mutated: true });
		assert.equal(api.calls.length, 1);

		// An expression error on item 0's generateOptions must not bypass continueOnFail.
		const badCtx = fakeExecuteContext({
			params: () => ({}),
			api: fakeApi({}),
			items: [{ json: {} }],
			continueOnFail: true,
		});
		badCtx.getNodeParameter = (name) => {
			if (name === 'generateOptions' || name === 'resource') {
				throw new Error('expression failed');
			}
			return null;
		};
		const [[failed]] = await runNode(badCtx);
		assert.match(failed.json.error, /expression failed/);
		assert.deepEqual(failed.pairedItem, { item: 0 });
	});
});
