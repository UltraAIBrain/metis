// Session discovery: reads the JSONL session files pi persists under ~/.pi/agent/sessions.
import { createReadStream } from "node:fs";
import { readdir, stat, link, unlink, lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, dirname, resolve } from "node:path";
import { createInterface } from "node:readline";

export interface SessionSummary {
	id: string;
	path: string;
	cwd: string;
	title: string;
	updatedAt: number;
	messages: number;
	turns: number;
	tokens: number;
	named: boolean;
}

const cache = new Map<string, { mtimeMs: number; summary: SessionSummary }>();

export function sessionsRoot(): string {
	return process.env.PI_WEB_SESSION_DIR ?? join(homedir(), ".pi", "agent", "sessions");
}

/** Mirror of pi's directory slug: strip leading separators, then replace \\ / : with -. */
export function sessionSlug(cwd: string): string {
	const body = cwd.replace(/^[\\/]+/, "").replace(/[\\/:]/g, "-");
	return `--${body}--`;
}

function textOf(message: Record<string, unknown>): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const value = block as Record<string, unknown>;
		if (value.type === "text" && typeof value.text === "string") parts.push(value.text);
		else if (value.type === "image") parts.push("[图片]");
	}
	return parts.join("\n");
}

function cleanTitle(text: string): string {
	const stripped = text
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return stripped.length > 34 ? `${stripped.slice(0, 34)}…` : stripped;
}

async function summarize(path: string, cwdFallback: string, mtimeMs: number): Promise<SessionSummary> {
	const cached = cache.get(path);
	if (cached && cached.mtimeMs === mtimeMs) return cached.summary;

	const summary: SessionSummary = {
		id: basename(path).replace(/\.jsonl$/, ""),
		path,
		cwd: cwdFallback,
		title: "",
		updatedAt: mtimeMs,
		messages: 0,
		turns: 0,
		tokens: 0,
		named: false,
	};

	const stream = createReadStream(path, { encoding: "utf8" });
	const lines = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
	let firstUser = "";
	try {
		for await (const line of lines) {
			if (!line.trim()) continue;
			let entry: Record<string, unknown>;
			try {
				entry = JSON.parse(line) as Record<string, unknown>;
			} catch {
				continue;
			}
			if (entry.type === "session") {
				if (typeof entry.id === "string") summary.id = entry.id;
				if (typeof entry.cwd === "string") summary.cwd = entry.cwd;
				if (typeof entry.name === "string" && entry.name.trim()) {
					summary.title = entry.name.trim();
					summary.named = true;
				}
				continue;
			}
			if (entry.type === "session_info" || entry.type === "session_info_changed") {
				if (typeof entry.name === "string" && entry.name.trim()) {
					summary.title = entry.name.trim();
					summary.named = true;
				}
				continue;
			}
			if (entry.type === "message") {
				summary.messages += 1;
				const message = (entry.message ?? {}) as Record<string, unknown>;
				const role = String(message.role ?? "");
				if (role === "user") {
					summary.turns += 1;
					if (!firstUser) firstUser = textOf(message);
				}
				const usage = message.usage as Record<string, unknown> | undefined;
				if (usage && typeof usage.totalTokens === "number") summary.tokens += usage.totalTokens;
			}
		}
	} finally {
		stream.destroy();
	}

	if (!summary.title) summary.title = cleanTitle(firstUser) || "新会话";
	summary.updatedAt = mtimeMs;
	cache.set(path, { mtimeMs, summary });
	return summary;
}

export async function listSessions(cwd: string, options: { all?: boolean; limit?: number; trash?: boolean } = {}): Promise<SessionSummary[]> {
	const root = sessionsRoot();
	const limit = options.limit ?? 60;
	const exact = sessionSlug(cwd);
	const dirs: string[] = [join(root, exact)];
	if (options.all) {
		try {
			const entries = await readdir(root, { withFileTypes: true });
			for (const entry of entries) {
				if (!entry.isDirectory()) continue;
				if (entry.name === exact) continue;
				dirs.push(join(root, entry.name));
			}
		} catch {
			return [];
		}
	}

	// Collect candidates first, then only read full files for the newest `limit` entries
	// instead of streaming every JSONL file across every workspace directory.
	const candidates: Array<{ path: string; mtimeMs: number }> = [];
	for (const dir of dirs) {
		let names: string[];
		try {
			names = await readdir(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			if (options.trash ? !trashSuffix.test(name) : !name.endsWith(".jsonl")) continue;
			const path = join(dir, name);
			try {
				const info = await stat(path);
				if (info.isFile()) candidates.push({ path, mtimeMs: info.mtimeMs });
			} catch {
				// unreadable session, skip
			}
		}
	}

	candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
	const found: SessionSummary[] = [];
	for (const candidate of candidates) {
		if (found.length >= limit) break;
		try {
			const item = await summarize(candidate.path, cwd, candidate.mtimeMs);
			if (item.messages > 0) found.push(item);
		} catch {
			// unreadable session, skip
		}
	}
	return found;
}

const trashSuffix = /\.jsonl\.pi-trash-\d+-[a-f0-9]{16}$/;

// Keep files in the same session directory, outside pi's *.jsonl discovery.
// Creating a hard link first guarantees an existing restore destination is never replaced.
export async function moveSessions(paths: string[], restore: boolean): Promise<string[]> {
	const root = await realpath(sessionsRoot());
	const moves: [string, string][] = [];
	for (const source of paths) {
		if (!(restore ? trashSuffix.test(source) : source.endsWith(".jsonl")) ||
			dirname(dirname(resolve(source))) !== resolve(sessionsRoot()) ||
			dirname(await realpath(dirname(source))) !== root || !(await lstat(source)).isFile()) {
			throw new Error("无效的会话文件");
		}
		const dest = restore ? source.slice(0, source.lastIndexOf(".pi-trash-")) :
			source + ".pi-trash-" + Date.now() + "-" + crypto.randomUUID().replaceAll("-", "").slice(0, 16);
		moves.push([source, dest]);
	}
	const linked: string[] = [];
	try {
		for (const [source, dest] of moves) {
			await link(source, dest);
			linked.push(dest);
		}
	} catch (error) {
		await Promise.allSettled(linked.map(path => unlink(path)));
		if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("同名会话已存在，未覆盖原文件");
		throw error;
	}
	const removed: [string, string][] = [];
	try {
		for (const pair of moves) {
			await unlink(pair[0]);
			removed.push(pair);
		}
	} catch (error) {
		for (const [src, dest] of removed) await link(dest, src);
		await Promise.allSettled(linked.map(path => unlink(path)));
		throw error;
	}
	return linked;
}
