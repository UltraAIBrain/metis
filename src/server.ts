// pi web workspace server: local HTTP + SSE in front of `pi --mode rpc`.
// Zero runtime dependencies, runs on Node >= 22.19 via built-in type stripping.
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { DemoAgent } from "./demo-agent.ts";
import { type PiRecord, PiBridge, resolvePiLaunch } from "./pi-bridge.ts";
import { listSessions, sessionsRoot, type SessionSummary } from "./sessions.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_DIR = resolve(HERE, "..");
const PUBLIC_DIR = join(APP_DIR, "public");
const WORKSPACE = resolve(process.env.PI_WEB_CWD ?? process.cwd());
const PORT = Number(process.env.PORT ?? 4321);
const HOST = process.env.HOST ?? "127.0.0.1";
const FORCE_DEMO = process.argv.includes("--demo") || process.env.PI_WEB_DEMO === "1";
const MAX_BODY = 32 * 1024 * 1024;
const BIND_ALL = HOST === "0.0.0.0" || HOST === "::";
const ALLOWED_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]", HOST.toLowerCase()]);

type Json = Record<string, unknown>;

/** A request-level failure with an HTTP status; anything else that escapes a route is a 500. */
class HttpError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

interface Metrics {
	tokens: number;
	runTokens: number;
	runMs: number;
	tokPerSec: number;
	contextPercent: number;
	turns: number;
	steps: number;
}

const sseClients = new Set<ServerResponse>();
const log: string[] = [];

function note(message: string, level: "info" | "warn" | "error" = "info"): void {
	const line = `${new Date().toISOString()} ${level} ${message}`;
	log.push(line);
	if (log.length > 300) log.splice(0, log.length - 300);
	if (level !== "info") process.stderr.write(`${line}\n`);
}

function sendSse(event: string, data: unknown): void {
	const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
	for (const client of sseClients) {
		try {
			client.write(payload);
		} catch {
			sseClients.delete(client);
		}
	}
}

class WorkspaceHub {
	mode: "live" | "demo" = "demo";
	binary = "";
	agent: PiBridge | DemoAgent | null = null;
	state: Json = {};
	models: unknown[] = [];
	commands: unknown[] = [];
	stats: Json = {};
	entries: unknown[] = [];
	sessions: SessionSummary[] = [];
	running = false;
	policy: "full" | "readonly" | "plan" = "full";
	private runStartedAt = 0;
	private runOutputTokens = 0;
	private steps = 0;
	private metricsTimer: NodeJS.Timeout | null = null;
	private snapshotTimer: NodeJS.Timeout | null = null;
	private lastSnapshotAt = 0;
	readonly startedAt = Date.now();

	async start(): Promise<void> {
		if (!FORCE_DEMO) {
			const launch = resolvePiLaunch();
			if (launch) {
				// Resume the most recent session for this workspace by default, like `pi -c`.
				const resume = process.env.PI_WEB_RESUME !== "0";
				const connected = await this.startBridge(launch, resume ? ["--continue"] : []);
				if (!connected && resume) {
					note("could not resume the previous session, starting a fresh one", "warn");
					await this.startBridge(launch, []);
				}
			} else {
				note("no pi binary found, using demo agent", "warn");
			}
		}

		if (!this.agent) {
			this.mode = "demo";
			this.binary = "scripted demo";
			const demo = new DemoAgent({ cwd: WORKSPACE, onEvent: (record) => this.onAgentEvent(record) });
			this.agent = demo;
		}

		await this.refreshBootstrap();
	}

	private async startBridge(launch: ReturnType<typeof resolvePiLaunch>, extraArgs: string[]): Promise<boolean> {
		if (!launch) return false;
		const bridge = new PiBridge(
			{
				cwd: WORKSPACE,
				extraArgs,
				onEvent: (record) => this.onAgentEvent(record),
				onExit: ({ code }) => {
					note(`pi exited with code ${code ?? "null"}`, "warn");
					sendSse("notice", { level: "warn", text: "pi 进程已退出，界面转为演示模式。" });
					void this.fallbackToDemo("pi 进程已退出");
				},
				onLog: (line) => note(`pi: ${line}`),
			},
			launch,
		);
		try {
			await bridge.start();
			this.agent = bridge;
			this.mode = "live";
			this.binary = launch.label;
			note(`connected to pi (${launch.label}) in ${WORKSPACE}`);
			const state = await bridge.command("get_state", {}, 12_000);
			if (!state) throw new Error("pi did not answer get_state");
			return true;
		} catch (error) {
			note(`failed to start pi: ${(error as Error).message}`, "warn");
			await bridge.dispose();
			this.agent = null;
			return false;
		}
	}

