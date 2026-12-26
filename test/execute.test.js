'use strict';

const assert = require('node:assert/strict');
const { beforeEach, describe, it } = require('node:test');

const { dist, envelope, fakeApi, fakeExecuteContext, fixtures, response, runNode } = require('./helpers');
const { clearModelCaches } = require(dist('nodes', 'SparkRay', 'transport', 'cache.js'));

beforeEach(() => {
	clearModelCaches();
});

const T2I = 'alibaba/z-image-turbo/text-to-image';
const I2V = 'bytedance/seedance-1.5-pro/image-to-video';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const CREATED_AT = '2026-12-12T10:00:00Z';

const modelResponse = (id) => response(200, envelope(fixtures[id]));
const quoteResponse = (fields) =>
	response(200, envelope({ model: T2I, currency: 'USD', priceType: 'estimate', ...fields }));
const openAIError = (status, message, code = 'task_creation_failed', type = 'api_error') =>
	response(status, { error: { message, type, code, param: null } }, { 'x-sparkray-request-id': 'req_err' });

function imageParams(overrides = {}) {
	return {
		resource: 'image',
		operation: 'generate',
		model: { mode: 'list', value: T2I },
		prompt: 'A red bicycle leaning on a brick wall, morning light',
		mediaInputs: {},
		modelParameters: {
			mappingMode: 'defineBelow',
			value: { aspect_ratio: '1:1', seed: 7 },
			schema: [],
		},
		additionalParameters: '{}',
		maxCost: 2,
		allowAnyPrice: false,
		generateOptions: {},
		...overrides,
	};
}

function taskRecord(taskId, fields = {}) {
	return {
		taskId,
		model: T2I,
		state: 'succeeded',
		cost: '0.010000000',
		settled: true,
		createdAt: CREATED_AT,
		deadlineAt: '2026-12-12T10:20:00Z',
		contentState: 'present',
		retention: { outputsExpireAt: '2026-12-19T10:00:00Z', promptsExpireAt: '2026-12-19T10:00:00Z', source: 'platform' },
		output: {
			assets: [{ key: 'out/0.png', url: `https://files.test/${taskId}.png`, mime: 'image/png' }],
		},
		...fields,
	};
}

/**
 * A fake unified task API that behaves like the server: a create with an Idempotency-Key it has
 * seen for the same request returns the original task; for a different request it answers 409.
 */
function taskServer({ quote = { amountUsd: '0.010000000', amount: '0.010000000' }, records = {} } = {}) {
	const byKey = new Map();
	const tasks = new Map(Object.entries(records));
	let created = 0;
	const routes = {
		[`GET /api/v1/models/${T2I}`]: () => modelResponse(T2I),
		'POST /api/v1/jobs/quote': () => quoteResponse(quote),
		'POST /v1/tasks': (options) => {
			const key = options.headers['Idempotency-Key'];
			const fingerprint = JSON.stringify(options.body);
			const previous = byKey.get(key);
			if (previous) {
				if (previous.fingerprint !== fingerprint) {
					return openAIError(409, 'use a new idempotency key for a different request');
				}
				return response(202, previous.accepted);
			}
			created += 1;
			const taskId = `sr_${created}`;
			const accepted = { taskId, id: taskId, model: options.body.model, state: 'queued', estimatedCost: options.body.expectedCost, createdAt: CREATED_AT };
			byKey.set(key, { fingerprint, accepted });
			if (!tasks.has(taskId)) {
				tasks.set(taskId, taskRecord(taskId));
			}
			return response(202, accepted);
		},
		'GET *': (options) => {
			const url = new URL(options.url);
			const match = /^\/v1\/tasks\/([^/]+)$/.exec(url.pathname);
			if (match) {
				const record = tasks.get(decodeURIComponent(match[1]));
				return record ? response(200, record) : openAIError(404, 'task not found', 'not_found', 'invalid_request_error');
			}
			if (url.hostname === 'files.test') {
				return response(200, PNG, { 'content-type': 'image/png' });
			}
			throw new Error(`unexpected GET ${url.href}`);
		},
	};
	return { routes, tasks, created: () => created };
}

const creates = (api) => api.calls.filter((call) => call.key === 'POST /v1/tasks');

