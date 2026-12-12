/**
 * Money arrives as decimal USD strings with up to 9 fractional digits ("0.050000000").
 * Every comparison runs on integer nano-dollars (BigInt), never on binary floating point.
 */

const DECIMAL = /^(\d+)(?:\.(\d{1,9}))?$/;
const NANO_PER_USD = BigInt(1_000_000_000);
const ZERO = BigInt(0);

/**
 * Parse a non-negative decimal USD amount into nano-dollars. Returns undefined for anything that
 * is not a plain decimal: empty, negative, exponent notation, more than 9 fractional digits, junk.
 * Numbers are accepted only when their shortest decimal form is such a plain decimal.
 */
export function parseUsdNano(value: unknown): bigint | undefined {
	let text: string;
	if (typeof value === 'string') {
		text = value.trim();
	} else if (typeof value === 'number' && Number.isFinite(value)) {
		text = String(value);
	} else {
		return undefined;
	}
	const match = DECIMAL.exec(text);
	if (!match) {
		return undefined;
	}
	const whole = BigInt(match[1]);
	const fraction = BigInt((match[2] ?? '').padEnd(9, '0'));
	return whole * NANO_PER_USD + fraction;
}

/**
 * A spend limit typed into a number field. toFixed(9) avoids exponent notation for small values;
 * the result is then parsed like any other amount.
 */
export function limitToNano(value: unknown): bigint | undefined {
	if (typeof value === 'number') {
		if (!Number.isFinite(value) || value < 0) {
			return undefined;
		}
		return parseUsdNano(value.toFixed(9));
	}
	return parseUsdNano(value);
}

/** "0.05", "1.5", "0.000000001": the exact amount without trailing zeros (at least 2 decimals). */
export function nanoToUsd(nano: bigint): string {
	const negative = nano < ZERO;
	const absolute = negative ? -nano : nano;
	const whole = absolute / NANO_PER_USD;
	let fraction = (absolute % NANO_PER_USD).toString().padStart(9, '0').replace(/0+$/, '');
	fraction = fraction.padEnd(2, '0');
	return `${negative ? '-' : ''}${whole.toString()}.${fraction}`;
}

/** "$0.012", "$2.00", or "an unknown amount" when the value is not a decimal amount. */
export function formatUsd(value: unknown): string {
	const nano = typeof value === 'bigint' ? value : parseUsdNano(value);
	if (nano === undefined) {
		return 'an unknown amount';
	}
	return `$${nanoToUsd(nano)}`;
}

export function maxNano(a: bigint, b: bigint): bigint {
	return a > b ? a : b;
}

export function isPositive(nano: bigint | undefined): nano is bigint {
	return nano !== undefined && nano > ZERO;
}