	/** Demo-only: rebuild the scripted agent so the seeded conversation is reproducible. */
	async resetDemo(): Promise<void> {
		if (this.mode !== "demo") return;
		const previous = this.agent;
		await previous?.dispose();
		this.agent = new DemoAgent({ cwd: WORKSPACE, onEvent: (record) => this.onAgentEvent(record) });
		this.running = false;
		this.state = {};
		this.stats = {};
		this.entries = [];
	}

	private async fallbackToDemo(reason: string): Promise<void> {
		if (this.mode === "demo") return;
		const previous = this.agent;
		this.mode = "demo";
		this.binary = "scripted demo";
		this.agent = new DemoAgent({ cwd: WORKSPACE, onEvent: (record) => this.onAgentEvent(record) });
		note(`fallback to demo: ${reason}`, "warn");
		try {
			await previous?.command("abort", {}, 5_000);
		} catch {
			// ignore
		}
		await this.refreshBootstrap();
	}

	async tryCommand<T = Json>(type: string, payload: Json = {}, timeout = 30_000): Promise<T | null> {
		try {
			return (await this.agent?.command<T>(type, payload, timeout)) ?? null;
		} catch (error) {
			note(`command ${type} failed: ${(error as Error).message}`, "warn");
			return null;
		}
	}

	async refreshBootstrap(): Promise<void> {
		const state = await this.tryCommand<Json>("get_state", {}, 20_000);
		const [stats, entries, models, commands] = await Promise.all([
			this.tryCommand<Json>("get_session_stats"),
			this.tryCommand<{ entries: unknown[] }>("get_entries"),
			this.tryCommand<{ models: unknown[] }>("get_available_models"),
			this.tryCommand<{ commands: unknown[] }>("get_commands"),
		]);
		if (state) this.state = state;
		if (stats) this.stats = stats;
		if (entries) this.entries = entries.entries ?? [];
		if (models) this.models = models.models ?? [];
		if (commands) this.commands = commands.commands ?? [];
		await this.refreshSessions();
	}

	async refreshSessions(): Promise<void> {
		if (this.agent instanceof DemoAgent) {
			this.sessions = this.agent.sessions();
			return;
		}
		this.sessions = await listSessions(WORKSPACE, { all: false, limit: 60 });
	}

	async refreshSnapshot(): Promise<void> {
		this.lastSnapshotAt = Date.now();
		const state = await this.tryCommand<Json>("get_state", {}, 20_000);
		const [stats, entries] = await Promise.all([this.tryCommand<Json>("get_session_stats"), this.tryCommand<{ entries: unknown[] }>("get_entries")]);
		if (state) this.state = state;
		if (stats) this.stats = stats;
		if (entries) this.entries = entries.entries ?? [];
		await this.refreshSessions();
		sendSse("snapshot", this.snapshot());
	}

	snapshot(): Json {
		return {
			mode: this.mode,
			binary: this.binary,
			workspace: { cwd: WORKSPACE, name: basename(WORKSPACE) },
			state: this.state,
			stats: this.stats,
			entries: this.entries,
			models: this.models,
			commands: this.commands,
			sessions: this.sessions,
			running: this.running,
			metrics: this.metrics(),
			policy: this.policy,
			uptimeMs: Date.now() - this.startedAt,
			sessionDir: sessionsRoot(),
		};
	}

	private num(value: unknown): number {
		return typeof value === "number" && Number.isFinite(value) ? value : 0;
	}

	metrics(): Metrics {
		const tokens = this.num((this.stats.tokens as Json | undefined)?.total);
		const contextUsage = this.stats.contextUsage as Json | undefined;
		const contextPercent = this.num(contextUsage?.percent);
		const runMs = this.running && this.runStartedAt ? Date.now() - this.runStartedAt : this.lastRunMs;
		const tokPerSec = runMs > 400 ? Math.round((this.runOutputTokens / runMs) * 1000) : 0;
		const counts = this.stats;
		return {
			tokens,
			runTokens: this.runOutputTokens,
			runMs,
			tokPerSec,
			contextPercent,
			turns: this.num(counts.userMessages),
			steps: this.num(counts.toolCalls),
		};
	}

	private lastRunMs = 0;