describe('Generate: guarded create', () => {
	it('quotes, creates on /v1/tasks with expectedCost and a stable key, polls and downloads', async () => {
		const runOnce = async (server) => {
			const api = fakeApi(server.routes);
			const output = await runNode(fakeExecuteContext({ params: imageParams(), api }));
			return { api, output };
		};
		const server = taskServer();
		const first = await runOnce(server);
		const [create] = creates(first.api);
		assert.equal(create.kind, 'auth');
		assert.deepEqual(create.options.body, {
			model: T2I,
			input: {
				prompt: 'A red bicycle leaning on a brick wall, morning light',
				aspect_ratio: '1:1',
				seed: 7,
			},
			expectedCost: '0.010000000',
		});
		assert.equal(create.options.qs, undefined);
		const key = create.options.headers['Idempotency-Key'];
		assert.match(key, /^n8n-[0-9a-f]{64}$/);

		const poll = first.api.calls.find((call) => call.key === 'GET /v1/tasks/sr_1');
		assert.ok(poll, 'the task is read on the unified endpoint');
		const download = first.api.calls.find((call) => call.key === 'GET /sr_1.png');
		assert.equal(download.kind, 'plain', 'output files are fetched without the API key');

		const [items] = first.output;
		assert.equal(items.length, 1);
		assert.equal(items[0].json.taskId, 'sr_1');
		assert.equal(items[0].json.settled, true);
		assert.equal(items[0].json.estimatedCost, '0.010000000');
		assert.equal(items[0].binary.data.mimeType, 'image/png');
		assert.equal(items[0].binary.data.fileName, 'sr_1.png');
		assert.deepEqual(items[0].pairedItem, { item: 0 });

		// Retry On Fail reruns the node in the same execution: same key, and the server hands back
		// the original task instead of creating a second one.
		const second = await runOnce(server);
		assert.equal(creates(second.api)[0].options.headers['Idempotency-Key'], key);
		assert.equal(second.output[0][0].json.taskId, 'sr_1');
		assert.equal(server.created(), 1);
	});

	it('stops before creating anything when the worst case is above the limit', async () => {
		const server = taskServer({ quote: { amountUsd: '1.500000000', maxAmountUsd: '2.500000000' } });
		const api = fakeApi(server.routes);
		await assert.rejects(runNode(fakeExecuteContext({ params: imageParams(), api })), (error) => {
			assert.match(error.message, /could cost up to \$2\.50, above the limit of \$2\.00/);
			assert.match(error.message, /Nothing was created or charged/);
			return true;
		});
		assert.equal(creates(api).length, 0);
	});

	for (const [label, quote] of [
		['a missing amount', { unit: 'per_image' }],
		['a zero amount', { amountUsd: '0.000000000', amount: '0.000000000' }],
		['a malformed amount', { amountUsd: 'n/a', amount: 'n/a' }],
	]) {
		it(`fails closed on ${label}`, async () => {
			const api = fakeApi(taskServer({ quote }).routes);
			await assert.rejects(
				runNode(fakeExecuteContext({ params: imageParams(), api })),
				/no usable price/,
			);
			assert.equal(creates(api).length, 0);
		});
	}

	it('refuses a limit of 0 before calling the API, unless Allow Any Price is on', async () => {
		const api = fakeApi(taskServer().routes);
		await assert.rejects(
			runNode(fakeExecuteContext({ params: imageParams({ maxCost: 0 }), api })),
			/Allow Any Price/,
		);
		assert.equal(api.calls.length, 0);

		const server = taskServer({ quote: { amountUsd: '25.000000000' } });
		const open = fakeApi(server.routes);
		const [items] = await runNode(
			fakeExecuteContext({ params: imageParams({ maxCost: 0, allowAnyPrice: true }), api: open }),
		);
		assert.equal(items[0].json.taskId, 'sr_1');
		assert.equal(creates(open)[0].options.body.expectedCost, '25.000000000');
	});

	it('still requires a usable quote with Allow Any Price', async () => {
		const api = fakeApi(taskServer({ quote: {} }).routes);
		await assert.rejects(
			runNode(fakeExecuteContext({ params: imageParams({ allowAnyPrice: true }), api })),
			/no usable price/,
		);
		assert.equal(creates(api).length, 0);
	});

	it('fails on a price change (409) and never resubmits or quotes again', async () => {
		const server = taskServer();
		server.routes['POST /v1/tasks'] = [openAIError(409, 'review the updated price')];
		const api = fakeApi(server.routes);
		await assert.rejects(runNode(fakeExecuteContext({ params: imageParams(), api })), (error) => {
			assert.equal(error.message, 'review the updated price');
			assert.match(error.description, /never resubmits at a higher price/);
			assert.match(error.description, /Request ID: req_err/);
			assert.equal(error.context.sparkrayErrorKind, 'price_changed');
			assert.equal(error.context.httpStatus, 409);
			return true;
		});
		assert.equal(creates(api).length, 1);
		assert.equal(api.calls.filter((call) => call.key === 'POST /api/v1/jobs/quote').length, 1);
	});

	it('fails closed when pricing is unavailable (503), after bounded retries of the free quote', async () => {
		const server = taskServer();
		const unavailable = response(
			503,
			{ code: 503, msg: 'pricing is temporarily unavailable; please retry shortly', request_id: 'req_q' },
			{ 'retry-after': '0' },
		);
		server.routes['POST /api/v1/jobs/quote'] = () => unavailable;
		const api = fakeApi(server.routes);
		await assert.rejects(runNode(fakeExecuteContext({ params: imageParams(), api })), (error) => {
			assert.match(error.description, /price could not be checked, so nothing was created/);
			assert.match(error.description, /Request ID: req_q/);
			return true;
		});
		assert.equal(api.calls.filter((call) => call.key === 'POST /api/v1/jobs/quote').length, 3);
		assert.equal(creates(api).length, 0);
	});

	it('resends a create after a network error under the same key and creates once', async () => {
		const server = taskServer();
		const real = server.routes['POST /v1/tasks'];
		let attempts = 0;
		server.routes['POST /v1/tasks'] = (options, calls) => {
			attempts += 1;
			const answer = real(options, calls);
			if (attempts === 1) {
				// The server created the task, but the answer was lost on the way back.
				throw new Error('socket hang up');
			}
			return answer;
		};
		const api = fakeApi(server.routes);
		const [items] = await runNode(fakeExecuteContext({ params: imageParams(), api }));
		const sent = creates(api);
		assert.equal(sent.length, 2);
		assert.equal(sent[0].options.headers['Idempotency-Key'], sent[1].options.headers['Idempotency-Key']);
		assert.equal(server.created(), 1);
		assert.equal(items[0].json.taskId, 'sr_1');
	});

	it('changes the key when the quoted amount changes, so a changed request is never a 409', async () => {
		const keys = [];
		for (const amountUsd of ['0.010000000', '0.012000000']) {
			const api = fakeApi(taskServer({ quote: { amountUsd } }).routes);
			await runNode(fakeExecuteContext({ params: imageParams(), api }));
			keys.push(creates(api)[0].options.headers['Idempotency-Key']);
		}
		assert.notEqual(keys[0], keys[1]);
	});

	it('uses a custom idempotency key verbatim, and the server returns the existing task', async () => {
		const server = taskServer();
		const params = imageParams({ generateOptions: { idempotencyKey: 'order-1042' } });
		for (const executionId of ['exec-1', 'exec-2']) {
			const api = fakeApi(server.routes);
			const [items] = await runNode(fakeExecuteContext({ params, api, executionId }));
			assert.equal(creates(api)[0].options.headers['Idempotency-Key'], 'order-1042');
			assert.equal(items[0].json.taskId, 'sr_1');
		}
		assert.equal(server.created(), 1);
	});

	it('sends the webhook URL as webhookUrl and returns at once without waiting', async () => {
		const server = taskServer();
		const api = fakeApi(server.routes);
		const params = imageParams({
			generateOptions: { callbackUrl: 'https://hooks.example.com/sparkray', waitForCompletion: false },
		});
		const [items] = await runNode(fakeExecuteContext({ params, api }));
		assert.equal(creates(api)[0].options.body.webhookUrl, 'https://hooks.example.com/sparkray');
		assert.equal(items[0].json.taskId, 'sr_1');
		assert.equal(items[0].json.state, 'queued');
		assert.ok(!api.calls.some((call) => call.key === 'GET /v1/tasks/sr_1'));
	});
});

