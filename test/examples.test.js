'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');

const dir = path.join(__dirname, '..', 'examples');
const files = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));

/** Every route of the public contract an example may call (path parameters as patterns). */
const CONTRACT_ROUTES = [
	['GET', /^\/v1\/tasks$/],
	['POST', /^\/v1\/tasks$/],
	['GET', /^\/v1\/tasks\/[^/]+$/],
	['DELETE', /^\/v1\/tasks\/[^/]+\/content$/],
	['POST', /^\/api\/v1\/jobs\/quote$/],
	['POST', /^\/api\/v1\/jobs\/retry$/],
	['GET', /^\/api\/v1\/chat\/credit$/],
	['GET', /^\/api\/v1\/usage$/],
	['GET', /^\/api\/v1\/models$/],
	['GET', /^\/v1\/models$/],
	['POST', /^\/api\/v1\/common\/upload-url$/],
	['POST', /^\/api\/v1\/files\/[^/]+\/commit$/],
	['POST', /^\/api\/v1\/common\/download-url$/],
	['POST', /^\/v1\/chat\/completions$/],
];

const STALE = /quoteId|maxCharge|estimatedCost|recordInfo|jobs\/createTask|callBackUrl|X-SparkRay-Retention|\/v1beta\/|assets\/entities|credits/i;
const KEY_LIKE = /sk-sr-[A-Za-z0-9_]{6,}|Bearer\s+[A-Za-z0-9._-]{8,}/;

const load = (name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
const byName = (workflow, name) => workflow.nodes.find((node) => node.name === name);

describe('examples', () => {
	it('has the documented templates', () => {
		assert.deepEqual(files.sort(), [
			'http-request-chat.json',
			'http-request-image.json',
			'http-request-webhook.json',
		]);
	});

	for (const name of files) {
		describe(name, () => {
			const text = fs.readFileSync(path.join(dir, name), 'utf8');
			const workflow = load(name);

			it('is an importable workflow: unique node names and connections between existing nodes', () => {
				assert.equal(typeof workflow.name, 'string');
				assert.ok(Array.isArray(workflow.nodes) && workflow.nodes.length > 0);
				const names = workflow.nodes.map((node) => node.name);
				assert.equal(new Set(names).size, names.length);
				for (const node of workflow.nodes) {
					assert.match(node.type, /^n8n-nodes-base\./, `${node.name} uses a core node`);
					assert.equal(typeof node.typeVersion, 'number');
					assert.ok(Array.isArray(node.position));
				}
				for (const [source, outputs] of Object.entries(workflow.connections)) {
					assert.ok(names.includes(source), `connection from unknown node ${source}`);
					for (const branch of outputs.main) {
						for (const target of branch) {
							assert.ok(names.includes(target.node), `connection to unknown node ${target.node}`);
						}
					}
				}
			});

			it('holds credential placeholders only, and nothing that looks like a key', () => {
				assert.doesNotMatch(text, KEY_LIKE);
				for (const node of workflow.nodes) {
					for (const credential of Object.values(node.credentials ?? {})) {
						assert.equal(credential.id, '');
					}
				}
			});

			it('uses no field or route that the API does not have', () => {
				assert.doesNotMatch(text, STALE);
			});

			it('calls only routes of the contract, with the key only on api.sparkray.ai', () => {
				for (const node of workflow.nodes.filter((n) => n.type === 'n8n-nodes-base.httpRequest')) {
					const { url, method = 'GET', authentication } = node.parameters;
					const match = /^=?https:\/\/api\.sparkray\.ai(\/[^?{]*(?:\{\{[^}]*\}\}[^?{]*)*)/.exec(url);
					if (!match) {
						assert.equal(authentication, undefined, `${node.name} sends no key to a non-API URL`);
						continue;
					}
					const route = match[1].replace(/\{\{[^}]*\}\}/g, 'x');
					assert.ok(
						CONTRACT_ROUTES.some(([m, pattern]) => m === method && pattern.test(route)),
						`${node.name}: ${method} ${route} is not in the contract`,
					);
					assert.equal(authentication, 'genericCredentialType');
				}
			});
		});
	}

	it('keeps every paid step behind an explicit opt-in that is off by default', () => {
		for (const [name, paid] of [
			['http-request-image.json', 'Create Task'],
			['http-request-chat.json', 'Chat Completion'],
		]) {
			const workflow = load(name);
			const settings = byName(workflow, 'Settings').parameters.assignments.assignments;
			assert.equal(settings.find((field) => field.name === 'runPaidStep').value, false);
			const gate = workflow.connections['Paid Run Allowed?'].main;
			assert.deepEqual(gate[0].map((target) => target.node), [paid]);
			const feeding = Object.entries(workflow.connections)
				.filter(([, outputs]) => outputs.main.some((branch) => branch.some((t) => t.node === paid)))
				.map(([source]) => source);
			assert.deepEqual(feeding, ['Paid Run Allowed?'], `${paid} is reachable only through the gate`);
		}
	});

	it('creates the image task with the quoted amount as expectedCost and an Idempotency-Key', () => {
		const create = byName(load('http-request-image.json'), 'Create Task').parameters;
		assert.equal(create.url, 'https://api.sparkray.ai/v1/tasks');
		assert.match(create.jsonBody, /expectedCost: \$json\.expectedCost/);
		assert.equal(create.headerParameters.parameters[0].name, 'Idempotency-Key');
	});
});

describe('Check Price code node of the image template', () => {
	const code = byName(load('http-request-image.json'), 'Check Price').parameters.jsCode;
	const run = (quote, settings = {}) => {
		const values = {
			model: 'alibaba/z-image-turbo/text-to-image',
			prompt: 'a cup',
			aspectRatio: '1:1',
			maxCostUsd: 0.5,
			runPaidStep: false,
			...settings,
		};
		const $ = (node) => {
			assert.equal(node, 'Settings');
			return { first: () => ({ json: values }) };
		};
		const $input = { first: () => ({ json: { code: 200, msg: 'success', data: quote } }) };
		return new Function('$', '$input', code)($, $input);
	};

	it('passes a usable quote through with the exact amount as expectedCost', () => {
		const [item] = run({ amountUsd: '0.010000000', amount: '0.010000000' });
		assert.deepEqual(item.json, {
			model: 'alibaba/z-image-turbo/text-to-image',
			input: { prompt: 'a cup', aspect_ratio: '1:1' },
			expectedCost: '0.010000000',
			worstCaseUsd: '0.010000000',
			runPaidStep: false,
		});
	});

	for (const [label, quote] of [
		['missing', {}],
		['zero', { amountUsd: '0' }],
		['malformed', { amountUsd: '1e-2' }],
		['negative', { amountUsd: '-1' }],
	]) {
		it(`fails closed on a ${label} amount`, () => {
			assert.throws(() => run(quote), /no usable price/);
		});
	}

	it('stops a worst case above maxCostUsd, and a limit of 0', () => {
		assert.throws(() => run({ amountUsd: '0.4', maxAmountUsd: '0.6' }), /could cost up to \$0\.600000000/);
		assert.throws(() => run({ amountUsd: '0.4' }, { maxCostUsd: 0 }), /above 0/);
		assert.equal(run({ amountUsd: '0.5' })[0].json.expectedCost, '0.5');
	});
});