	private onAgentEvent(record: PiRecord): void {
		switch (record.type) {
			case "agent_start":
				this.running = true;
				this.runStartedAt = Date.now();
				this.runOutputTokens = 0;
				this.steps = 0;
				this.startMetricsLoop();
				break;
			case "turn_end":
				this.steps += 1;
				break;
			case "message_update": {
				const event = record.assistantMessageEvent as Json | undefined;
				const usage = record.usage as Json | undefined;
				if (usage && this.num(usage.output) > 0) this.runOutputTokens = this.num(usage.output);
				if (event?.type === "text_delta" && typeof event.delta === "string") {
					this.runOutputTokens = Math.max(this.runOutputTokens, Math.round((this.runOutputTokens ?? 0) + event.delta.length / 2.2));
				}
				break;
			}
			case "message_end": {
				const message = record.message as Json | undefined;
				if (message?.role === "assistant") {
					const usage = message.usage as Json | undefined;
					if (usage) this.runOutputTokens = Math.max(this.runOutputTokens, this.num(usage.output));
				}
				break;
			}
			case "tool_execution_end":
				break;
			case "agent_settled":
				this.running = false;
				this.lastRunMs = this.runStartedAt ? Date.now() - this.runStartedAt : this.lastRunMs;
				this.stopMetricsLoop();
				this.scheduleSnapshot(140);
				break;
			case "agent_end":
				this.scheduleSnapshot(400);
				break;
			case "compaction_start":
				sendSse("notice", { level: "info", text: `正在压缩上下文（${String(record.reason ?? "manual")}）…` });
				break;
			case "compaction_end":
				sendSse("notice", { level: "info", text: "上下文压缩完成。" });
				this.scheduleSnapshot(200);
				break;
			case "auto_retry_start":
				sendSse("notice", {
					level: "warn",
					text: `模型请求失败，第 ${String(record.attempt ?? 1)} 次重试：${String(record.errorMessage ?? "")}`,
				});
				break;
			case "extension_error":
				sendSse("notice", { level: "error", text: `扩展出错：${String(record.error ?? "")}` });
				break;
			case "web_notice":
				sendSse("notice", { level: String(record.level ?? "info"), text: String(record.text ?? "") });
				break;
			case "session_info_changed": {
				const name = record.name;
				this.state = { ...this.state, sessionName: typeof name === "string" ? name : undefined };
				this.scheduleSnapshot(0);
				break;
			}
			case "thinking_level_changed":
				this.state = { ...this.state, thinkingLevel: record.level };
				break;
			case "queue_update":
				break;
			default:
				break;
		}

		if (record.type === "web_notice") return;
		sendSse("agent", record);
		if (record.type === "message_end" || record.type === "tool_execution_end") {
			sendSse("metrics", this.metrics());
		}
	}

	private startMetricsLoop(): void {
		this.stopMetricsLoop();
		this.metricsTimer = setInterval(() => sendSse("metrics", this.metrics()), 500);
		this.metricsTimer.unref?.();
	}

	private stopMetricsLoop(): void {
		if (this.metricsTimer) clearInterval(this.metricsTimer);
		this.metricsTimer = null;
	}

	private scheduleSnapshot(delay: number): void {
		// Coalesce bursts, but let a shorter delay (agent_settled after agent_end) win.
		if (this.snapshotTimer) {
			if (!this.pendingSnapshotEarlier(delay)) return;
			clearTimeout(this.snapshotTimer);
		}
		this.snapshotDueAt = Date.now() + Math.max(delay, 0);
		this.snapshotTimer = setTimeout(() => {
			this.snapshotTimer = null;
			this.snapshotDueAt = 0;
			void this.refreshSnapshot();
		}, Math.max(delay, 0));
	}

	private snapshotDueAt = 0;

	private pendingSnapshotEarlier(delay: number): boolean {
		return this.snapshotDueAt > 0 && Date.now() + Math.max(delay, 0) < this.snapshotDueAt;
	}

	async prompt(text: string, images: unknown[] | undefined, behavior: "steer" | "followUp" | undefined, policy: string): Promise<Json> {
		if (!text.trim() && !(images && images.length)) throw new HttpError(400, "消息为空");
		this.policy = policy === "readonly" || policy === "plan" ? policy : "full";
		const message = this.wrapPolicy(text, this.policy);
		const payload: Json = { message };
		if (images && images.length) payload.images = images;
		if (this.running) payload.streamingBehavior = behavior === "steer" ? "steer" : "followUp";
		const result = await this.agent?.command<Json>("prompt", payload, 60_000);
		return result ?? {};
	}

	private wrapPolicy(text: string, policy: "full" | "readonly" | "plan"): string {
		if (policy === "readonly") {
			return `【运行策略：只读】本轮只做读取、检索与分析；不要写入文件、不要执行有副作用的命令。\n\n${text}`;
		}
		if (policy === "plan") {
			return `【运行策略：计划模式】先给出可执行方案、影响范围与回滚方式，等我确认后再动手。\n\n${text}`;
		}
		return text;
	}

	async dispose(): Promise<void> {
		this.stopMetricsLoop();
		if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
		await this.agent?.dispose();
	}
}

const hub = new WorkspaceHub();

// ---------------------------------------------------------------- http helpers

function json(res: ServerResponse, status: number, body: unknown): void {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
		"content-length": Buffer.byteLength(payload),
	});
	res.end(payload);
}