describe('Generate: waiting', () => {
	it('keeps polling a task under review (review_pending) until it finishes', async () => {
		const server = taskServer();
		const states = [
			taskRecord('sr_1', { state: 'queued', errorCode: 'review_pending', settled: false, output: undefined }),
			taskRecord('sr_1'),
		];
		const fallback = server.routes['GET *'];
		server.routes['GET *'] = (options, calls) =>
			new URL(options.url).pathname === '/v1/tasks/sr_1' ? response(200, states.shift()) : fallback(options, calls);
		const api = fakeApi(server.routes);
		const [items] = await runNode(fakeExecuteContext({ params: imageParams(), api }));
		assert.equal(items[0].json.state, 'succeeded');
		assert.equal(api.calls.filter((call) => call.key === 'GET /v1/tasks/sr_1').length, 2);
		assert.equal(creates(api).length, 1, 'a task under review is never resubmitted');
	});

	it('raises a wait timeout that carries the task ID, also as a Continue On Fail item', async () => {
		const running = taskRecord('sr_1', { state: 'running', settled: false, cost: '0.010000000', output: undefined });
		const params = imageParams({ generateOptions: { maxWaitTime: 1 } });
		const routes = () => {
			const server = taskServer({ records: { sr_1: running } });
			return server.routes;
		};
		await assert.rejects(runNode(fakeExecuteContext({ params, api: fakeApi(routes()) })), (error) => {
			assert.match(error.message, /Task sr_1 did not finish within the wait time/);
			assert.match(error.description, /Do not resubmit/);
			assert.equal(error.context.taskId, 'sr_1');
			return true;
		});
		const [items] = await runNode(
			fakeExecuteContext({ params, api: fakeApi(routes()), continueOnFail: true }),
		);
		assert.equal(items[0].json.taskId, 'sr_1');
		assert.match(items[0].json.error, /did not finish/);
	});

	it('turns a failed task into an error exposing errorCode, settled and cost', async () => {
		const failed = taskRecord('sr_1', {
			state: 'failed',
			errorCode: 'submission_rejected',
			errorMessage: 'Rejected',
			settled: true,
			cost: '0.000000000',
			output: undefined,
		});
		const routes = () => taskServer({ records: { sr_1: failed } }).routes;
		await assert.rejects(
			runNode(fakeExecuteContext({ params: imageParams(), api: fakeApi(routes()) })),
			(error) => {
				assert.match(error.message, /submission_rejected: Rejected/);
				assert.match(error.description, /reservation was released/);
				assert.match(error.description, /Final charge: \$0\.00/);
				assert.equal(error.context.settled, true);
				return true;
			},
		);
		const [items] = await runNode(
			fakeExecuteContext({ params: imageParams(), api: fakeApi(routes()), continueOnFail: true }),
		);
		assert.deepEqual(
			{ taskId: items[0].json.taskId, errorCode: items[0].json.errorCode, settled: items[0].json.settled, cost: items[0].json.cost },
			{ taskId: 'sr_1', errorCode: 'submission_rejected', settled: true, cost: '0.000000000' },
		);
	});

	it('does not download from a succeeded task whose content was purged', async () => {
		const purged = taskRecord('sr_1', { contentState: 'purged', output: undefined });
		const api = fakeApi(taskServer({ records: { sr_1: purged } }).routes);
		const [items] = await runNode(fakeExecuteContext({ params: imageParams(), api }));
		assert.equal(items[0].json.contentState, 'purged');
		assert.equal(items[0].binary, undefined);
	});

	it('retries a poll that answers 429 without Retry-After', async () => {
		const server = taskServer();
		const fallback = server.routes['GET *'];
		let polls = 0;
		server.routes['GET *'] = (options, calls) => {
			if (new URL(options.url).pathname === '/v1/tasks/sr_1' && polls++ === 0) {
				return openAIError(429, 'rate limit exceeded', 'rate_limit_exceeded', 'rate_limit_error');
			}
			return fallback(options, calls);
		};
		const api = fakeApi(server.routes);
		const [items] = await runNode(fakeExecuteContext({ params: imageParams(), api }));
		assert.equal(items[0].json.state, 'succeeded');
		assert.equal(polls, 2);
	});
});

