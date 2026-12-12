export const CREDENTIAL_NAME = 'sparkRayApi';

export const DEFAULT_BASE_URL = 'https://api.sparkray.ai';

/** Kept in step with package.json by a unit test. */
export const PACKAGE_VERSION = '0.2.0';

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

/** Polling: start at 2 s, back off to at most 5 s. */
export const POLL_INITIAL_MS = 2000;
export const POLL_MAX_MS = 5000;
export const POLL_FACTOR = 1.5;

/** A task's deadline is its creation time plus 20 minutes. */
export const TASK_LIFETIME_SECONDS = 1200;
/** Grace period after a task's own deadline before the node stops waiting. */
export const DEADLINE_GRACE_SECONDS = 60;