function error(res: ServerResponse, status: number, message: string): void {
	json(res, status, { ok: false, error: message });
}

async function readBody(req: IncomingMessage): Promise<Json> {
	const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
	if (!contentType.startsWith("application/json")) throw new HttpError(415, "请求内容类型必须是 application/json");
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		const buffer = chunk as Buffer;
		size += buffer.length;
		if (size > MAX_BODY) throw new HttpError(413, "请求体过大");
		chunks.push(buffer);
	}
	if (!chunks.length) return {};
	const text = Buffer.concat(chunks).toString("utf8");
	try {
		return JSON.parse(text) as Json;
	} catch {
		throw new HttpError(400, "请求体不是合法 JSON");
	}
}

/** Hostname part of a Host header, keeping IPv6 brackets (`[::1]:4321` → `[::1]`). */
function hostnameOf(hostHeader: string): string {
	const value = hostHeader.trim().toLowerCase();
	if (!value) return "";
	if (value.startsWith("[")) {
		const end = value.indexOf("]");
		return end >= 0 ? value.slice(0, end + 1) : value;
	}
	return value.split(":")[0];
}

/** Reject DNS-rebinding hosts and cross-site browser requests (CSRF against a loopback server). */
function trustedRequest(req: IncomingMessage): boolean {
	const host = String(req.headers.host ?? "").trim();
	if (!host) return false;
	const hostname = hostnameOf(host);
	if (!BIND_ALL && !ALLOWED_HOSTNAMES.has(hostname)) return false;
	const origin = req.headers.origin;
	if (origin !== undefined) {
		if (origin === "null") return false;
		let originUrl: URL;
		try {
			originUrl = new URL(origin);
		} catch {
			return false;
		}
		if (originUrl.host.toLowerCase() !== host.toLowerCase()) return false;
	}
	const site = req.headers["sec-fetch-site"];
	if (typeof site === "string" && site.toLowerCase() === "cross-site") return false;
	return true;
}

/** True when `target` is `root` itself or something below it; unlike a string prefix test this
 * does not accept a sibling whose name merely starts with root's name (`sessions-evil`). */
function insideDir(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function insideWorkspace(target: string): boolean {
	return insideDir(WORKSPACE, target);
}

function resolveWorkspacePath(input: unknown): string {
	const value = typeof input === "string" && input.trim() ? input : ".";
	const target = resolve(WORKSPACE, value);
	if (!insideWorkspace(target)) throw new HttpError(403, "路径超出工作区范围");
	return target;
}

/** Symlinks inside the workspace must not point outside it; missing paths pass through (404 later). */
async function assertRealInside(root: string, target: string): Promise<string> {
	let real: string;
	try {
		real = await realpath(target);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return target;
		throw error;
	}
	if (!insideDir(root, real)) throw new HttpError(403, "路径超出允许范围");
	return real;
}

const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff2": "font/woff2",
	".map": "application/json",
	".txt": "text/plain; charset=utf-8",
};

// ---------------------------------------------------------------- file APIs

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", ".artifacts", "__pycache__"]);

async function listDirectory(target: string): Promise<Json> {
	const entries = await readdir(target, { withFileTypes: true });
	const items = await Promise.all(
		entries
			.filter((entry) => !entry.name.startsWith(".") || entry.name === ".pi")
			.map(async (entry) => {
				const full = join(target, entry.name);
				let size = 0;
				let mtime = 0;
				try {
					const info = await stat(full);
					size = info.size;
					mtime = info.mtimeMs;
				} catch {
					// ignore
				}
				return {
					name: entry.name,
					path: relative(WORKSPACE, full).split(sep).join("/"),
					dir: entry.isDirectory(),
					size,
					mtime,
				};
			}),
	);
	items.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
	return {
		path: relative(WORKSPACE, target).split(sep).join("/") || ".",
		parent: insideWorkspace(dirname(target)) && target !== WORKSPACE ? relative(WORKSPACE, dirname(target)).split(sep).join("/") : null,
		entries: items,
	};
}

interface FileIndexEntry {
	path: string;
	name: string;
	dir: boolean;
	lowerPath: string;
	lowerName: string;
}

const MAX_INDEX_ENTRIES = 60_000;
const FILE_INDEX_TTL_MS = 10_000;
let fileIndex: { at: number; entries: FileIndexEntry[]; truncated: boolean } | null = null;