describe('Generate: several items', () => {
	const params = (itemIndex) => imageParams({ maxCost: itemIndex === 1 ? 0.001 : 2 });

	it('fails only the over-cap item with Continue On Fail, keeping pairedItem right', async () => {
		const server = taskServer();
		const api = fakeApi(server.routes);
		const items = [{ json: {} }, { json: {} }, { json: {} }];
		const [out] = await runNode(fakeExecuteContext({ params, api, items, continueOnFail: true }));
		assert.equal(out.length, 3);
		assert.deepEqual(out.map((item) => item.pairedItem), [{ item: 0 }, { item: 1 }, { item: 2 }]);
		assert.equal(out[0].json.taskId, 'sr_1');
		assert.match(out[1].json.error, /above the limit/);
		assert.equal(out[1].json.spendRefusal, 'over_limit');
		assert.equal(out[2].json.taskId, 'sr_2');
		assert.equal(server.created(), 2);
	});

	it('stops at the failing item without Continue On Fail, naming the item', async () => {
		const server = taskServer();
		const api = fakeApi(server.routes);
		const items = [{ json: {} }, { json: {} }, { json: {} }];
		await assert.rejects(runNode(fakeExecuteContext({ params, api, items })), (error) => {
			assert.match(error.message, /above the limit/);
			assert.equal(error.context.itemIndex, 1);
			return true;
		});
		// Under default sliding concurrency, fail-fast aborts before unsubmitted siblings charge.
		assert.equal(server.created(), 0);

		// With concurrency=1, item 0 completes and item 1 stops before item 2 starts.
		const serialServer = taskServer();
		const serialApi = fakeApi(serialServer.routes);
		const serialParams = (itemIndex) =>
			imageParams({ maxCost: itemIndex === 1 ? 0.001 : 2, generateOptions: { concurrency: 1 } });
		await assert.rejects(runNode(fakeExecuteContext({ params: serialParams, api: serialApi, items })), (error) => {
			assert.match(error.message, /above the limit/);
			assert.equal(error.context.itemIndex, 1);
			return true;
		});
		assert.equal(serialServer.created(), 1);
	});

	it('re-running after a partial failure creates only the missing tasks', async () => {
		const server = taskServer();
		const items = [{ json: {} }, { json: {} }];
		// First run: item 1 hits a balance error.
		const balance = server.routes['POST /v1/tasks'];
		let calls = 0;
		server.routes['POST /v1/tasks'] = (options, all) =>
			calls++ === 1 ? openAIError(402, 'insufficient balance') : balance(options, all);
		await assert.rejects(
			runNode(fakeExecuteContext({ params: imageParams(), api: fakeApi(server.routes), items })),
			/insufficient balance/,
		);
		assert.equal(server.created(), 1);
		// Retry On Fail (same execution): item 0 gets its original task back, item 1 is created now.
		server.routes['POST /v1/tasks'] = balance;
		const [out] = await runNode(
			fakeExecuteContext({ params: imageParams(), api: fakeApi(server.routes), items }),
		);
		assert.deepEqual(out.map((item) => item.json.taskId), ['sr_1', 'sr_2']);
		assert.equal(server.created(), 2);
	});
});

