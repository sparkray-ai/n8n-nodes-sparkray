'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { dist } = require('./helpers');
const { checkPolicy, checkSpend, quotedAmount } = require(
	dist('nodes', 'SparkRay', 'shared', 'quote.js'),
);
const { formatUsd, limitToNano, nanoToUsd, parseUsdNano } = require(
	dist('nodes', 'SparkRay', 'shared', 'money.js'),
);

const limit2 = { maxCostUsd: 2 };

describe('checkSpend: usable quote', () => {
	it('passes a quote under the limit and sends amountUsd exactly as quoted', () => {
		const result = checkSpend({ amountUsd: '0.050000000', amount: '0.050000000' }, limit2);
		assert.equal(result.ok, true);
		assert.equal(result.expectedCost, '0.050000000');
		assert.equal(result.amountNano, 50_000_000n);
	});

	it('passes a quote exactly at the limit', () => {
		assert.equal(checkSpend({ amountUsd: '2.000000000' }, limit2).ok, true);
	});

	it('falls back to amount only when amountUsd is absent', () => {
		const result = checkSpend({ amount: '0.25' }, limit2);
		assert.equal(result.ok, true);
		assert.equal(result.expectedCost, '0.25');
		assert.equal(quotedAmount({ amountUsd: '', amount: '0.3' }).text, '0.3');
	});

	for (const [label, quote] of [
		['missing amount', {}],
		['empty amount', { amountUsd: '' }],
		['null amount', { amountUsd: null }],
		['zero amount', { amountUsd: '0.000000000' }],
		['negative amount', { amountUsd: '-0.5' }],
		['exponent notation', { amountUsd: '1e-3' }],
		['junk', { amountUsd: 'about a dollar' }],
		['too many fraction digits', { amountUsd: '0.0000000001' }],
		['malformed amountUsd does not fall back to amount', { amountUsd: 'n/a', amount: '0.5' }],
	]) {
		it(`fails closed on ${label}`, () => {
			const result = checkSpend(quote, limit2);
			assert.equal(result.ok, false);
			assert.equal(result.refusal, 'no_price');
			assert.match(result.message, /no usable price/);
			assert.match(result.message, /Nothing was created or charged/);
		});
	}
});

describe('checkSpend: ceiling', () => {
	it('stops a quote above the limit', () => {
		const result = checkSpend({ amountUsd: '2.400000000' }, limit2);
		assert.equal(result.ok, false);
		assert.equal(result.refusal, 'over_limit');
		assert.match(result.message, /\$2\.40/);
		assert.match(result.message, /\$2\.00/);
	});

	it('compares the worst case: max(amountUsd, maxAmountUsd)', () => {
		const over = checkSpend({ amountUsd: '1.5', maxAmountUsd: '2.5' }, limit2);
		assert.equal(over.ok, false);
		assert.equal(over.worstCaseNano, 2_500_000_000n);
		const under = checkSpend({ amountUsd: '1.5', maxAmountUsd: '1.9' }, limit2);
		assert.equal(under.ok, true);
		// The expected cost stays the quoted amount, not the worst case.
		assert.equal(under.expectedCost, '1.5');
	});

	it('ignores an unparseable maxAmountUsd and keeps a smaller one from lowering the worst case', () => {
		assert.equal(checkSpend({ amountUsd: '1.5', maxAmountUsd: 'x' }, limit2).worstCaseNano, 1_500_000_000n);
		assert.equal(checkSpend({ amountUsd: '1.5', maxAmountUsd: '0.1' }, limit2).worstCaseNano, 1_500_000_000n);
	});

	it('uses exact decimal math at the last nano-dollar', () => {
		assert.equal(checkSpend({ amountUsd: '0.300000000' }, { maxCostUsd: 0.1 + 0.2 }).ok, true);
		assert.equal(checkSpend({ amountUsd: '2.000000001' }, limit2).ok, false);
	});
});

describe('checkPolicy', () => {
	for (const value of [0, -1, '', undefined, Number.NaN, 'abc']) {
		it(`refuses a limit of ${String(value)} unless any price is allowed`, () => {
			const result = checkPolicy({ maxCostUsd: value });
			assert.equal(result.ok, false);
			assert.equal(result.refusal, 'no_limit');
			assert.match(result.message, /Allow Any Price/);
		});
	}

	it('allows any price, but still requires a usable quote', () => {
		assert.equal(checkPolicy({ allowAnyPrice: true }).ok, true);
		const big = checkSpend({ amountUsd: '250' }, { allowAnyPrice: true, maxCostUsd: 0 });
		assert.equal(big.ok, true);
		assert.equal(big.expectedCost, '250');
		const none = checkSpend({}, { allowAnyPrice: true });
		assert.equal(none.ok, false);
		assert.equal(none.refusal, 'no_price');
	});
});

describe('money helpers', () => {
	it('parses decimal strings into nano-dollars and rejects everything else', () => {
		assert.equal(parseUsdNano('0.050000000'), 50_000_000n);
		assert.equal(parseUsdNano('12'), 12_000_000_000n);
		assert.equal(parseUsdNano(' 0.5 '), 500_000_000n);
		assert.equal(parseUsdNano('-1'), undefined);
		assert.equal(parseUsdNano('1e3'), undefined);
		assert.equal(parseUsdNano(''), undefined);
		assert.equal(parseUsdNano(null), undefined);
		assert.equal(parseUsdNano({}), undefined);
	});

	it('turns number fields into nano-dollars without float noise', () => {
		assert.equal(limitToNano(0.3), 300_000_000n);
		assert.equal(limitToNano(1e-9), 1n);
		assert.equal(limitToNano(-2), undefined);
		assert.equal(limitToNano(Number.POSITIVE_INFINITY), undefined);
	});

	it('formats amounts', () => {
		assert.equal(nanoToUsd(1n), '0.000000001');
		assert.equal(formatUsd('0.012'), '$0.012');
		assert.equal(formatUsd('0.050000000'), '$0.05');
		assert.equal(formatUsd('2'), '$2.00');
		assert.equal(formatUsd(2_500_000_000n), '$2.50');
		assert.equal(formatUsd('abc'), 'an unknown amount');
	});
});