/** One cached walk of the workspace; repeated searches filter this list instead of hitting the disk. */
async function getFileIndex(): Promise<{ entries: FileIndexEntry[]; truncated: boolean }> {
	if (fileIndex && Date.now() - fileIndex.at < FILE_INDEX_TTL_MS) return fileIndex;
	const entries: FileIndexEntry[] = [];
	let truncated = false;

	async function walk(dir: string): Promise<void> {
		if (entries.length >= MAX_INDEX_ENTRIES) {
			truncated = true;
			return;
		}
		let list: Awaited<ReturnType<typeof readdir>>;
		try {
			list = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of list) {
			if (entries.length >= MAX_INDEX_ENTRIES) {
				truncated = true;
				return;
			}
			if (entry.name.startsWith(".") && entry.name !== ".pi") continue;
			if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
			const full = join(dir, entry.name);
			const rel = relative(WORKSPACE, full).split(sep).join("/");
			const dirFlag = entry.isDirectory();
			entries.push({ path: rel, name: entry.name, dir: dirFlag, lowerPath: rel.toLowerCase(), lowerName: entry.name.toLowerCase() });
			if (dirFlag) await walk(full);
		}
	}

	await walk(WORKSPACE);
	fileIndex = { at: Date.now(), entries, truncated };
	return fileIndex;
}

async function searchFiles(query: string): Promise<unknown[]> {
	const needle = query.trim().toLowerCase();
	if (!needle) return [];
	const { entries } = await getFileIndex();
	const results: Array<FileIndexEntry & { score: number }> = [];
	for (const entry of entries) {
		if (!entry.lowerPath.includes(needle)) continue;
		const score = entry.lowerName === needle ? 0 : entry.lowerName.startsWith(needle) ? 1 : entry.lowerName.includes(needle) ? 2 : 3;
		results.push({ ...entry, score });
	}
	return results
		.sort(
			(a, b) =>
				a.score - b.score ||
				Number(a.dir) - Number(b.dir) ||
				a.path.length - b.path.length ||
				a.path.localeCompare(b.path),
		)
		.slice(0, 40)
		.map(({ path, name, dir }) => ({ path, name, dir }));
}

async function readTextFile(target: string): Promise<Json> {
	const info = await stat(target);
	if (!info.isFile()) throw new HttpError(400, "不是文件");
	if (info.size > 600 * 1024) throw new HttpError(413, "文件过大，暂不支持预览");
	const buffer = await readFile(target);
	if (buffer.includes(0)) throw new HttpError(415, "二进制文件，暂不支持预览");
	return {
		path: relative(WORKSPACE, target).split(sep).join("/"),
		size: info.size,
		mtime: info.mtimeMs,
		text: buffer.toString("utf8"),
	};
}

// ---------------------------------------------------------------- routes