describe('Generate: uploads and inputs', () => {
	it('uploads a binary input in three steps and keys the request by the file bytes', async () => {
		const keys = [];
		for (const attempt of [1, 2]) {
			const api = fakeApi({
				[`GET /api/v1/models/${I2V}`]: [modelResponse(I2V)],
				'POST /api/v1/common/upload-url': [
					response(
						200,
						envelope({
							fileId: `fil_${attempt}`,
							key: `uploads/fil_${attempt}`,
							uploadUrl: `https://upload.test/put/${attempt}`,
							method: 'PUT',
							headers: { 'Content-Type': 'image/png', 'Content-Length': String(PNG.length) },
							expiresAt: '2026-12-12T11:00:00Z',
							maxBytes: 10485760,
						}),
					),
				],
				[`PUT /put/${attempt}`]: [response(200, '')],
				[`POST /api/v1/files/fil_${attempt}/commit`]: [
					response(200, envelope({ fileId: `fil_${attempt}`, status: 'ready', uri: `sparkray://f/fil_${attempt}` })),
				],
				'POST /api/v1/jobs/quote': [response(200, envelope({ amountUsd: '0.060000000' }))],
				'POST /v1/tasks': [
					response(202, { taskId: 'sr_v', id: 'sr_v', model: I2V, state: 'queued', estimatedCost: '0.060000000', createdAt: CREATED_AT }),
				],
			});
			const items = [
				{
					json: {},
					binary: {
						photo: { data: PNG.toString('base64'), mimeType: 'image/png', fileName: 'start.png' },
					},
				},
			];
			const params = {
				resource: 'video',
				operation: 'generate',
				model: { mode: 'id', value: I2V },
				prompt: 'The camera slowly pushes in',
				mediaInputs: { input: [{ field: 'image_url', source: 'binary', binaryProperty: 'photo' }] },
				modelParameters: { mappingMode: 'defineBelow', value: { resolution: '480p' }, schema: [] },
				additionalParameters: '{}',
				maxCost: 2,
				generateOptions: { waitForCompletion: false },
			};
			// Each attempt uses a different API key, so the upload cache cannot hand back the
			// first URI and the second attempt really uploads again.
			const context = fakeExecuteContext({ params, api, items });
			context.getCredentials = async () => ({
				apiKey: `sk-sr-test_000${attempt}`,
				baseUrl: 'https://api.test',
			});
			const [out] = await runNode(context);

			const put = api.calls.find((call) => call.key === `PUT /put/${attempt}`);
			assert.equal(put.kind, 'plain', 'the signed upload URL gets no API key');
			assert.equal(put.options.headers['Content-Type'], 'image/png');
			assert.ok(Buffer.isBuffer(put.options.body));
			const create = api.calls.find((call) => call.key === 'POST /v1/tasks');
			assert.equal(create.options.body.input.image_url, `sparkray://f/fil_${attempt}`);
			assert.equal(out[0].json.taskId, 'sr_v');
			keys.push(create.options.headers['Idempotency-Key']);
		}
		// Different URIs, same bytes: the key stays the same, so SparkRay can tell it is a resend.
		assert.equal(keys[0], keys[1]);
	});

	it('reports a missing required file before spending anything', async () => {
		const api = fakeApi({ [`GET /api/v1/models/${I2V}`]: [modelResponse(I2V)] });
		const params = {
			resource: 'video',
			operation: 'generate',
			model: { mode: 'id', value: I2V },
			prompt: 'x',
			mediaInputs: {},
			modelParameters: { mappingMode: 'defineBelow', value: {}, schema: [] },
			additionalParameters: '{}',
			maxCost: 2,
			generateOptions: {},
		};
		await assert.rejects(runNode(fakeExecuteContext({ params, api })), /needs 'image_url'/);
		assert.equal(api.calls.length, 1);
	});
});

describe('Model > Get Quote', () => {
	it('returns the quote fields as they come and creates nothing', async () => {
		const api = fakeApi({
			[`GET /api/v1/models/${T2I}`]: [modelResponse(T2I)],
			'POST /api/v1/jobs/quote': [quoteResponse({ amountUsd: '0.010000000', amount: '0.010000000', unit: 'per_image', quantity: '1' })],
		});
		const params = { ...imageParams(), resource: 'model', operation: 'getQuote' };
		const [items] = await runNode(fakeExecuteContext({ params, api }));
		assert.equal(items[0].json.amountUsd, '0.010000000');
		assert.equal(items[0].json.quantity, '1');
		assert.equal(api.calls.length, 2);
	});
});

