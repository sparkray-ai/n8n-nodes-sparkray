import { createHmac, timingSafeEqual } from 'crypto';

/** Default tolerance between the signed timestamp and the receiver's clock. */
export const DEFAULT_TOLERANCE_SECONDS = 300;

export interface SignatureInput {
	/** The account webhook signing key, or the registered endpoint's own secret. */
	secret: string;
	/** The request body exactly as received, before any JSON parsing. */
	rawBody: Buffer;
	/** X-SparkRay-Timestamp (Unix seconds). */
	timestamp: string | undefined;
	/** X-SparkRay-Signature: v1=<hex>. */
	signature: string | undefined;
	/** X-SparkRay-Previous-Signature: v1=<hex>, sent during a secret rotation. */
	previousSignature?: string | undefined;
	toleranceSeconds?: number;
	nowMs?: number;
}

export type SignatureCheck = { ok: true } | { ok: false; reason: string };

/** hex(HMAC-SHA256(secret, "<timestamp>.<raw body>")) */
export function signPayload(secret: string, timestamp: string, rawBody: Buffer): string {
	return createHmac('sha256', secret)
		.update(Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), rawBody]))
		.digest('hex');
}

function candidates(header: string | undefined): string[] {
	if (!header) {
		return [];
	}
	return header
		.split(',')
		.map((part) => part.trim())
		.filter((part) => part.startsWith('v1='))
		.map((part) => part.slice(3).trim().toLowerCase())
		.filter((hex) => /^[0-9a-f]+$/.test(hex));
}

function sameHex(expectedHex: string, candidateHex: string): boolean {
	const expected = Buffer.from(expectedHex, 'hex');
	const candidate = Buffer.from(candidateHex, 'hex');
	return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

/**
 * Verify a SparkRay webhook: the timestamp must be within the tolerance, and the signature of
 * either header must match the secret (constant-time compare over the raw body).
 */
export function verifySignature(input: SignatureInput): SignatureCheck {
	if (!input.secret) {
		return { ok: false, reason: 'no signing secret is configured' };
	}
	const timestamp = (input.timestamp ?? '').trim();
	if (!/^\d+$/.test(timestamp)) {
		return { ok: false, reason: 'the timestamp header is missing or not Unix seconds' };
	}
	const tolerance = input.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
	const nowSeconds = Math.floor((input.nowMs ?? Date.now()) / 1000);
	if (Math.abs(nowSeconds - Number(timestamp)) > tolerance) {
		return { ok: false, reason: 'the timestamp is outside the allowed tolerance' };
	}
	const offered = [...candidates(input.signature), ...candidates(input.previousSignature)];
	if (offered.length === 0) {
		return { ok: false, reason: 'no v1 signature header is present' };
	}
	const expected = signPayload(input.secret, timestamp, input.rawBody);
	// Compare every candidate so the time taken does not depend on which one matched.
	let matched = false;
	for (const candidate of offered) {
		if (sameHex(expected, candidate)) {
			matched = true;
		}
	}
	return matched ? { ok: true } : { ok: false, reason: 'the signature does not match' };
}