async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
	const path = url.pathname;

	if (path === "/api/bootstrap" && req.method === "GET") {
		json(res, 200, { ok: true, ...hub.snapshot(), log: log.slice(-80) });
		return;
	}

	if (path === "/api/bootstrap" && req.method === "POST") {
		await hub.refreshBootstrap();
		json(res, 200, { ok: true, ...hub.snapshot() });
		return;
	}

	if (path === "/api/events" && req.method === "GET") {
		res.writeHead(200, {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-cache, no-transform",
			connection: "keep-alive",
			"x-accel-buffering": "no",
		});
		res.write("retry: 2000\n\n");
		res.write(`event: snapshot\ndata: ${JSON.stringify(hub.snapshot())}\n\n`);
		sseClients.add(res);
		const heartbeat = setInterval(() => {
			try {
				res.write(": ping\n\n");
			} catch {
				clearInterval(heartbeat);
			}
		}, 20_000);
		heartbeat.unref?.();
		req.on("close", () => {
			clearInterval(heartbeat);
			sseClients.delete(res);
		});
		return;
	}

	if (path === "/api/prompt" && req.method === "POST") {
		const body = await readBody(req);
		const text = typeof body.text === "string" ? body.text : "";
		const images = Array.isArray(body.images) ? body.images : undefined;
		const behavior = body.behavior === "steer" ? "steer" : body.behavior === "followUp" ? "followUp" : undefined;
		const policy = typeof body.policy === "string" ? body.policy : hub.policy;
		const result = await hub.prompt(text, images, behavior, policy);
		json(res, 200, { ok: true, result });
		return;
	}

	if (path === "/api/demo/reset" && req.method === "POST") {
		if (hub.mode !== "demo") {
			error(res, 400, "仅演示模式可重置");
			return;
		}
		await hub.resetDemo();
		await hub.refreshBootstrap();
		sendSse("snapshot", hub.snapshot());
		json(res, 200, { ok: true, ...hub.snapshot() });
		return;
	}

	if (path === "/api/abort" && req.method === "POST") {
		await hub.agent?.command("abort", {}, 180_000);
		json(res, 200, { ok: true });
		return;
	}

	if (path === "/api/queue/clear" && req.method === "POST") {
		const result = await hub.agent?.command("clear_queue", {}, 15_000);
		json(res, 200, { ok: true, result });
		return;
	}

	if (path === "/api/model" && req.method === "POST") {
		const body = await readBody(req);
		const result = await hub.agent?.command("set_model", { provider: body.provider, modelId: body.modelId }, 25_000);
		const state = await hub.tryCommand("get_state");
		if (state) hub.state = state;
		sendSse("snapshot", hub.snapshot());
		json(res, 200, { ok: true, model: result, state });
		return;
	}

	if (path === "/api/thinking" && req.method === "POST") {
		const body = await readBody(req);
		await hub.agent?.command("set_thinking_level", { level: body.level }, 15_000);
		const state = await hub.tryCommand("get_state");
		if (state) hub.state = state;
		sendSse("snapshot", hub.snapshot());
		json(res, 200, { ok: true, state });
		return;
	}

	if (path === "/api/session/new" && req.method === "POST") {
		const body = await readBody(req);
		await hub.agent?.command("new_session", body.name ? { name: body.name } : {}, 30_000);
		await hub.refreshSnapshot();
		json(res, 200, { ok: true, ...hub.snapshot() });
		return;
	}

	if (path === "/api/session/switch" && req.method === "POST") {
		const body = await readBody(req);
		const target = typeof body.path === "string" ? body.path : "";
		if (hub.mode === "demo") {
			await hub.agent?.command("switch_session", { sessionPath: target }, 15_000);
			await hub.refreshSnapshot();
			json(res, 200, { ok: true, ...hub.snapshot() });
			return;
		}
		const absolute = resolve(target);
		// Compare by path components, not by string prefix: `sessions-evil/x.jsonl` starts with
		// `sessions` as text but is a sibling directory, not a session file.
		if (!insideDir(resolve(sessionsRoot()), absolute) || !absolute.toLowerCase().endsWith(".jsonl")) {
			error(res, 400, "只能切换到会话目录内的 .jsonl 文件");
			return;
		}
		const rootReal = await realpath(sessionsRoot()).catch(() => resolve(sessionsRoot()));
		const targetReal = await realpath(absolute).catch(() => null);
		if (!targetReal || !insideDir(rootReal, targetReal)) {
			error(res, 404, "会话文件不存在");
			return;
		}
		const result = await hub.agent?.command<Json>("switch_session", { sessionPath: targetReal }, 60_000);
		await hub.refreshSnapshot();
		json(res, 200, { ok: true, cancelled: Boolean(result?.cancelled), ...hub.snapshot() });
		return;
	}

	if (path === "/api/session/rename" && req.method === "POST") {
		const body = await readBody(req);
		const name = typeof body.name === "string" ? body.name.trim() : "";
		if (!name) {
			error(res, 400, "名称不能为空");
			return;
		}
		await hub.agent?.command("set_session_name", { name }, 15_000);
		await hub.refreshSnapshot();
		json(res, 200, { ok: true });
		return;
	}

	if (path === "/api/sessions" && req.method === "GET") {
		const all = url.searchParams.get("all") === "1";
		if (hub.agent instanceof DemoAgent) {
			json(res, 200, { ok: true, sessions: hub.agent.sessions() });
			return;
		}
		json(res, 200, { ok: true, sessions: await listSessions(WORKSPACE, { all, limit: 80 }) });
		return;
	}

	if (path === "/api/compact" && req.method === "POST") {
		await hub.agent?.command("compact", {}, 240_000);
		await hub.refreshSnapshot();
		json(res, 200, { ok: true });
		return;
	}

	if (path === "/api/export" && req.method === "POST") {
		const dir = join(sessionsRoot(), "exports");
		await mkdir(dir, { recursive: true });
		const target = join(dir, `pi-session-${new Date().toISOString().replace(/[:.]/g, "-")}.html`);
		const result = await hub.agent?.command<Json>("export_html", { outputPath: target }, 60_000);
		const written = typeof result?.path === "string" ? result.path : target;
		const downloadable = hub.mode === "live" ? basename(written) : null;
		json(res, 200, { ok: true, path: written, file: downloadable });
		return;
	}

	if (path === "/api/export/download" && req.method === "GET") {
		// Exports may contain model-authored markup, so only ever hand them back as a download.
		const file = url.searchParams.get("file") ?? "";
		const safe = basename(file);
		if (!safe || safe !== file || !safe.endsWith(".html")) {
			error(res, 400, "无效的导出文件名");
			return;
		}
		const target = join(sessionsRoot(), "exports", safe);
		const info = await stat(target).catch(() => null);
		if (!info?.isFile()) {
			error(res, 404, "导出文件不存在");
			return;
		}
		res.writeHead(200, {
			"content-type": "text/html; charset=utf-8",
			"content-disposition": `attachment; filename="${safe}"`,
			"content-length": info.size,
			"cache-control": "no-store",
			"content-security-policy": "sandbox",
		});
		createReadStream(target).pipe(res);
		return;
	}

	if (path === "/api/policy" && req.method === "POST") {
		const body = await readBody(req);
		const value = String(body.policy ?? "full");
		hub.policy = value === "readonly" || value === "plan" ? value : "full";
		json(res, 200, { ok: true, policy: hub.policy });
		return;
	}

	if (path === "/api/files" && req.method === "GET") {
		const target = resolveWorkspacePath(url.searchParams.get("path"));
		await assertRealInside(WORKSPACE, target);
		json(res, 200, { ok: true, ...(await listDirectory(target)) });
		return;
	}

	if (path === "/api/files/search" && req.method === "GET") {
		json(res, 200, { ok: true, files: await searchFiles(url.searchParams.get("q") ?? "") });
		return;
	}

	if (path === "/api/files/content" && req.method === "GET") {
		const target = resolveWorkspacePath(url.searchParams.get("path"));
		await assertRealInside(WORKSPACE, target);
		json(res, 200, { ok: true, ...(await readTextFile(target)) });
		return;
	}

	if (path === "/api/terminal" && req.method === "POST") {
		if (hub.policy === "readonly") {
			error(res, 403, "当前是只读模式，终端已锁定。切换为完全权限后可执行命令。");
			return;
		}
		const body = await readBody(req);
		const command = typeof body.command === "string" ? body.command.trim() : "";
		if (!command) {
			error(res, 400, "命令为空");
			return;
		}
		let cwd = WORKSPACE;
		try {
			cwd = resolveWorkspacePath(body.cwd);
			await assertRealInside(WORKSPACE, cwd);
		} catch {
			cwd = WORKSPACE;
		}
		await streamTerminal(res, command, cwd);
		return;
	}

	if (path === "/api/log" && req.method === "GET") {
		json(res, 200, { ok: true, log });
		return;
	}

	error(res, 404, `未知接口：${path}`);
}

