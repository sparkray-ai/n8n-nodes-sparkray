import type { IDataObject } from 'n8n-workflow';

export const ACTIVE_STATES = new Set(['queued', 'running']);
export const KNOWN_TERMINAL_STATES = new Set(['succeeded', 'failed', 'expired', 'canceled']);

/** Terminal = succeeded, failed, expired or canceled. */
export function isTerminal(state: unknown): boolean {
	return typeof state === 'string' && KNOWN_TERMINAL_STATES.has(state);
}

/** `review_pending` on a running or queued task: it exists and is being verified. Keep polling. */
export function isReviewPending(task: IDataObject): boolean {
	return task.errorCode === 'review_pending' && !isTerminal(task.state);
}

/** Keys under which models commonly report their result lists. */
const OUTPUT_LIST_KEYS = [
	'assets',
	'images',
	'videos',
	'audios',
	'outputs',
	'files',
	'resultUrls',
	'urls',
	'data',
];

/**
 * The output entries of a task, as objects with an optional `url` and `key`. The output shape is
 * model-specific: `assets` objects are the common case, and plain URL lists appear under other keys.
 */
export function outputAssets(task: IDataObject): IDataObject[] {
	const output = task.output;
	if (!output || typeof output !== 'object' || Array.isArray(output)) {
		return [];
	}
	for (const name of OUTPUT_LIST_KEYS) {
		const list = (output as IDataObject)[name];
		if (!Array.isArray(list) || list.length === 0) {
			continue;
		}
		const entries: IDataObject[] = [];
		for (const entry of list) {
			if (typeof entry === 'string' && /^https?:\/\//.test(entry)) {
				entries.push({ url: entry });
			} else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
				const object = entry as IDataObject;
				if (typeof object.url === 'string' || typeof object.key === 'string') {
					entries.push(object);
				}
			}
		}
		if (entries.length > 0) {
			return entries;
		}
	}
	return [];
}

/**
 * Terminal and downloadable are separate facts: a succeeded task whose content was purged or
 * expired has no files left.
 */
export function isDownloadable(task: IDataObject): boolean {
	return (
		task.state === 'succeeded' &&
		task.contentState !== 'purged' &&
		task.contentState !== 'expired' &&
		outputAssets(task).length > 0
	);
}

export function outputText(task: IDataObject): string | undefined {
	const output = task.output;
	if (!output || typeof output !== 'object' || Array.isArray(output)) {
		return undefined;
	}
	const text = (output as IDataObject).text;
	return typeof text === 'string' ? text : undefined;
}

/** A succeeded task can still have files that are being copied into storage. */
export function hasPendingAssets(task: IDataObject): boolean {
	if (task.state !== 'succeeded') {
		return false;
	}
	return outputAssets(task).some((asset) => asset.pending === true && asset.unavailable !== true);
}

/** Finished, and every output file that will ever have a URL has one. */
export function isSettledForOutput(task: IDataObject): boolean {
	return isTerminal(task.state) && !hasPendingAssets(task);
}

const EXTENSION_BY_MIME: Record<string, string> = {
	'image/png': 'png',
	'image/jpeg': 'jpg',
	'image/webp': 'webp',
	'image/gif': 'gif',
	'video/mp4': 'mp4',
	'video/webm': 'webm',
	'video/quicktime': 'mov',
	'audio/mpeg': 'mp3',
	'audio/mp3': 'mp3',
	'audio/wav': 'wav',
	'audio/x-wav': 'wav',
	'audio/ogg': 'ogg',
	'audio/flac': 'flac',
	'audio/aac': 'aac',
	'audio/mp4': 'm4a',
	'text/plain': 'txt',
	'application/json': 'json',
};

export function extensionForMime(mime: unknown): string {
	if (typeof mime !== 'string') {
		return 'bin';
	}
	const base = mime.split(';')[0].trim().toLowerCase();
	return EXTENSION_BY_MIME[base] ?? (base.split('/')[1]?.replace(/[^a-z0-9]/g, '') || 'bin');
}

/** data, data_1, data_2...: the first file keeps the plain name so single outputs are simple. */
export function binaryKeyFor(base: string, index: number): string {
	return index === 0 ? base : `${base}_${index}`;
}

/** Hints for the failure codes a task can end with. */
export function taskFailureHint(errorCode: unknown): string {
	if (errorCode === 'submission_rejected') {
		return 'The task was rejected before it ran and its reservation was released.';
	}
	return 'The task record shows cost and settled: once settled is true, cost is the final charge.';
}
