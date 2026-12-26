import type { IDataObject } from 'n8n-workflow';

import {
	CATALOG_CACHE_MAX_ENTRIES,
	CATALOG_CACHE_TTL_MS,
	MODEL_DETAIL_CACHE_MAX_ENTRIES,
	MODEL_DETAIL_CACHE_TTL_MS,
} from '../shared/constants';

interface CacheEntry<T> {
	value: T;
	expiresAt: number;
}

/**
 * Bounded process-level TTL cache with LRU eviction and singleflight deduplication.
 * Failed loads are never cached and always clear their in-flight slot so subsequent callers retry.
 */
export class TtlSingleflightCache<T> {
	private readonly entries = new Map<string, CacheEntry<T>>();
	private readonly inflight = new Map<string, Promise<T>>();

	constructor(
		private readonly ttlMs: number,
		private readonly maxEntries: number,
		private readonly now: () => number = Date.now,
	) {}

	get size(): number {
		return this.entries.size;
	}

	get inflightSize(): number {
		return this.inflight.size;
	}

	get(key: string): T | undefined {
		const entry = this.entries.get(key);
		if (!entry) {
			return undefined;
		}
		if (entry.expiresAt <= this.now()) {
			this.entries.delete(key);
			return undefined;
		}
		// Refresh LRU recency.
		this.entries.delete(key);
		this.entries.set(key, entry);
		return entry.value;
	}

	set(key: string, value: T): void {
		const current = this.now();
		this.entries.delete(key);
		if (this.entries.size >= this.maxEntries) {
			for (const [entryKey, entry] of this.entries) {
				if (entry.expiresAt <= current) {
					this.entries.delete(entryKey);
				}
			}
		}
		while (this.entries.size >= this.maxEntries) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) {
				break;
			}
			this.entries.delete(oldest);
		}
		this.entries.set(key, { value, expiresAt: current + this.ttlMs });
	}

	async getOrLoad(key: string, loader: () => Promise<T>): Promise<T> {
		const cached = this.get(key);
		if (cached !== undefined) {
			return cached;
		}
		const existing = this.inflight.get(key);
		if (existing) {
			return await existing;
		}
		const promise = Promise.resolve()
			.then(loader)
			.then((value) => {
				this.set(key, value);
				return value;
			});
		this.inflight.set(key, promise);
		// Detach a no-op handler on the finally chain so rejections do not become unhandled.
		promise
			.finally(() => {
				if (this.inflight.get(key) === promise) {
					this.inflight.delete(key);
				}
			})
			.catch(() => undefined);
		return await promise;
	}

	clear(): void {
		this.entries.clear();
		this.inflight.clear();
	}
}

export const catalogListCache = new TtlSingleflightCache<IDataObject>(
	CATALOG_CACHE_TTL_MS,
	CATALOG_CACHE_MAX_ENTRIES,
);

export const modelDetailCache = new TtlSingleflightCache<IDataObject>(
	MODEL_DETAIL_CACHE_TTL_MS,
	MODEL_DETAIL_CACHE_MAX_ENTRIES,
);

export function clearModelCaches(): void {
	catalogListCache.clear();
	modelDetailCache.clear();
}
