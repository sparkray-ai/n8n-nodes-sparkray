'use strict';

const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { describe, it } = require('node:test');

const { dist } = require('./helpers');
const { signPayload, verifySignature } = require(dist('nodes', 'SparkRay', 'shared', 'webhook.js'));
const { SparkRayTrigger } = require(dist('nodes', 'SparkRay', 'SparkRayTrigger.node.js'));

const SECRET = 'whsec_test_0000';
const OLD_SECRET = 'whsec_test_old_0000';
const NOW_MS = Date.parse('2026-12-12T12:00:00Z');
const TS = String(NOW_MS / 1000);
// Key order and spacing that a JSON re-serialization would not reproduce.
const RAW = Buffer.from('{"event":"task.succeeded", "taskId":"sr_1","model":"m","state":"succeeded","settled":true,"cost":"0.010000000","createdAt":"2026-12-12T11:59:00Z"}');

const v1 = (secret, ts = TS, body = RAW) =>
	`v1=${createHmac('sha256', secret).update(`${ts}.${body.toString('utf8')}`).digest('hex')}`;

describe('verifySignature', () => {
	const base = { secret: SECRET, rawBody: RAW, timestamp: TS, signature: v1(SECRET), nowMs: NOW_MS };

	it('signs hex(HMAC-SHA256(secret, "<ts>.<raw body>"))', () => {
		assert.equal(`v1=${signPayload(SECRET, TS, RAW)}`, v1(SECRET));
	});

	it('accepts a valid signature over the raw bytes', () => {
		assert.deepEqual(verifySignature(base), { ok: true });
	});

	it('rejects the same payload re-serialized', () => {
		const reparsed = Buffer.from(JSON.stringify(JSON.parse(RAW.toString('utf8'))));
		assert.equal(verifySignature({ ...base, rawBody: reparsed }).ok, false);
	});

	it('accepts the previous-signature header during a secret rotation', () => {
		// The receiver still holds the old secret; only the previous header matches it.
		const result = verifySignature({
			...base,
			secret: OLD_SECRET,
			signature: v1(SECRET),
			previousSignature: v1(OLD_SECRET),
		});
		assert.deepEqual(result, { ok: true });
	});

	it('rejects a wrong secret, a tampered body and a missing or malformed header', () => {
		assert.equal(verifySignature({ ...base, secret: 'other' }).ok, false);
		assert.equal(verifySignature({ ...base, rawBody: Buffer.concat([RAW, Buffer.from(' ')]) }).ok, false);
		assert.equal(verifySignature({ ...base, signature: undefined }).ok, false);
		assert.equal(verifySignature({ ...base, signature: v1(SECRET).slice(3) }).ok, false);
		assert.equal(verifySignature({ ...base, signature: 'v1=zz' }).ok, false);
		assert.equal(verifySignature({ ...base, signature: 'v1=abcd' }).ok, false);
		assert.equal(verifySignature({ ...base, secret: '' }).ok, false);
	});

	it('enforces the timestamp tolerance (default 300 s) in both directions', () => {
		assert.equal(verifySignature({ ...base, nowMs: NOW_MS + 300_000 }).ok, true);
		const late = verifySignature({ ...base, nowMs: NOW_MS + 301_000 });
		assert.equal(late.ok, false);
		assert.match(late.reason, /tolerance/);
		assert.equal(verifySignature({ ...base, nowMs: NOW_MS - 301_000 }).ok, false);
		assert.equal(verifySignature({ ...base, nowMs: NOW_MS + 301_000, toleranceSeconds: 600 }).ok, true);
		assert.equal(verifySignature({ ...base, timestamp: 'yesterday' }).ok, false);
	});
});

function webhookContext({ headers, rawBody, events, parsedOnly = false }) {
	const sent = {};
	const request = {
		rawBody: parsedOnly ? undefined : rawBody,
		readRawBody: undefined,
		body: JSON.parse(rawBody.toString('utf8')),
	};
	return {
		sent,
		context: {
			getRequestObject: () => request,
			getResponseObject: () => ({
				status(code) {
					sent.status = code;
					return this;
				},
				json(body) {
					sent.body = body;
					return this;
				},
			}),
			getHeaderData: () => headers,
			getCredentials: async () => ({ signingSecret: SECRET }),
			getNodeParameter: (name, fallback) =>
				name === 'events' && events ? events : fallback,
		},
	};
}

describe('SparkRay Trigger', () => {
	const now = () => String(Math.floor(Date.now() / 1000));
	const headersFor = (ts, signature) => ({
		'x-sparkray-event': 'task.succeeded',
		'x-sparkray-delivery': 'dlv_1',
		'x-sparkray-timestamp': ts,
		'x-sparkray-signature': signature,
	});

	it('runs the workflow with the verified payload and the delivery ID', async () => {
		const ts = now();
		const { context } = webhookContext({ headers: headersFor(ts, v1(SECRET, ts)), rawBody: RAW });
		const result = await new SparkRayTrigger().webhook.call(context);
		const [[item]] = result.workflowData;
		assert.equal(item.json.event, 'task.succeeded');
		assert.equal(item.json.taskId, 'sr_1');
		assert.equal(item.json.deliveryId, 'dlv_1');
	});

	it('answers 401 and does not run the workflow on a bad signature', async () => {
		const ts = now();
		const { context, sent } = webhookContext({ headers: headersFor(ts, v1('wrong', ts)), rawBody: RAW });
		const result = await new SparkRayTrigger().webhook.call(context);
		assert.equal(result.workflowData, undefined);
		assert.equal(result.noWebhookResponse, true);
		assert.equal(sent.status, 401);
	});

	it('refuses to verify when the raw body is not available', async () => {
		const ts = now();
		const { context, sent } = webhookContext({
			headers: headersFor(ts, v1(SECRET, ts)),
			rawBody: RAW,
			parsedOnly: true,
		});
		const result = await new SparkRayTrigger().webhook.call(context);
		assert.equal(result.workflowData, undefined);
		assert.equal(sent.status, 400);
	});

	it('acknowledges verified events that are not selected without running the workflow', async () => {
		const ts = now();
		const { context, sent } = webhookContext({
			headers: headersFor(ts, v1(SECRET, ts)),
			rawBody: RAW,
			events: ['task.failed'],
		});
		const result = await new SparkRayTrigger().webhook.call(context);
		assert.equal(result.workflowData, undefined);
		assert.equal(sent.status, 200);
	});

	it('checks only that the signing secret is set when the credential is tested', async () => {
		const test = new SparkRayTrigger().methods.credentialTest.sparkRayWebhookSecret;
		assert.equal((await test.call({}, { data: { signingSecret: SECRET } })).status, 'OK');
		assert.equal((await test.call({}, { data: { signingSecret: ' ' } })).status, 'Error');
	});

	it('tracks the active webhook URL through webhookMethods lifecycle hooks', async () => {
		const staticData = {};
		const hookContext = {
			getWorkflowStaticData: () => staticData,
			getNodeWebhookUrl: () => 'https://n8n.example.com/webhook/sparkray',
		};
		const { checkExists, create, delete: remove } = new SparkRayTrigger().webhookMethods.default;
		assert.equal(await checkExists.call(hookContext), false);
		assert.equal(await create.call(hookContext), true);
		assert.equal(staticData.webhookUrl, 'https://n8n.example.com/webhook/sparkray');
		assert.equal(await checkExists.call(hookContext), true);
		assert.equal(await remove.call(hookContext), true);
		assert.equal(staticData.webhookUrl, undefined);
		assert.equal(await checkExists.call(hookContext), false);
	});
});