describe('Task operations', () => {
	const taskParams = (operation, extra = {}) => ({ resource: 'task', operation, taskId: 'sr_1', taskOptions: {}, ...extra });

	it('Get reads the unified endpoint and can wait and download', async () => {
		const api = fakeApi(taskServer({ records: { sr_1: taskRecord('sr_1') } }).routes);
		const [items] = await runNode(fakeExecuteContext({ params: taskParams('get'), api }));
		assert.equal(api.calls[0].key, 'GET /v1/tasks/sr_1');
		assert.equal(items[0].json.taskId, 'sr_1');
		assert.equal(items[0].binary.data.fileName, 'sr_1.png');
	});

	it('Get surfaces a missing read_tasks permission without suggesting a top-up', async () => {
		const api = fakeApi({
			'GET /v1/tasks/sr_1': [openAIError(403, 'forbidden', 'forbidden', 'permission_error')],
		});
		await assert.rejects(runNode(fakeExecuteContext({ params: taskParams('get'), api })), (error) => {
			assert.match(error.description, /lacks the read_tasks permission/);
			assert.doesNotMatch(error.description, /Add funds/);
			return true;
		});
		assert.equal(api.calls.length, 1, '403 is never retried');
	});

	it('Get Many follows next_cursor and keeps the filters on every page', async () => {
		const page = (ids, next) => response(200, { object: 'list', data: ids.map((id) => taskRecord(id)), has_more: next !== '', next_cursor: next });
		const api = fakeApi({ 'GET /v1/tasks': [page(['sr_3', 'sr_2'], 'c1'), page(['sr_1'], '')] });
		const params = {
			resource: 'task',
			operation: 'getAll',
			returnAll: true,
			taskFilters: { state: ['succeeded', 'failed'], model: `${T2I}, ${I2V}`, from: '2026-12-01' },
		};
		const [items] = await runNode(fakeExecuteContext({ params, api }));
		assert.deepEqual(items.map((item) => item.json.taskId), ['sr_3', 'sr_2', 'sr_1']);
		assert.deepEqual(api.calls[0].options.qs, { state: 'succeeded,failed', model: `${T2I},${I2V}`, from: '2026-12-01', limit: 100 });
		assert.equal(api.calls[1].options.qs.cursor, 'c1');
		assert.equal(api.calls[1].options.qs.state, 'succeeded,failed');
	});

	it('Get Many stops at the limit', async () => {
		const api = fakeApi({
			'GET /v1/tasks': [response(200, { object: 'list', data: [taskRecord('sr_3'), taskRecord('sr_2')], has_more: true, next_cursor: 'c1' })],
		});
		const params = { resource: 'task', operation: 'getAll', returnAll: false, limit: 2, taskFilters: {} };
		const [items] = await runNode(fakeExecuteContext({ params, api }));
		assert.equal(items.length, 2);
		assert.equal(api.calls.length, 1);
		assert.equal(api.calls[0].options.qs.limit, 2);
	});

	it('Delete Content calls DELETE /v1/tasks/{id}/content', async () => {
		const purged = { taskId: 'sr_1', contentState: 'purged', contentRemovedBy: 'user', purgedAt: CREATED_AT, billingRetained: true, mediaDeletionPending: false };
		const api = fakeApi({ 'DELETE /v1/tasks/sr_1/content': [response(200, purged)] });
		const [items] = await runNode(fakeExecuteContext({ params: taskParams('purge'), api }));
		assert.deepEqual(items[0].json, purged);
	});

	it('Download Output fetches a fresh link by output key', async () => {
		const record = taskRecord('sr_1', { output: { assets: [{ key: 'out/0.png', mime: 'image/png' }] } });
		const api = fakeApi({
			'GET /v1/tasks/sr_1': [response(200, record)],
			'POST /api/v1/common/download-url': [response(200, envelope({ key: 'out/0.png', url: 'https://files.test/fresh.png', expiresAt: CREATED_AT }))],
			'GET /fresh.png': [response(200, PNG, { 'content-type': 'image/png' })],
		});
		const [items] = await runNode(
			fakeExecuteContext({ params: taskParams('downloadOutput', { outputBinaryPropertyName: 'file' }), api }),
		);
		assert.deepEqual(api.calls[1].options.body, { taskId: 'sr_1', key: 'out/0.png' });
		assert.equal(items[0].binary.file.mimeType, 'image/png');
	});

	it('Download Output refuses a task without files', async () => {
		const api = fakeApi({ 'GET /v1/tasks/sr_1': [response(200, taskRecord('sr_1', { contentState: 'expired', output: undefined }))] });
		await assert.rejects(
			runNode(fakeExecuteContext({ params: taskParams('downloadOutput'), api })),
			/has no files to download/,
		);
	});

	describe('Retry (guarded)', () => {
		const source = taskRecord('sr_1', { state: 'failed', input: { prompt: 'a red bicycle' } });
		const routes = (quote) => ({
			'GET /v1/tasks/sr_1': [response(200, source)],
			'POST /api/v1/jobs/quote': [quoteResponse(quote)],
			'POST /api/v1/jobs/retry': [response(200, envelope({ taskId: 'sr_2', sourceTaskId: 'sr_1', state: 'queued', estimatedCost: '0.010000000' }))],
		});

		it('quotes the stored input and sends expectedCost with an Idempotency-Key', async () => {
			const api = fakeApi(routes({ amountUsd: '0.010000000' }));
			const [items] = await runNode(
				fakeExecuteContext({ params: taskParams('retry', { maxCost: 1, allowAnyPrice: false }), api }),
			);
			assert.deepEqual(api.calls[1].options.body, { model: T2I, input: { prompt: 'a red bicycle' } });
			const retry = api.calls[2];
			assert.deepEqual(retry.options.body, { taskId: 'sr_1', expectedCost: '0.010000000' });
			assert.match(retry.options.headers['Idempotency-Key'], /^n8n-[0-9a-f]{64}$/);
			assert.equal(items[0].json.taskId, 'sr_2');
		});

		it('creates nothing when the retry is over the limit', async () => {
			const api = fakeApi(routes({ amountUsd: '3.000000000' }));
			await assert.rejects(
				runNode(fakeExecuteContext({ params: taskParams('retry', { maxCost: 1 }), api })),
				/above the limit/,
			);
			assert.ok(!api.calls.some((call) => call.key === 'POST /api/v1/jobs/retry'));
		});

		it('creates nothing when the stored input is gone and the retry cannot be priced', async () => {
			const api = fakeApi({ 'GET /v1/tasks/sr_1': [response(200, taskRecord('sr_1', { input: undefined }))] });
			await assert.rejects(
				runNode(fakeExecuteContext({ params: taskParams('retry', { maxCost: 1 }), api })),
				/cannot be priced/,
			);
			assert.equal(api.calls.length, 1);
		});
	});
});