/** Line-buffered decoder that accepts both UTF-8 and legacy GBK output on Windows. */
class MixedDecoder {
	private buffer: Buffer = Buffer.alloc(0);
	private readonly strictUtf8 = new TextDecoder("utf-8", { fatal: true });
	private readonly gbk = new TextDecoder("gbk");

	push(chunk: Buffer): string {
		this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
		let output = "";
		let index = this.buffer.indexOf(0x0a);
		while (index >= 0) {
			output += this.decodeLine(this.buffer.subarray(0, index + 1));
			this.buffer = this.buffer.subarray(index + 1);
			index = this.buffer.indexOf(0x0a);
		}
		return output;
	}

	flush(): string {
		if (!this.buffer.length) return "";
		const rest = this.buffer;
		this.buffer = Buffer.alloc(0);
		return this.decodeLine(rest);
	}

	private decodeLine(bytes: Buffer): string {
		try {
			return this.strictUtf8.decode(bytes);
		} catch {
			return this.gbk.decode(bytes);
		}
	}
}

/** How to invoke a shell for one command: cmd uses verbatim /s /c, PowerShell -Command, POSIX shells -lc. */
function shellInvocation(shell: string, command: string): { args: string[]; verbatim: boolean } {
	const name = basename(shell).toLowerCase().replace(/\.exe$/, "");
	if (name === "cmd") {
		// cmd /s /c with one verbatim quoted string: Node's default argument escaping would
		// turn inner quotes into \" (which cmd does not understand), breaking `node -e "..."`.
		return { args: [`/d /s /c "${command}"`], verbatim: true };
	}
	if (name === "powershell" || name === "pwsh") {
		return { args: ["-NoProfile", "-NonInteractive", "-Command", command], verbatim: false };
	}
	return { args: ["-lc", command], verbatim: false };
}

