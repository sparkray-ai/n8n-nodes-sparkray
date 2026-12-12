import type { IDataObject } from 'n8n-workflow';

import { formatUsd, isPositive, limitToNano, maxNano, parseUsdNano } from './money';

export { formatUsd } from './money';

/**
 * The spend guard every paid operation runs before it creates anything:
 *
 * 1. A quote is usable only if `amountUsd` (or the legacy alias `amount` when `amountUsd` is
 *    absent) parses as a decimal greater than zero. Anything else means "no price" and nothing
 *    is created. A missing amount is never read as 0, and no catalog price stands in for it.
 * 2. Worst case = max(amountUsd, maxAmountUsd) when `maxAmountUsd` is present and parseable.
 * 3. Unless the user chose "Allow Any Price", a limit above 0 is required, and a worst case
 *    above it stops the item.
 * 4. The create sends `expectedCost` = `amountUsd` exactly as quoted, so the server refuses (409)
 *    a reservation above it instead of charging more.
 *
 * All comparisons run on integer nano-dollars.
 */

export interface SpendPolicy {
	/** "Max Cost per Item (USD)". Ignored when allowAnyPrice is true. */
	maxCostUsd?: unknown;
	/** "Allow Any Price": no limit, but a usable quote is still required. */
	allowAnyPrice?: boolean;
}

export type SpendRefusal = 'no_limit' | 'no_price' | 'over_limit';

export type SpendCheck =
	| {
			ok: true;
			/** The exact quoted amount, sent as `expectedCost`. */
			expectedCost: string;
			amountNano: bigint;
			worstCaseNano: bigint;
			limitNano?: bigint;
	  }
	| {
			ok: false;
			refusal: SpendRefusal;
			message: string;
			worstCaseNano?: bigint;
			limitNano?: bigint;
	  };

const NOTHING_CREATED = 'Nothing was created or charged.';

/** The limit of a policy, or a refusal when no usable limit is set and any price is not allowed. */
export function checkPolicy(policy: SpendPolicy): SpendCheck | { ok: true; limitNano?: bigint } {
	if (policy.allowAnyPrice === true) {
		return { ok: true };
	}
	const limitNano = limitToNano(policy.maxCostUsd);
	if (!isPositive(limitNano)) {
		return {
			ok: false,
			refusal: 'no_limit',
			message: `Set "Max Cost per Item (USD)" above 0, or turn on "Allow Any Price". ${NOTHING_CREATED}`,
		};
	}
	return { ok: true, limitNano };
}

/** The quoted amount as sent back to the server, with its value; undefined when unusable. */
export function quotedAmount(quote: IDataObject): { text: string; nano: bigint } | undefined {
	const primary = quote.amountUsd;
	const raw =
		primary === undefined || primary === null || primary === '' ? quote.amount : primary;
	const nano = parseUsdNano(raw);
	if (!isPositive(nano)) {
		return undefined;
	}
	const text = typeof raw === 'string' ? raw.trim() : String(raw);
	return { text, nano };
}

export function checkSpend(quote: IDataObject, policy: SpendPolicy): SpendCheck {
	const limit = checkPolicy(policy);
	if (!limit.ok) {
		return limit;
	}
	const amount = quotedAmount(quote);
	if (!amount) {
		return {
			ok: false,
			refusal: 'no_price',
			message: `SparkRay returned no usable price for this request, so the spend could not be checked. ${NOTHING_CREATED}`,
		};
	}
	const maxAmount = parseUsdNano(quote.maxAmountUsd);
	const worstCaseNano = maxAmount !== undefined ? maxNano(amount.nano, maxAmount) : amount.nano;
	const limitNano = limit.limitNano;
	if (limitNano !== undefined && worstCaseNano > limitNano) {
		return {
			ok: false,
			refusal: 'over_limit',
			worstCaseNano,
			limitNano,
			message: `This item could cost up to ${formatUsd(worstCaseNano)}, above the limit of ${formatUsd(
				limitNano,
			)} per item. ${NOTHING_CREATED}`,
		};
	}
	return { ok: true, expectedCost: amount.text, amountNano: amount.nano, worstCaseNano, limitNano };
}