describe('Account', () => {
	it('Get Balance reads the balance', async () => {
		const balance = { balance: '12.500000000', available: '12.500000000', held: '0.100000000', currency: 'USD' };
		const api = fakeApi({ 'GET /api/v1/chat/credit': [response(200, envelope(balance))] });
		const [items] = await runNode(
			fakeExecuteContext({ params: { resource: 'account', operation: 'getBalance' }, api }),
		);
		assert.deepEqual(items[0].json, balance);
	});

	it('Get Usage passes the filters', async () => {
		const api = fakeApi({ 'GET /api/v1/usage': [response(200, envelope({ from: '2026-12-01', to: '2026-12-12', timeZone: 'UTC', totalCalls: 3, totalSpend: '0.030000000' }))] });
		const params = { resource: 'account', operation: 'getUsage', usageFilters: { from: '2026-12-01', to: '2026-12-12', state: ['succeeded'] } };
		const [items] = await runNode(fakeExecuteContext({ params, api }));
		assert.deepEqual(api.calls[0].options.qs, { from: '2026-12-01', to: '2026-12-12', state: 'succeeded' });
		assert.equal(items[0].json.totalCalls, 3);
	});
});

describe('Chat', () => {
	const params = {
		resource: 'chat',
		operation: 'message',
		model: { mode: 'list', value: 'deepseek/v4.1-flash/chat' },
		chatPrompt: 'Write a tagline for a coffee shop',
		simplifyOutput: true,
		chatOptions: { systemMessage: 'Be brief.', maxTokens: 64, additionalBody: '{"top_k": 20}' },
	};
	const answer = response(
		200,
		{
			model: 'deepseek/v4.1-flash/chat',
			choices: [{ message: { role: 'assistant', content: 'Fresh beans, slow mornings.' }, finish_reason: 'stop' }],
			usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
		},
		{ 'x-sparkray-task-id': 'sr_c' },
	);

	it('sends an OpenAI-shaped request and simplifies the answer', async () => {
		const api = fakeApi({ 'POST /v1/chat/completions': [answer] });
		const [items] = await runNode(fakeExecuteContext({ params, api }));
		const call = api.calls[0];
		assert.deepEqual(call.options.body, {
			model: 'deepseek/v4.1-flash/chat',
			messages: [
				{ role: 'system', content: 'Be brief.' },
				{ role: 'user', content: 'Write a tagline for a coffee shop' },
			],
			max_tokens: 64,
			top_k: 20,
		});
		assert.equal(call.options.headers['Idempotency-Key'], undefined);
		assert.deepEqual(items[0].json, {
			text: 'Fresh beans, slow mornings.',
			model: 'deepseek/v4.1-flash/chat',
			finishReason: 'stop',
			usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
			taskId: 'sr_c',
		});
	});

	it('resends a rate-limited chat request but never a 503, which could be a second paid call', async () => {
		const limited = fakeApi({
			'POST /v1/chat/completions': [
				response(429, { error: { message: 'rate limit', type: 'rate_limit_error', code: 'rate_limit_exceeded' } }, { 'retry-after': '0' }),
				answer,
			],
		});
		await runNode(fakeExecuteContext({ params, api: limited }));
		assert.equal(limited.calls.length, 2);

		const down = fakeApi({
			'POST /v1/chat/completions': [
				response(503, { error: { message: 'this model is temporarily unavailable; please retry shortly', type: 'api_error', code: 'unavailable' } }, { 'x-sparkray-request-id': 'req_c' }),
			],
		});
		await assert.rejects(runNode(fakeExecuteContext({ params, api: down })), (error) => {
			assert.match(error.description, /Request ID: req_c/);
			return true;
		});
		assert.equal(down.calls.length, 1);
	});
});

