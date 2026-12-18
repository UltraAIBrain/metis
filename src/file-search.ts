import { watch, type FSWatcher } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { opendir, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";

type Entry = { path: string; name: string; dir: boolean };
type Ranked = Entry & { score: number };
type Cached = { expires: number; items: Entry[]; watcher?: FSWatcher };
const compare = (a: Ranked, b: Ranked) => a.score - b.score || Number(a.dir) - Number(b.dir) ||
	a.path.length - b.path.length || a.path.localeCompare(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

export class FileSearch {
	private cache = new Map<string, Cached>();
	private count = 0;
	private limit: number;
	private ttl: number;
	private ignored: Set<string>;
	private budget: { watchers: number; pause: number };

	constructor(limit: number, ttl: number, ignored: Set<string>, budget = { watchers: 512, pause: 1 }) {
		this.budget = budget;
		this.limit = limit;
		this.ttl = ttl;
		this.ignored = ignored;
	}

	private invalidate(dir: string) {
		const cached = this.cache.get(dir);
		if (!cached) return;
		this.cache.delete(dir);
		this.count -= cached.items.length;
		cached.watcher?.close();
	}

	expire() {
		const now = Date.now();
		for (const [dir, slot] of this.cache) if (slot.expires <= now) this.invalidate(dir);
	}

	close() {
		for (const dir of this.cache.keys()) this.invalidate(dir);
	}

	// Cache directory listings, never a truncated prefix of search results.
	private async *list(dir: string, signal?: AbortSignal) {
		const cached = this.cache.get(dir);
		if (cached && cached.expires > Date.now()) { yield* cached.items; return; }
		this.invalidate(dir);
		const items: Entry[] = [];
		let fits = this.cache.size < 10000;
		for await (const e of await opendir(dir)) {
			if (signal?.aborted) return;
			if ((e.name.startsWith(".") && e.name !== ".pi") || (e.isDirectory() && this.ignored.has(e.name))) continue;
			const item = { path: join(dir, e.name), name: e.name, dir: e.isDirectory() };
			if (this.count + items.length >= this.limit) fits = false;
			if (fits) items.push(item);
			yield item;
		}
		if (fits && this.count + items.length <= this.limit && this.cache.size < 10000 && !this.cache.has(dir)) {
			const slot: Cached = { items, expires: Date.now() + this.ttl };
			this.cache.set(dir, slot);
			this.count += items.length;
			if (this.cache.size <= this.budget.watchers) {
				const clear = () => { if (this.cache.get(dir) === slot) this.invalidate(dir); };
				try { slot.watcher = watch(dir, { persistent: false }, clear).on("error", clear); }
				catch { /* TTL fallback when watch handles are unavailable. */ }
			}
		}
		return items;
	}

	async search(root: string, query: string, cursor?: string | null, signal?: AbortSignal) {
		const needle = query.trim().toLowerCase();
		let after: Ranked | undefined;
		if (cursor) {
			try {
				const value = JSON.parse(Buffer.from(cursor, "base64url").toString());
				if (typeof value?.path === "string" && typeof value.score === "number") after = value;
			} catch { /* restart from the first page */ }
		}
		const results: Ranked[] = [];
		const pending = needle ? [await realpath(root)] : [];
		const base = pending[0];
		let truncated = false;
		this.expire();
		let nextPause = performance.now() + 6;
		while (pending.length) {
			signal?.throwIfAborted();
			const dir = pending.pop()!;
			try {
				// A previously cached child may since have become a symlink.
				if (await realpath(dir) !== dir) continue;
				for await (const item of this.list(dir, signal)) {
					if (performance.now() >= nextPause) {
						await delay(this.budget.pause);
						nextPause = performance.now() + 6;
						signal?.throwIfAborted();
					}
					if (item.dir) pending.push(item.path);
					const path = relative(base, item.path).split(sep).join("/");
					if (!path.toLowerCase().includes(needle)) continue;
					const name = item.name.toLowerCase();
					const score = name === needle ? 0 : name.startsWith(needle) ? 1 : name.includes(needle) ? 2 : 3;
					const match = { ...item, path, score };
					if (after && compare(match, after) <= 0) continue;
					results.push(match);
					if (results.length >= 256) results.sort(compare).splice(41);
				}
			} catch { truncated = true; }
			signal?.throwIfAborted();
		}
		const page = results.sort(compare).slice(0, 40);
		return {
			files: page.map(({ path, name, dir }) => ({ path, name, dir })), truncated,
			next: results.length > 40 ? Buffer.from(JSON.stringify(page.at(-1))).toString("base64url") : null,
		};
	}
}
