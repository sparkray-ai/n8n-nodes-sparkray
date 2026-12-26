export const CREDENTIAL_NAME = 'sparkRayApi';

export const DEFAULT_BASE_URL = 'https://api.sparkray.ai';

/** Kept in step with package.json by a unit test. */
export const PACKAGE_VERSION = '0.2.2';

export const USER_AGENT = `SparkRay-n8n/${PACKAGE_VERSION}`;

/** The modality each node resource lists in its model picker. */
export const MODALITY_BY_RESOURCE: Record<string, string | undefined> = {
	image: 'image',
	video: 'video',
	audio: 'audio',
	chat: 'text',
	model: undefined,
};

/**
 * Default of "Max Cost per Item (USD)". The field is visible and required; a value of 0 or less
 * refuses to spend (use "Allow Any Price" for no limit).
 */
export const DEFAULT_MAX_COST_USD = 2;

/** Polling: start at 2 s, snappy <= 5 s for the first 15 s, progressive cap up to 20 s. */
export const POLL_INITIAL_MS = 2000;
export const POLL_FAST_WINDOW_MS = 15_000;
export const POLL_FAST_CAP_MS = 5000;
export const POLL_MID_WINDOW_MS = 60_000;
export const POLL_MID_CAP_MS = 12_000;
export const POLL_MAX_MS = 20_000;
export const POLL_FACTOR = 1.5;
export const POLL_ERROR_MAX_MS = 30_000;
export const POLL_HINT_MAX_MS = 120_000;

/** Sliding concurrency pool bounds for multi-item node executions. */
export const DEFAULT_CONCURRENCY = 4;
export const MIN_CONCURRENCY = 1;
export const MAX_CONCURRENCY = 8;

/** Process-level TTL cache limits (always isolated per credential scope). */
export const CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;
export const CATALOG_CACHE_MAX_ENTRIES = 128;
export const MODEL_DETAIL_CACHE_TTL_MS = 10 * 60 * 1000;
export const MODEL_DETAIL_CACHE_MAX_ENTRIES = 256;

/** A task's deadline is its creation time plus 20 minutes. */
export const TASK_LIFETIME_SECONDS = 1200;
/** Grace period after a task's own deadline before the node stops waiting. */
export const DEADLINE_GRACE_SECONDS = 60;