async function streamTerminal(res: ServerResponse, command: string, cwd: string): Promise<void> {
	const isWin = process.platform === "win32";
	const shell = process.env.PI_WEB_SHELL || (isWin ? process.env.ComSpec || "cmd.exe" : "/bin/bash");

	res.writeHead(200, {
		"content-type": "application/x-ndjson; charset=utf-8",
		"cache-control": "no-store",
		"x-accel-buffering": "no",
	});
	const write = (value: Json): void => {
		if (!res.writableEnded) res.write(`${JSON.stringify(value)}\n`);
	};
	write({ type: "start", command, cwd, shell });
	const invocation = shellInvocation(shell, command);
	const child = spawn(shell, invocation.args, {
		cwd,
		env: process.env,
		windowsHide: true,
		windowsVerbatimArguments: invocation.verbatim,
	});
	if (isWin) {
		// Windows pipes mix encodings: cmd/PowerShell builtins speak the OEM code page (GBK on
		// zh-CN systems) while node/python/modern CLIs emit UTF-8. Decode line by line: valid
		// UTF-8 wins, otherwise fall back to GBK, so both look right in the browser.
		const outDecoder = new MixedDecoder();
		const errDecoder = new MixedDecoder();
		child.stdout.on("data", (chunk: Buffer) => {
			const text = outDecoder.push(chunk);
			if (text) write({ type: "out", stream: "stdout", text });
		});
		child.stderr.on("data", (chunk: Buffer) => {
			const text = errDecoder.push(chunk);
			if (text) write({ type: "out", stream: "stderr", text });
		});
		child.on("error", (err) => {
			write({ type: "out", stream: "stderr", text: `启动失败：${err.message}\n` });
			write({ type: "exit", code: null });
			res.end();
		});
		child.on("close", (code) => {
			const rest = outDecoder.flush();
			if (rest) write({ type: "out", stream: "stdout", text: rest });
			const restErr = errDecoder.flush();
			if (restErr) write({ type: "out", stream: "stderr", text: restErr });
			write({ type: "exit", code });
			res.end();
		});
	} else {
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => write({ type: "out", stream: "stdout", text: chunk }));
		child.stderr.on("data", (chunk: string) => write({ type: "out", stream: "stderr", text: chunk }));
		child.on("error", (err) => {
			write({ type: "out", stream: "stderr", text: `启动失败：${err.message}\n` });
			write({ type: "exit", code: null });
			res.end();
		});
		child.on("close", (code) => {
			write({ type: "exit", code });
			res.end();
		});
	}
	res.on("close", () => {
		if (child.exitCode === null) child.kill();
	});
}

async function serveStatic(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
	const requested = url.pathname === "/" ? "/index.html" : url.pathname;
	let decoded: string;
	try {
		decoded = decodeURIComponent(requested);
	} catch {
		throw new HttpError(400, "无效的请求路径");
	}
	if (decoded.includes("\0")) throw new HttpError(400, "无效的请求路径");
	const target = join(PUBLIC_DIR, decoded);
	if (!insideDir(PUBLIC_DIR, target)) {
		error(res, 403, "forbidden");
		return;
	}
	let info: Awaited<ReturnType<typeof stat>>;
	try {
		info = await stat(target);
	} catch {
		error(res, 404, "not found");
		return;
	}
	if (!info.isFile()) {
		error(res, 404, "not found");
		return;
	}
	res.writeHead(200, {
		"content-type": MIME[extname(target)] ?? "application/octet-stream",
		"cache-control": "no-cache",
		"content-length": info.size,
	});
	createReadStream(target).pipe(res);
}

// ---------------------------------------------------------------- boot

const server = createServer((req, res) => {
	let url: URL;
	try {
		url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${HOST}:${PORT}`}`);
	} catch {
		url = new URL("/", `http://${HOST}:${PORT}`);
	}
	void (async () => {
		try {
			if (!trustedRequest(req)) {
				error(res, 403, "拒绝来自未知来源的请求");
				return;
			}
			if (url.pathname.startsWith("/api/")) {
				await handleApi(req, res, url);
				return;
			}
			if (req.method !== "GET" && req.method !== "HEAD") {
				error(res, 405, "method not allowed");
				return;
			}
			await serveStatic(req, res, url);
		} catch (cause) {
			const message = cause instanceof Error ? cause.message : String(cause);
			const errno = (cause as NodeJS.ErrnoException).code;
			const status = cause instanceof HttpError ? cause.status : errno === "ENOENT" ? 404 : errno === "ENOTDIR" ? 400 : 500;
			note(`request failed: ${url.pathname} ${message}`, status >= 500 ? "error" : "warn");
			if (!res.headersSent) error(res, status, status === 404 && errno === "ENOENT" ? "文件或目录不存在" : message);
			else res.end();
		}
	})();
});

async function main(): Promise<void> {
	await hub.start();
	server.on("error", (cause) => {
		note(`server failed to listen on ${HOST}:${PORT}: ${cause.message}`, "error");
		process.exit(1);
	});
	server.listen(PORT, HOST, () => {
		process.stdout.write(`\n  pi web  ·  http://${HOST}:${PORT}\n  workspace  ${WORKSPACE}\n  agent      ${hub.mode === "live" ? hub.binary : "演示模式（未连接 pi）"}\n\n`);
	});
}

let shuttingDown = false;
async function shutdown(code = 0): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	for (const client of sseClients) {
		try {
			client.end();
		} catch {
			// ignore
		}
	}
	server.close();
	await hub.dispose();
	process.exit(code);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
process.on("uncaughtException", (error) => {
	note(`uncaught: ${error.stack ?? error.message}`, "error");
	// Node state is not trustworthy after an uncaught exception; exit so a supervisor can restart.
	void shutdown(1);
});

await main();