describe('Package metadata', () => {
	it('keeps the User-Agent version in step with package.json', () => {
		const { PACKAGE_VERSION } = require('../dist/nodes/SparkRay/shared/constants.js');
		assert.equal(PACKAGE_VERSION, require('../package.json').version);
	});

	it('uses a credential name that cannot collide with other SparkRay-named packages', () => {
		const { SparkRayApi } = require('../dist/credentials/SparkRayApi.credentials.js');
		const credential = new SparkRayApi();
		assert.equal(credential.name, 'sparkRayApi');
		assert.notEqual(credential.name, 'sparkrayApi');
	});

	it('tests the credential on the free model list, which needs no key permission', () => {
		const { SparkRayApi } = require('../dist/credentials/SparkRayApi.credentials.js');
		const { test } = new SparkRayApi();
		assert.equal(test.request.url, '/v1/models');
		assert.equal(test.request.method, 'GET');
		assert.deepEqual(test.rules.map((rule) => rule.properties.value), [401, 403]);
	});
});

describe('Library, remote import and paid rewrites', () => {
	const run = (params, api) => runNode(fakeExecuteContext({ params, api }));
	const ok = (data) => response(200, envelope(data));

	it('lists, gets and deletes a saved asset and reads storage limits', async () => {
		const api = fakeApi({
			'GET /api/v1/assets': ({ qs }) => {
				assert.deepEqual(qs, { q: 'cat', kind: 'image', favorite: 'false' });
				return ok({ items: [{ id: 'ast_1' }, { id: 'ast_2' }] });
			},
			'GET /api/v1/assets/ast_1': () => ok({ id: 'ast_1' }),
			'DELETE /api/v1/assets/ast_1': () => ok({ deleted: true }),
			'GET /api/v1/assets/usage': () => ok({ count: 2 }),
		});
		const params = { resource: 'asset', assetId: 'sparkray://a/ast_1' };
		const [items] = await run({ ...params, operation: 'getAll', assetQuery: 'cat', assetFilters: { kind: 'image', favorite: false }, limit: 1 }, api);
		assert.equal(items.length, 1);
		for (const [operation, field, value] of [['get', 'id', 'ast_1'], ['usage', 'count', 2], ['delete', 'deleted', true]]) {
			const [[item]] = await run({ ...params, operation }, api);
			assert.equal(item.json[field], value);
		}
		await assert.rejects(run({ ...params, operation: 'delete', assetId: '..' }, api), /valid library ID/);
	});

	it('paginates Cast only and fetches character metadata', async () => {
		const api = fakeApi({
			'GET /api/v1/assets/entities': ({ qs }) => {
				assert.equal(qs.kind, 'character');
				return ok(qs.cursor ? { items: [{ id: 'two' }] } : { items: [{ id: 'one' }], nextCursor: 'next' });
			},
			'GET /api/v1/assets/entities/one': () => ok({ kind: 'character', name: 'Kai' }),
		});
		const [items] = await run({ resource: 'character', operation: 'getAll', returnAll: true }, api);
		assert.deepEqual(items.map(i => i.json.id), ['one', 'two']);
		const [[item]] = await run({ resource: 'character', operation: 'get', entityId: 'one' }, api);
		assert.equal(item.json.name, 'Kai');
	});

	it('imports public media and weights without local file access', async () => {
		const params = { resource: 'file', operation: 'import', fileUrl: 'https://example.com/w.safetensors' };
		const api = fakeApi({ 'POST /api/v1/files/import': ({ body }) => {
			assert.deepEqual(body, { url: params.fileUrl });
			return ok({ uri: 'sparkray://f/fil_1' });
		} });
		const [[item]] = await run(params, api);
		assert.equal(item.json.uri, 'sparkray://f/fil_1');
		await assert.rejects(run({ ...params, fileUrl: 'file:///etc' }, api), /HTTPS/);
	});

	it('requires consent and an anonymous, affordable offer before the idempotent rewrite', async () => {
		const params = { resource: 'prompt', operation: 'enhance', enhancePrompt: 'sun', enhanceMaxCost: 0.01 };
		const api = fakeApi({
			'GET /console/v1/catalog/prompt-enhance': () => ok({ available: true, maxCostUsd: '0.010' }),
			'POST /api/v1/prompts/enhance': ({ headers, body }) => {
				assert.ok(headers['Idempotency-Key']);
				assert.deepEqual(body, { prompt: 'sun', task: 'text-to-image', approach: 'balanced' });
				return ok({ prompt: 'sunrise', costUsd: '0.005' });
			},
		});
		await assert.rejects(run(params, api), /Approve/);
		assert.equal(api.calls.length, 0);
		params.approveEnhance = true;
		await assert.rejects(run({ ...params, enhanceMaxCost: 0.001 }, api));
		assert.equal(api.calls.length, 1);
		assert.equal(api.calls[0].kind, 'plain');
		const [[item]] = await run(params, api);
		assert.equal(item.json.prompt, 'sunrise');
	});
});
