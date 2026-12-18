// pi web workspace server: local HTTP + SSE in front of `pi --mode rpc`.
// Zero runtime dependencies, runs on Node >= 22.19 via built-in type stripping.
import { accessSync, constants, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, renameSync, writeFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import { mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { homedir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { spawn, type ChildProcess } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { closePtys, countPtys, sizeOf, streamPty, writePty } from "./pty.ts";
import { configure, resourceStats, underPressure } from "./resources.ts";
import { FileSearch } from "./file-search.ts";
import { RunState } from "./run-state.ts";
import { DemoAgent } from "./demo-agent.ts";
import { type LaunchSpec, type PiRecord, PiBridge, resolvePiLaunch } from "./pi-bridge.ts";
import { listSessions, moveSessions, sessionsRoot, type SessionSummary } from "./sessions.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_DIR = resolve(HERE, "..");
const PUBLIC_DIR = join(APP_DIR, "public");
const WORKSPACE = resolve(process.env.PI_WEB_CWD ?? process.cwd());

const PORT = Number(process.env.PORT ?? 4321);
const HOST = process.env.HOST ?? "127.0.0.1";
const FORCE_DEMO = process.argv.includes("--demo") || process.env.PI_WEB_DEMO === "1";
const WORKSPACE_CONFIG = process.env.PI_WEB_WORKSPACES_FILE ?? join(homedir(), ".pi", "agent", FORCE_DEMO ? "pi-web-demo-workspaces.json" : "pi-web-workspaces.json");
const MAX_BODY = 32 * 1024 * 1024;
const BIND_ALL = HOST === "0.0.0.0" || HOST === "::";
const ALLOWED_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]", HOST.toLowerCase()]);
/** Optional Host allowlist for public/VPS deployments; hostnames only, comma separated. */
const HOST_ALLOWLIST = new Set(
	String(process.env.PI_WEB_ALLOWED_HOSTS ?? "")
		.split(",")
		.map((item) => item.trim().toLowerCase())
		.filter(Boolean),
);
const AUTH_DISABLED = ["0", "false", "off", "no"].includes(String(process.env.PI_WEB_AUTH ?? "1").trim().toLowerCase());
const AUTH_ENABLED = !AUTH_DISABLED;
const TOKEN_FILE = String(process.env.PI_WEB_TOKEN_FILE ?? "").trim();
const AUTH_TOKEN = initialAuthToken();
const AUTH_COOKIE = FORCE_DEMO ? "pi_web_demo_" + PORT : "pi_web_auth";
const COOKIE_SECURE_MODE = String(process.env.PI_WEB_COOKIE_SECURE ?? "auto").trim().toLowerCase();
const resources = configure();
const TERMINAL_MAX_SESSIONS = resources.terminals;
const TERMINAL_IDLE_MS = resources.terminalIdle;
const SSE_HEARTBEAT_MS = envNumber("PI_WEB_SSE_HEARTBEAT_MS", 20_000, 5_000, 120_000);

type Json = Record<string, unknown>;

function envNumber(name: string, fallback: number, min: number, max: number): number {
	const raw = Number(process.env[name] || fallback);
	return Number.isFinite(raw) && raw >= min && raw <= max ? Math.floor(raw) : fallback;
}

/** Token precedence: explicit env, then a persistent file (created 0600), then a per-start token. */
function initialAuthToken(): string {
	const explicit = String(process.env.PI_WEB_TOKEN ?? "").trim();
	if (explicit) return explicit;
	if (!AUTH_ENABLED) return "";
	if (TOKEN_FILE) {
		try {
			const existing = readFileSync(TOKEN_FILE, "utf8").trim();
			if (existing) return existing;
		} catch {
			// no file yet
		}
		const generated = randomBytes(24).toString("base64url");
		try {
			mkdirSync(dirname(TOKEN_FILE), { recursive: true });
			writeFileSync(TOKEN_FILE, `${generated}\n`, { encoding: "utf8", mode: 0o600 });
			return generated;
		} catch (cause) {
			process.stderr.write(`could not write token file ${TOKEN_FILE}: ${(cause as Error).message}\n`);
		}
	}
	return randomBytes(24).toString("base64url");
}

const SECURITY_HEADERS: Record<string, string> = {
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
	"x-frame-options": "DENY",
	"content-security-policy":
		"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function securityHeaders(): Record<string, string> {
	return { ...SECURITY_HEADERS };
}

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

const requestHub = new AsyncLocalStorage<WorkspaceHub>();
const log: string[] = [];

// ---------------------------------------------------------------- workspaces

interface WorkspaceInfo {
	cwd: string;
	name: string;
	isDefault: boolean;
	exists: boolean;
}

function workspaceKey(value: string): string {
	const resolved = resolve(value);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

type Policy = "full" | "plan" | "readonly";
const policies = new Map<string, Policy>();
const workspaceNames = new Map<string, string>();

let preferred = WORKSPACE;
let lastWorkspace = "";
let lastSession = "";
let startup = process.env.PI_WEB_RESUME === "1" ? "resume" : "blank";

function readAddedWorkspaces(): string[] {
	try {
		const raw = JSON.parse(readFileSync(WORKSPACE_CONFIG, "utf8")) as unknown;
		const list = Array.isArray(raw) ? raw : Array.isArray((raw as Json)?.workspaces) ? ((raw as Json).workspaces as unknown[]) : [];
		const names = (raw as Json)?.names;
		if (names && typeof names === "object" && !Array.isArray(names)) {
			for (const [cwd, name] of Object.entries(names as Record<string, unknown>)) {
				if (typeof name === "string" && name.trim()) workspaceNames.set(workspaceKey(cwd), name.trim());
			}
		}
		const config = raw as Json;
		if (config.version === 2) {
			if (config.policies && typeof config.policies === "object") {
				for (const [path, value] of Object.entries(config.policies)) {
					if (value === "full" || value === "plan" || value === "readonly") policies.set(workspaceKey(path), value);
				}
			}
			if (typeof config.preferred === "string") preferred = config.preferred;
			if (typeof config.lastSession === "string") lastSession = config.lastSession;
			if (typeof config.lastWorkspace === "string") lastWorkspace = config.lastWorkspace;
			if (config.startup === "resume" || config.startup === "choose" || config.startup === "blank") startup = config.startup;
		} else list.unshift(WORKSPACE);
		const seen = new Set<string>();
		const out: string[] = [];
		for (const item of list) {
			if (typeof item !== "string" || !item.trim()) continue;
			const resolved = resolve(item);
			const key = workspaceKey(resolved);
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(resolved);
		}
		return out;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return [WORKSPACE];
	}
}

let addedWorkspaces = readAddedWorkspaces();

function writeAddedWorkspaces(): void {
	mkdirSync(dirname(WORKSPACE_CONFIG), { recursive: true });
	const names: Record<string, string> = {};
	for (const [key, value] of workspaceNames) names[key] = value;
	const temp = WORKSPACE_CONFIG + "." + process.pid + ".tmp";
	const config = { version: 2, workspaces: addedWorkspaces, names, policies: Object.fromEntries(policies), preferred, lastWorkspace, lastSession, startup };
	writeFileSync(temp, JSON.stringify(config, null, 2) + "\n", "utf8");
	renameSync(temp, WORKSPACE_CONFIG);
}

function workspaceNameFor(cwd: string, fallback: string): string {
	return workspaceNames.get(workspaceKey(cwd)) ?? fallback;
}

function listWorkspaces(): WorkspaceInfo[] {
	const items: WorkspaceInfo[] = [];
	for (const cwd of addedWorkspaces) {
		let exists = false;
		try {
			exists = statSync(cwd).isDirectory();
		} catch {
			// directory was removed or is unreadable
		}
		items.push({ cwd, name: workspaceNameFor(cwd, basename(cwd) || cwd), isDefault: cwd === preferred, exists });
	}
	return items;
}

function workspaceDisplayName(cwd: string): string {
	return workspaceNameFor(cwd, basename(cwd) || cwd);
}

function expandHomePath(value: string): string {
	if (value === "~") return homedir();
	if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2));
	return value;
}

/** Open a folder (or select a file) in the operating system's file manager. */
function revealInFileManager(target: string): void {
	try {
		const isDir = statSync(target).isDirectory();
		if (process.platform === "win32") {
			const args = isDir ? [target] : ["/select,", target];
			spawn("explorer.exe", args, { detached: true, stdio: "ignore", windowsHide: true }).unref();
		} else if (process.platform === "darwin") {
			spawn("open", isDir ? [target] : ["-R", target], { detached: true, stdio: "ignore" }).unref();
		} else {
			spawn("xdg-open", [isDir ? target : dirname(target)], { detached: true, stdio: "ignore" }).unref();
		}
	} catch (error) {
		note(`reveal failed: ${(error as Error).message}`, "warn");
	}
}

function note(message: string, level: "info" | "warn" | "error" = "info"): void {
	const line = `${new Date().toISOString()} ${level} ${message}`;
	log.push(line);
	if (log.length > 300) log.splice(0, log.length - 300);
	if (level !== "info") process.stderr.write(`${line}\n`);
}

class WorkspaceHub {
	readonly clients = new Set<ServerResponse>();
	private congested = new WeakMap<ServerResponse, number>();
	workerId = "";
	lastActivity = Date.now();
	requests = 0;
	canRetire(now: number) {
		return !!this.workerId && !!this.workspaceCwd && !this.requests && !this.running && !this.pendingCount &&
			!this.clients.size && !this.sessionOpsInFlight && !this.reconnecting && !countPtys(this) &&
			![...terminalSessions.values()].some(session => session.owner === this && session.run) &&
			now - this.lastActivity >= resources.workerIdle;
	}
	sendSse(event: string, data: unknown): void {
		if (!this.clients.size) return;
		const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
		for (const client of this.clients) {
			try {
				// A stalled browser can recover from a snapshot instead of retaining an unbounded event queue.
				if (client.writableLength > 4 * 1024 * 1024) {
					const since = this.congested.get(client);
					if (!since) this.congested.set(client, Date.now());
					else if (Date.now() - since > 15000) {
						this.clients.delete(client);
						client.destroy();
						continue;
					}
				} else this.congested.delete(client);
				client.write(payload);
			} catch {
				this.clients.delete(client);
			}
		}
	}
	get pendingCount() { return this.pendingUi.size; }
	private stream = new RunState(resources.toolChars);
	recovery = "";
	private closed = false;
	private failures: number[] = [];
	private reconnecting = false;

	private reconnect() {
		if (this.closed || this.recovery || shuttingDown) return;
		this.reconnecting = true;
		const state = this.state;
		const cwd = this.workspaceCwd;
		const saved = this.sessions.find(s => s.id === state.sessionId)?.path;
		this.agent = null;
		this.running = false;
		this.stopMetricsLoop();
		this.cancelPendingExtensionUi("disconnected");
		this.sessionEpoch++;
		this.stream = new RunState(resources.toolChars);
		this.recovery = "pi 已断开，正在重连。中断的任务不会自动重发。";
		this.sendSse("snapshot", this.snapshot());
		void this.enqueueSessionOp(async () => {
			while (!this.closed && !this.agent) {
				this.failures = this.failures.filter(t => Date.now() - t < 60000);
				if (this.failures.length >= 3) break;
				await new Promise(resolve => setTimeout(resolve, 500 * 2 ** this.failures.length));
				if (this.closed) return;
				this.failures.push(Date.now());
				const path = typeof state.sessionFile === "string" ? state.sessionFile : saved;
				if (path && !existsSync(path) && this.entries.length) break;
				if (!await this.startBridge(this.launch, path && existsSync(path) ? ["--session", path] : [], cwd)) continue;
				await this.restoreSelection(state);
				await this.refreshBootstrap();
			}
		}).catch(error => note(String(error), "error")).finally(() => {
			if (this.closed) return;
			this.reconnecting = false;
			this.recovery = this.agent ? "" : "pi 重连失败，请检查配置后重试";
			this.sendSse("snapshot", this.snapshot());
			if (this.agent) this.sendSse("notice", { level: "info", text: "pi 已重新连接，请确认中断的任务。" });
		});
	}

	retry() {
		if (this.agent || !this.recovery || this.reconnecting) return;
		this.failures = [];
		this.recovery = "";
		this.reconnect();
	}

	readonly mode: "live" | "demo" = FORCE_DEMO ? "demo" : "live";
	binary = "";
	agent: PiBridge | DemoAgent | null = null;
	/** Workspace of the active session; also the root for files, search and new terminals. */
	private cwd = "";
	get workspaceCwd() { return this.cwd; }
	set workspaceCwd(value: string) {
		if (value !== this.cwd) closePtys(this);
		this.cwd = value;
	}
	private demo: DemoAgent | null = null;
	private launch: LaunchSpec | null = null;
	state: Json = {};
	models: unknown[] = [];
	commands: unknown[] = [];
	stats: Json = {};
	entries: unknown[] = [];
	sessions: SessionSummary[] = [];
	running = false;
	get policy(): Policy {
		return this.workspaceCwd ? policies.get(workspaceKey(this.workspaceCwd)) ?? "full" : "full";
	}
	private sessionEpoch = 0;
	private sessionOpsInFlight = 0;
	private sessionQueue: Promise<void> = Promise.resolve();
	private readonly pendingUi = new Map<
		string,
		{ id: string; method: string; request: PiRecord; timer: NodeJS.Timeout | null }
	>();
	private runStartedAt = 0;
	private runOutputTokens = 0;
	private steps = 0;
	private metricsTimer: NodeJS.Timeout | null = null;
	private snapshotTimer: NodeJS.Timeout | null = null;
	private lastSnapshotAt = 0;
	readonly startedAt = Date.now();

	async start(): Promise<void> {
		const available = listWorkspaces().filter(ws => ws.exists);
		const last = available.find(ws => ws.cwd === lastWorkspace);
		const resume = process.env.PI_WEB_RESUME === "1" || (process.env.PI_WEB_RESUME !== "0" && startup === "resume");
		const chosen = (resume && last) || available.find(ws => ws.isDefault) || last || available[0];
		if (startup === "choose" || !chosen) {
			await this.refreshSessions();
			return;
		}
		await this.connectWorkspace(chosen.cwd, resume);
		this.rememberWorkspace();
	}

	private async connectWorkspace(cwd: string, resume = false): Promise<void> {
		if (FORCE_DEMO) {
			this.binary = "scripted demo";
			this.demo ??= new DemoAgent({ cwd, onEvent: (record) => this.onAgentEvent(record) });
			this.agent = this.demo;
		} else {
			const launch = resolvePiLaunch();
			if (!launch) throw new Error("找不到 pi，请安装 pi 或配置 PI_WEB_PI。");

			const previous = resume && lastSession && lastWorkspace === cwd &&
				(await listSessions(cwd, { limit: Infinity })).find(item => item.id === lastSession && workspaceKey(item.cwd) === workspaceKey(cwd));
			const args = previous ? ["--session", previous.path] : resume ? ["--continue"] : [];
			const connected = await this.startBridge(launch, args, cwd);
			if (!connected && resume) {
				note("could not resume the previous session, starting a fresh one", "warn");
				await this.startBridge(launch, [], cwd);
			}
			if (!this.agent) throw new Error("无法连接 pi RPC，请检查上方启动日志。");
		}

		this.workspaceCwd = cwd;
		await this.refreshBootstrap();
	}

	private async startBridge(launch: ReturnType<typeof resolvePiLaunch>, extraArgs: string[], cwd = WORKSPACE): Promise<boolean> {
		if (!launch) return false;
		const bridge = new PiBridge(
			{
				cwd,
				extraArgs,
				onEvent: (record) => this.onAgentEvent(record),
				onExit: ({ code }) => {
					if (this.agent !== bridge) return;
					note(`pi exited with code ${code ?? "null"}`, "error");
					this.reconnect();
				},
				onLog: (line) => note(`pi: ${line}`),
			},
			launch,
		);
		try {
			await bridge.start();
			const state = await bridge.command("get_state", {}, 12_000);
			if (!state) throw new Error("pi did not answer get_state");
			if (this.closed) { await bridge.dispose(); return false; }
			this.agent = bridge;
			this.binary = launch.label;
			this.launch = launch;
			note(`connected to pi (${launch.label}) in ${cwd}`);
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
		this.sessionEpoch += 1;
		this.cancelPendingExtensionUi("demo-reset");
		this.stream = new RunState(resources.toolChars);
		const previous = this.agent;
		await previous?.dispose();
		this.agent = this.demo = new DemoAgent({ cwd: this.workspaceCwd, onEvent: (record) => this.onAgentEvent(record) });
		this.running = false;
		this.stopMetricsLoop();
		if (this.snapshotTimer) {
			clearTimeout(this.snapshotTimer);
			this.snapshotTimer = null;
		}
		this.snapshotDueAt = 0;
		this.state = {};
		this.stats = {};
		this.entries = [];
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
		const epoch = this.sessionEpoch;
		const state = await this.tryCommand<Json>("get_state", {}, 20_000);
		const [stats, entries, models, commands] = await Promise.all([
			this.tryCommand<Json>("get_session_stats"),
			this.tryCommand<{ entries: unknown[] }>("get_entries"),
			this.tryCommand<{ models: unknown[] }>("get_available_models"),
			this.tryCommand<{ commands: unknown[] }>("get_commands"),
		]);
		if (epoch !== this.sessionEpoch) return;
		if (state) this.state = state;
		if (stats) this.stats = stats;
		if (entries && !this.running) this.entries = entries.entries?.slice() ?? [];
		if (models) this.models = models.models ?? [];
		if (commands) this.commands = commands.commands ?? [];
		await this.refreshSessions();
	}

	async refreshSessions(): Promise<void> {
		const epoch = this.sessionEpoch;
		const sessions = await this.collectSessions();
		if (epoch !== this.sessionEpoch) return;
		this.sessions = sessions;
	}

	/** Sessions of every configured workspace, newest first. */
	async collectSessions(full = false, trash = false): Promise<SessionSummary[]> {
		if (FORCE_DEMO) return (this.demo?.sessions(trash) ?? []).filter(item =>
			addedWorkspaces.some(cwd => workspaceKey(cwd) === workspaceKey(item.cwd)));
		const roots = new Map<string, string>();
		for (const ws of listWorkspaces()) {
			if (ws.exists || trash) roots.set(workspaceKey(ws.cwd), ws.cwd);
		}
		const batches = await Promise.all(
			[...roots.values()].map((cwd) =>
				listSessions(cwd, { trash, limit: full ? Infinity : 80 }).catch(() => [] as SessionSummary[]),
			),
		);
		return batches
			.flat()
			.sort((a, b) => b.updatedAt - a.updatedAt)
			.slice(0, full ? Infinity : 300);
	}

	async refreshSnapshot(expectedEpoch = this.sessionEpoch): Promise<void> {
		this.lastSnapshotAt = Date.now();
		const state = await this.tryCommand<Json>("get_state", {}, 20_000);
		const [stats, entries] = await Promise.all([this.tryCommand<Json>("get_session_stats"), this.tryCommand<{ entries: unknown[] }>("get_entries")]);
		if (expectedEpoch !== this.sessionEpoch) return;
		if (state) this.state = state;
		if (stats) this.stats = stats;
		if (entries && !this.running) this.entries = entries.entries?.slice() ?? [];
		await this.refreshSessions();
		if (expectedEpoch !== this.sessionEpoch) return;
		this.rememberWorkspace();
		this.sendSse("snapshot", this.snapshot());
	}

	snapshot(): Json {
		return {
			mode: this.mode,
			binary: this.binary,
			workspace: { cwd: this.workspaceCwd, name: this.workspaceCwd ? workspaceDisplayName(this.workspaceCwd) : "" },
			startup, lastWorkspace,
			workspaces: listWorkspaces(),
			state: this.state,
			stats: this.stats,
			entries: this.entries,
			models: this.models,
			commands: this.commands,
			sessions: this.sessions,
			running: this.running,
			recovery: this.recovery,
			canRetry: !!this.recovery && !this.reconnecting,
			stream: this.running ? { live: this.stream.live, tools: [...this.stream.tools] } : null,
			queue: this.stream.queue,
			widgets: [...this.stream.widgets.values()],
			metrics: this.metrics(),
			policy: this.policy,
			epoch: this.sessionEpoch,
			extensionRequests: [...this.pendingUi.values()].map((entry) => entry.request),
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
		if (record.type === "extension_ui_request") {
			if (record.method === "setWidget" || record.method === "setStatus") return this.handleExtensionUi(record);
			if (this.sessionOpsInFlight > 0) {
				// A dialog asked for by the old session must not block pi while we switch: cancel it.
				const id = typeof record.id === "string" ? record.id : "";
				const method = String(record.method ?? "");
				const isDialog = method === "select" || method === "confirm" || method === "input" || method === "editor";
				if (id && isDialog && this.agent instanceof PiBridge) this.agent.respondExtensionUi(id, { cancelled: true });
				return;
			}
			this.handleExtensionUi(record);
			return;
		}
		// Events emitted by the old session while a switch/new-session command is in flight
		// belong to the epoch that was just replaced; dropping them keeps the new session clean.
		if (this.sessionOpsInFlight > 0) return;
		this.lastActivity = Date.now();
		this.stream.update(record, this.entries);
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
				this.sendSse("notice", { level: "info", text: `正在压缩上下文（${String(record.reason ?? "manual")}）…` });
				break;
			case "compaction_end":
				this.sendSse("notice", { level: "info", text: "上下文压缩完成。" });
				this.scheduleSnapshot(200);
				break;
			case "auto_retry_start":
				this.sendSse("notice", {
					level: "warn",
					text: `模型请求失败，第 ${String(record.attempt ?? 1)} 次重试：${String(record.errorMessage ?? "")}`,
				});
				break;
			case "extension_error":
				this.sendSse("notice", { level: "error", text: `扩展出错：${String(record.error ?? "")}` });
				break;
			case "web_notice":
				this.sendSse("notice", { level: String(record.level ?? "info"), text: String(record.text ?? "") });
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
		this.sendSse("agent", { ...record, epoch: this.sessionEpoch });
		if (record.type === "message_end" || record.type === "tool_execution_end") {
			this.sendSse("metrics", { ...this.metrics(), epoch: this.sessionEpoch });
		}
	}

	private startMetricsLoop(): void {
		this.stopMetricsLoop();
		this.metricsTimer = setInterval(() => this.sendSse("metrics", { ...this.metrics(), epoch: this.sessionEpoch }), 500);
		this.metricsTimer.unref?.();
	}

	private stopMetricsLoop(): void {
		if (this.metricsTimer) clearInterval(this.metricsTimer);
		this.metricsTimer = null;
	}

	private scheduleSnapshot(delay: number): void {
		// Coalesce bursts, but let a shorter delay (agent_settled after agent_end) win.
		const epoch = this.sessionEpoch;
		if (this.snapshotTimer) {
			if (!this.pendingSnapshotEarlier(delay)) return;
			clearTimeout(this.snapshotTimer);
		}
		this.snapshotDueAt = Date.now() + Math.max(delay, 0);
		this.snapshotTimer = setTimeout(() => {
			this.snapshotTimer = null;
			this.snapshotDueAt = 0;
			if (epoch === this.sessionEpoch) void this.refreshSnapshot(epoch);
		}, Math.max(delay, 0));
	}

	private snapshotDueAt = 0;

	private pendingSnapshotEarlier(delay: number): boolean {
		return this.snapshotDueAt > 0 && Date.now() + Math.max(delay, 0) < this.snapshotDueAt;
	}

	private handleExtensionUi(record: PiRecord): void {
		const id = typeof record.id === "string" ? record.id : "";
		const method = String(record.method ?? "");
		if (method === "setStatus" || method === "setWidget") {
			this.stream.widget(record);
			this.sendSse("extension_ui", { widgets: [...this.stream.widgets.values()], epoch: this.sessionEpoch });
			return;
		}
		if (!id) return;
		if (method === "notify") {
			const notifyType = String(record.notifyType ?? "info");
			const level = notifyType === "error" ? "error" : notifyType === "warning" ? "warn" : "info";
			this.sendSse("notice", { level, text: String(record.message ?? "") });
			return;
		}
		if (method === "select" || method === "confirm" || method === "input" || method === "editor") {
			const timeout = typeof record.timeout === "number" && record.timeout > 0 ? record.timeout : 0;
			const timer = timeout
				? setTimeout(() => {
						const pending = this.pendingUi.get(id);
						if (!pending) return;
						if (pending.timer) clearTimeout(pending.timer);
						this.pendingUi.delete(id);
						this.sendSse("extension_ui_resolved", { id, timedOut: true });
					}, timeout)
				: null;
			timer?.unref?.();
			this.pendingUi.set(id, { id, method, request: record, timer });
			this.sendSse("extension_ui", { request: record, epoch: this.sessionEpoch });
			return;
		}
		// Fire-and-forget updates (setTitle, set_editor_text, setStatus, setWidget) are
		// forwarded so the browser can apply the ones it supports.
		this.sendSse("extension_ui", { request: record, epoch: this.sessionEpoch });
	}

	/** Answer a pending extension dialog. Returns why a response was not sent otherwise. */
	respondExtensionUi(id: string, body: Json): "sent" | "missing" | "invalid" {
		const entry = this.pendingUi.get(id);
		if (!entry) return "missing";
		let response: Json;
		if (body.cancelled === true) {
			response = { cancelled: true };
		} else if (entry.method === "confirm" && typeof body.confirmed === "boolean") {
			response = { confirmed: body.confirmed };
		} else if ((entry.method === "select" || entry.method === "input" || entry.method === "editor") && typeof body.value === "string") {
			response = { value: body.value };
		} else {
			return "invalid";
		}
		if (entry.timer) clearTimeout(entry.timer);
		this.pendingUi.delete(id);
		if (this.agent instanceof PiBridge) this.agent.respondExtensionUi(id, response);
		this.sendSse("extension_ui_resolved", { id });
		return "sent";
	}

	private cancelPendingExtensionUi(reason: string): void {
		for (const [id, entry] of this.pendingUi) {
			if (entry.timer) clearTimeout(entry.timer);
			if (this.agent instanceof PiBridge) this.agent.respondExtensionUi(id, { cancelled: true });
			this.sendSse("extension_ui_resolved", { id, reason });
		}
		this.pendingUi.clear();
	}

	private beginSessionChange(): number {
		this.stream = new RunState(resources.toolChars);
		this.sessionEpoch += 1;
		this.sessionOpsInFlight += 1;
		this.running = false;
		this.runOutputTokens = 0;
		this.steps = 0;
		this.stopMetricsLoop();
		if (this.snapshotTimer) {
			clearTimeout(this.snapshotTimer);
			this.snapshotTimer = null;
		}
		this.snapshotDueAt = 0;
		this.cancelPendingExtensionUi("session-changed");
		// Do not let a snapshot served mid-switch pair old entries with the new epoch.
		this.state = {};
		this.stats = {};
		this.entries = [];
		return this.sessionEpoch;
	}

	private endSessionChange(): void {
		this.sessionOpsInFlight = Math.max(0, this.sessionOpsInFlight - 1);
	}

	/** Serialize session mutations so pi sees switch/new commands in request order. */
	private enqueueSessionOp<T>(operation: () => Promise<T>): Promise<T> {
		const run = this.sessionQueue.then(operation, operation);
		this.sessionQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	/** Resolve a requested workspace to a configured, existing workspace directory. */
	private resolveTargetWorkspace(workspace?: string): string {
		if (!workspace && this.workspaceCwd) return this.workspaceCwd;
		if (!workspace) throw new HttpError(400, "请先选择工作区");
		const found = listWorkspaces().find((ws) => workspaceKey(ws.cwd) === workspaceKey(workspace));
		if (!found) throw new HttpError(400, "未知的工作区，请先添加该工作区");
		if (!found.exists || !existsSync(found.cwd)) throw new HttpError(400, `工作区目录不存在：${found.cwd}`);
		return found.cwd;
	}

	/** Live mode: pi binds its cwd at launch, so entering another workspace restarts pi there. */
	private async restartInWorkspace(target: string, prevState: Json): Promise<void> {
		const launch = this.launch;
		if (!launch) throw new HttpError(500, "pi 未连接，无法切换工作区");
		const previousCwd = this.workspaceCwd;
		const previous = this.agent;
		this.agent = null;
		await previous?.dispose();
		const ok = await this.startBridge(launch, [], target);
		if (!ok) {
			const restored = await this.startBridge(launch, [], previousCwd);
			if (restored) await this.restoreSelection(prevState);
			else this.reconnect();
			throw new HttpError(500, `无法在工作区「${workspaceDisplayName(target)}」启动 pi`);
		}
		this.workspaceCwd = target;
		await this.restoreSelection(prevState);
	}

	/** Keep the user's model and thinking level when pi restarts for another workspace. */
	private async restoreSelection(prevState: Json): Promise<void> {
		const model = prevState?.model as Json | undefined;
		const level = typeof prevState?.thinkingLevel === "string" ? prevState.thinkingLevel : "";
		const current = await this.tryCommand<Json>("get_state", {}, 10_000);
		const activeModel = current?.model as Json | undefined;
		if (model && typeof model.provider === "string" && typeof model.id === "string") {
			if (!activeModel || activeModel.provider !== model.provider || activeModel.id !== model.id) {
				await this.tryCommand("set_model", { provider: model.provider, modelId: model.id }, 15_000);
			}
		}
		if (level && current?.thinkingLevel !== level) {
			await this.tryCommand("set_thinking_level", { level }, 10_000);
		}
	}

	async newSession(name?: string, workspace?: string): Promise<Json> {
		return this.enqueueSessionOp(() => this.openBlank(this.resolveTargetWorkspace(workspace), name));
	}

	private rememberWorkspace(): void {
		if (this.workerId) return;
		if (!this.workspaceCwd) return;
		const current = typeof this.state.sessionId === "string" ? this.state.sessionId : "";
		const hasHistory = this.entries.some(entry => (entry as Json)?.type === "message");
		const nextSession = hasHistory || this.sessions.some(item => item.id === current)
			? current : this.workspaceCwd === lastWorkspace ? lastSession : "";
		if (lastWorkspace === this.workspaceCwd && lastSession === nextSession) return;
		lastWorkspace = this.workspaceCwd;
		lastSession = nextSession;
		try { writeAddedWorkspaces(); }
		catch (error) { note("无法保存上次使用的工作区：" + (error as Error).message, "warn"); }
	}

	private async openBlank(target: string, name?: string): Promise<Json> {
		if (this.running) throw new HttpError(409, "请先停止正在运行的任务");
		const prevState = this.state;
		const epoch = this.beginSessionChange();
		let failure: unknown = null;
		try {
			if (!this.agent) {
				await this.connectWorkspace(target);
				this.demo?.setCwd(target);
			}
			const changingWorkspace = workspaceKey(target) !== workspaceKey(this.workspaceCwd);
			if (this.agent instanceof DemoAgent) {
				await this.agent.command("new_session", { name });
				if (changingWorkspace) {
					this.agent.setCwd(target);
					this.workspaceCwd = target;
				}
			} else if (changingWorkspace) {
				await this.restartInWorkspace(target, prevState);
				if (name) await this.agent?.command("set_session_name", { name }, 15_000);
			} else {
				const result = await this.agent?.command<Json>("new_session", name ? { name } : {}, 30_000);
				if (!result || result.cancelled) throw new HttpError(409, "新建会话已取消");
			}
		} catch (error) {
			failure = error;
		}
		try {
			if (epoch === this.sessionEpoch) await this.refreshSnapshot(epoch);
		} finally {
			this.endSessionChange();
		}
		if (failure !== null) throw failure;
		this.rememberWorkspace();
		return this.snapshot();
	}

	/** Add a workspace folder on disk; it appears as a top-level workspace that can host sessions. */
	async addWorkspace(input: unknown): Promise<Json> {
		const raw = typeof input === "string" ? input.trim() : "";
		if (!raw) throw new HttpError(400, "请输入文件夹路径");
		const expanded = expandHomePath(raw);
		if (!isAbsolute(expanded)) throw new HttpError(400, "请输入绝对路径（支持 ~ 开头）");
		let real: string;
		try {
			real = realpathSync(expanded);
		} catch {
			throw new HttpError(400, "目录不存在或无法访问");
		}
		let info: ReturnType<typeof statSync>;
		try {
			info = statSync(real);
		} catch {
			throw new HttpError(400, "目录不存在或无法访问");
		}
		if (!info.isDirectory()) throw new HttpError(400, "该路径不是文件夹");
		if (listWorkspaces().some((ws) => workspaceKey(ws.cwd) === workspaceKey(real))) {
			throw new HttpError(409, "该工作区已在列表中");
		}
		addedWorkspaces.push(resolve(real));
		if (addedWorkspaces.length === 1) preferred = resolve(real);
		try {
			writeAddedWorkspaces();
		} catch (error) {
			addedWorkspaces = addedWorkspaces.filter((item) => workspaceKey(item) !== workspaceKey(real));
			throw new HttpError(500, `保存工作区失败：${(error as Error).message}`);
		}
		note(`workspace added: ${real}`);
		await this.refreshSessions();
		this.sendSse("snapshot", this.snapshot());
		return this.snapshot();
	}

	/** Remove an added workspace from the list; its folder and session files stay on disk. */
	removeWorkspace(input: unknown): Promise<Json> {
		return this.enqueueSessionOp(() => this.removeConfiguredWorkspace(input));
	}

	private async removeConfiguredWorkspace(input: unknown): Promise<Json> {
		const raw = typeof input === "string" ? input.trim() : "";
		if (!raw) throw new HttpError(400, "缺少工作区路径");
		const found = listWorkspaces().find((ws) => workspaceKey(ws.cwd) === workspaceKey(expandHomePath(raw)));
		if (!found) throw new HttpError(404, "工作区不存在");
		const remaining = listWorkspaces().filter(ws => ws.cwd !== found.cwd);
		const next = remaining.find(ws => ws.exists && ws.isDefault) ?? remaining.find(ws => ws.exists);
		if (found.cwd === this.workspaceCwd) {
			if (this.running) throw new HttpError(409, "请先停止正在运行的任务");
			if (next) await this.openBlank(next.cwd);
			else {
				this.beginSessionChange();
				const previous = this.agent;
				if (previous instanceof DemoAgent) await previous.command("new_session");
				this.agent = null;
				this.workspaceCwd = "";
				this.models = [];
				this.commands = [];
				try { await previous?.dispose(); } finally { this.endSessionChange(); }
			}
		}
		const old = { addedWorkspaces, preferred, lastWorkspace };
		addedWorkspaces = remaining.map(ws => ws.cwd);
		if (found.isDefault) preferred = next?.cwd ?? remaining[0]?.cwd ?? "";
		if (lastWorkspace === found.cwd) lastWorkspace = this.workspaceCwd;
		try { writeAddedWorkspaces(); }
		catch (error) {
			({ addedWorkspaces, preferred, lastWorkspace } = old);
			throw error;
		}
		note(`workspace removed: ${found.cwd}`);
		await this.refreshSessions();
		this.sendSse("snapshot", this.snapshot());
		return this.snapshot();
	}

	/** Rename a workspace in the sidebar only; the folder on disk is untouched. */
	async renameWorkspace(input: unknown, nameInput: unknown): Promise<Json> {
		const raw = typeof input === "string" ? input.trim() : "";
		const name = typeof nameInput === "string" ? nameInput.trim() : "";
		if (!raw) throw new HttpError(400, "缺少工作区路径");
		if (!name) throw new HttpError(400, "名称不能为空");
		if (name.length > 60) throw new HttpError(400, "名称不能超过 60 个字符");
		const found = listWorkspaces().find((ws) => workspaceKey(ws.cwd) === workspaceKey(expandHomePath(raw)));
		if (!found) throw new HttpError(404, "工作区不存在");
		const key = workspaceKey(found.cwd);
		const previous = workspaceNames.get(key);
		const fallback = basename(found.cwd) || found.cwd;
		if (name === fallback) workspaceNames.delete(key);
		else workspaceNames.set(key, name);
		try {
			writeAddedWorkspaces();
		} catch (error) {
			if (previous === undefined) workspaceNames.delete(key);
			else workspaceNames.set(key, previous);
			throw new HttpError(500, `保存工作区失败：${(error as Error).message}`);
		}
		note(`workspace renamed: ${found.cwd} -> ${name}`);
		this.sendSse("snapshot", this.snapshot());
		return this.snapshot();
	}

	/** Branch the active session at its current leaf into a new session. */
	async forkSession(): Promise<Json> {
		if (this.agent instanceof DemoAgent) throw new HttpError(400, "演示模式不支持分叉会话");
		return this.enqueueSessionOp(async () => {
			const epoch = this.beginSessionChange();
			let failure: unknown = null;
			try {
				await this.agent?.command("clone", {}, 30_000);
			} catch (error) {
				failure = error;
			}
			try {
				if (epoch === this.sessionEpoch) await this.refreshSnapshot(epoch);
			} finally {
				this.endSessionChange();
			}
			if (failure !== null) throw failure;
			return this.snapshot();
		});
	}

	async switchSession(sessionPath: string): Promise<{ result: Json; snapshot: Json }> {
		return this.enqueueSessionOp(async () => {
			const matches = (session: SessionSummary) => workspaceKey(session.path) === workspaceKey(sessionPath);
			const target = this.sessions.find(matches) ?? (!FORCE_DEMO && (await this.collectSessions(true)).find(matches));
			if (this.running) throw new HttpError(409, "请先停止正在运行的任务");
			if (!target) throw new HttpError(404, "请先添加对应工作区");
			if (!this.agent || target.cwd !== this.workspaceCwd) await this.openBlank(this.resolveTargetWorkspace(target.cwd));
			const epoch = this.beginSessionChange();
			let result: Json = {};
			let failure: unknown = null;
			try {
				result = (await this.agent?.command<Json>("switch_session", { sessionPath }, 60_000)) ?? {};
				if (!result.cancelled && target?.cwd) {
					if (this.agent instanceof DemoAgent) this.agent.setCwd(target.cwd);
					this.workspaceCwd = target.cwd;
				}
			} catch (error) {
				failure = error;
			}
			try {
				if (epoch === this.sessionEpoch) await this.refreshSnapshot(epoch);
			} finally {
				this.endSessionChange();
			}
			if (failure !== null) throw failure;
			return { result, snapshot: this.snapshot() };
		});
	}

	async changeHistory(input: unknown, restore: boolean): Promise<Json> {
		return this.enqueueSessionOp(async () => {
			if (FORCE_DEMO && !this.demo) throw new HttpError(400, "请先选择工作区");
			if (!Array.isArray(input) || !input.length || input.some(p => typeof p !== "string")) throw new HttpError(400, "请选择会话");
			const paths = [...new Set<string>(input)];
			const history = await this.collectSessions(true, restore);
			const known = new Map(history.map(item => [item.path, item]));
			if (paths.some(p => !known.has(p))) throw new HttpError(404, "会话列表已变化，请刷新");
			const active = !restore && paths.some(p => known.get(p)?.id === this.state.sessionId ||
				(typeof this.state.sessionFile === "string" && workspaceKey(p) === workspaceKey(this.state.sessionFile)));
			if (active) {
				await this.openBlank(this.workspaceCwd);
				if (!this.state.sessionId || paths.some(p => known.get(p)?.id === this.state.sessionId ||
					(typeof this.state.sessionFile === "string" && workspaceKey(p) === workspaceKey(this.state.sessionFile)))) {
					throw new HttpError(409, "当前会话尚未关闭");
				}
			}
			let moved: string[];
			try { moved = FORCE_DEMO ? this.demo!.moveHistory(paths, restore) : await moveSessions(paths, restore); }
			catch (error) { throw new HttpError(409, (error as Error).message); }
			await this.refreshSessions();
			this.sendSse("snapshot", this.snapshot());
			return { ...this.snapshot(), moved, active };
		});
	}

	async abort(): Promise<void> {
		this.cancelPendingExtensionUi("aborted");
		await this.agent?.command("abort", {}, 180_000);
	}

	async prompt(text: string, images: unknown[] | undefined, behavior: "steer" | "followUp" | undefined, policy: string): Promise<Json> {
		if (!this.workspaceCwd || !this.agent) throw new HttpError(409, "请先选择工作区");
		if (this.sessionOpsInFlight > 0) throw new HttpError(409, "会话正在切换，请稍后重试");
		if (!text.trim() && !(images && images.length)) throw new HttpError(400, "消息为空");
		if (this.policy !== "full" && policy !== this.policy) throw new HttpError(409, "工作区策略已变化，请刷新");
		const message = this.wrapPolicy(text, policy === "readonly" || policy === "plan" ? policy : this.policy);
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
		this.closed = true;
		for (const session of terminalSessions.values()) if (session.owner === this) closeTerminalSession(session);
		closePtys(this);
		for (const client of this.clients) client.end();
		this.cancelPendingExtensionUi("shutdown");
		this.stopMetricsLoop();
		if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
		await this.agent?.dispose();
	}
}

const mainHub = new WorkspaceHub();
const workers = new Map<string, WorkspaceHub>();
function requireHeadroom() {
	if (!underPressure(resources)) return;
	fileSearch.close();
	throw new HttpError(503, "可用内存不足，已暂停创建新进程。请关闭空闲任务后重试。");
}

async function sweepIdle() {
	if (shuttingDown) return;
	pruneTerminalSessions();
	if (underPressure(resources)) fileSearch.close();
	else fileSearch.expire();
	let removed = false;
	for (const [id, worker] of workers) {
		if (!worker.canRetire(Date.now())) continue;
		workers.delete(id);
		await worker.dispose();
		removed = true;
		note("reclaimed idle parallel session");
	}
	if (removed) {
		await mainHub.refreshSessions();
		mainHub.sendSse("snapshot", mainHub.snapshot());
	}
}

async function manageWorkers(req: IncomingMessage, res: ServerResponse) {
	if (req.method === "POST") {
		const body = await readBody(req);
		if (body.action === "start") {
			if (!mainHub.workspaceCwd || body.cwd !== mainHub.workspaceCwd) throw new HttpError(409, "工作区已变化，请刷新");
			if (!resources.workers) throw new HttpError(409, "当前配置已关闭并行会话");
			requireHeadroom();
			if (workers.size >= resources.workers) throw new HttpError(409, "并行会话已达上限，请先关闭空闲会话");
			const worker = new WorkspaceHub();
			worker.workerId = randomBytes(12).toString("hex");
			workers.set(worker.workerId, worker);
			try {
				await worker.newSession(undefined, mainHub.workspaceCwd);
			} catch (error) {
				workers.delete(worker.workerId);
				await worker.dispose();
				throw error;
			}
		} else {
			const worker = workers.get(String(body.id));
			if (!worker) throw new HttpError(404, "并行会话已关闭");
			if (body.action === "abort") await worker.abort();
			else if (body.action === "close") {
				if (worker.running || worker.requests || !worker.workspaceCwd) throw new HttpError(409, "请先停止任务或等待启动完成");
				workers.delete(worker.workerId);
				await worker.dispose();
				await mainHub.refreshSessions();
				mainHub.sendSse("snapshot", mainHub.snapshot());
			} else throw new HttpError(400, "无效操作");
		}
	}
	json(res, 200, { ok: true, limit: resources.workers, lowMemory: underPressure(resources), workers: [...workers.values()].map(w => ({
		id: w.workerId, cwd: w.workspaceCwd, name: w.state.sessionName, running: w.running,
		pending: w.pendingCount, recovery: w.recovery,
	})) });
}

/** Files, search and new terminals follow the active session's workspace. */
function activeWorkspaceRoot(): string {
	const hub = requestHub.getStore()!;
	if (!hub.workspaceCwd) throw new HttpError(409, "请先选择工作区");
	return hub.workspaceCwd;
}

// ---------------------------------------------------------------- http helpers

function json(res: ServerResponse, status: number, body: unknown): void {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		...securityHeaders(),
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
	// A reverse proxy forwards the public hostname while the socket is bound to loopback.
	if (HOST_ALLOWLIST.size) {
		if (!HOST_ALLOWLIST.has(hostname) && !ALLOWED_HOSTNAMES.has(hostname) && !isLoopbackHost(hostname)) return false;
	} else if (!BIND_ALL && !ALLOWED_HOSTNAMES.has(hostname)) return false;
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

function isLoopbackHost(host: string): boolean {
	const value = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
	if (value === "localhost" || value === "::1" || value === "0:0:0:0:0:0:0:1") return true;
	return /^127(?:\.\d{1,3}){3}$/.test(value);
}

function tokenMatches(candidate: string): boolean {
	if (!AUTH_ENABLED) return true;
	if (!candidate) return false;
	const given = Buffer.from(candidate);
	const expected = Buffer.from(AUTH_TOKEN);
	return given.length === expected.length && timingSafeEqual(given, expected);
}

function requestToken(req: IncomingMessage): string {
	const authorization = req.headers.authorization;
	if (typeof authorization === "string" && authorization.toLowerCase().startsWith("bearer ")) {
		return authorization.slice(7).trim();
	}
	const cookies = req.headers.cookie;
	if (typeof cookies === "string") {
		for (const part of cookies.split(";")) {
			const separator = part.indexOf("=");
			if (separator < 0) continue;
			if (part.slice(0, separator).trim() !== AUTH_COOKIE) continue;
			const value = part.slice(separator + 1).trim();
			try {
				return decodeURIComponent(value);
			} catch {
				return value;
			}
		}
	}
	return "";
}

/** Behind TLS termination the browser must see a Secure cookie even though Node itself speaks HTTP. */
function cookieShouldBeSecure(req: IncomingMessage): boolean {
	if (["1", "true", "always"].includes(COOKIE_SECURE_MODE)) return true;
	if (["0", "false", "never"].includes(COOKIE_SECURE_MODE)) return false;
	const forwarded = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase();
	return forwarded === "https" || Boolean((req.socket as { encrypted?: boolean }).encrypted);
}

function authRedirect(req: IncomingMessage, res: ServerResponse, url: URL): void {
	url.searchParams.delete("token");
	const secure = cookieShouldBeSecure(req) ? "; Secure" : "";
	res.writeHead(302, {
		...securityHeaders(),
		location: `${url.pathname}${url.search}`,
		"set-cookie": `${AUTH_COOKIE}=${encodeURIComponent(AUTH_TOKEN)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${60 * 60 * 24 * 30}${secure}`,
		"cache-control": "no-store",
	});
	res.end();
}

const AUTH_PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>pi · 需要访问令牌</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f6f7;color:#1b1b1f;font:14px/1.6 system-ui,sans-serif}
form{width:min(360px,90vw);background:#fff;border:1px solid #e4e4e7;border-radius:14px;padding:24px;box-shadow:0 12px 32px rgba(0,0,0,.08)}
h1{font-size:16px;margin:0 0 8px}p{color:#666;margin:0 0 16px;font-size:12.5px}
input{width:100%;box-sizing:border-box;height:36px;border:1px solid #d4d4d8;border-radius:8px;padding:0 10px;font:inherit;margin-bottom:12px}
button{height:36px;width:100%;border:0;border-radius:8px;background:#1b1b1f;color:#fff;font:inherit;cursor:pointer}</style>
</head><body><form method="get" action="/"><h1>需要访问令牌</h1>
<p>从启动终端的地址打开（地址带有 token 参数），或在下方粘贴 PI_WEB_TOKEN。</p>
<input name="token" type="password" autocomplete="off" autofocus placeholder="访问令牌"/>
<button type="submit">进入工作台</button></form></body></html>`;

function unauthorized(res: ServerResponse, url: URL): void {
	if (url.pathname.startsWith("/api/")) {
		error(res, 401, "需要访问令牌：请使用启动终端里的链接打开，或在请求中发送 Authorization: Bearer <token>");
		return;
	}
	res.writeHead(401, {
		...securityHeaders(),
		"content-type": "text/html; charset=utf-8",
		"cache-control": "no-store",
	});
	res.end(AUTH_PAGE);
}

/** True when `target` is `root` itself or something below it; unlike a string prefix test this
 * does not accept a sibling whose name merely starts with root's name (`sessions-evil`). */
function insideDir(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function insideWorkspace(target: string): boolean {
	return insideDir(activeWorkspaceRoot(), target);
}

function resolveWorkspacePath(input: unknown): string {
	const value = typeof input === "string" && input.trim() ? input : ".";
	const target = resolve(activeWorkspaceRoot(), value);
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
	const root = activeWorkspaceRoot();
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
					path: relative(root, full).split(sep).join("/"),
					dir: entry.isDirectory(),
					size,
					mtime,
				};
			}),
	);
	items.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
	return {
		path: relative(root, target).split(sep).join("/") || ".",
		parent: insideWorkspace(dirname(target)) && target !== root ? relative(root, dirname(target)).split(sep).join("/") : null,
		entries: items,
	};
}

let activeScans = 0;
const fileSearch = new FileSearch(resources.entries, resources.ttl, IGNORED_DIRS, resources);

async function readTextFile(target: string): Promise<Json> {
	const info = await stat(target);
	if (!info.isFile()) throw new HttpError(400, "不是文件");
	if (info.size > 600 * 1024) throw new HttpError(413, "文件过大，暂不支持预览");
	const buffer = await readFile(target);
	if (buffer.includes(0)) throw new HttpError(415, "二进制文件，暂不支持预览");
	return {
		path: relative(activeWorkspaceRoot(), target).split(sep).join("/"),
		size: info.size,
		mtime: info.mtimeMs,
		text: buffer.toString("utf8"),
	};
}

// ---------------------------------------------------------------- folder browser (add workspace)

const FOLDER_BROWSE_MAX = 2000;

/** Map filesystem errno values from stat/readdir to actionable HTTP errors. */
function browseError(error: unknown): never {
	const code = (error as NodeJS.ErrnoException).code;
	if (code === "ENOENT" || code === "ENOTDIR") throw new HttpError(404, "文件夹不存在");
	if (code === "EACCES" || code === "EPERM") throw new HttpError(403, "没有权限访问该文件夹");
	throw error instanceof Error ? error : new Error(String(error));
}

function systemRoots(): Array<{ path: string; label: string }> {
	if (process.platform !== "win32") return [{ path: "/", label: "/" }];
	const roots: Array<{ path: string; label: string }> = [];
	for (let code = 65; code <= 90; code++) {
		const label = `${String.fromCharCode(code)}:`;
		try {
			if (existsSync(`${label}\\`)) roots.push({ path: `${label}\\`, label });
		} catch {
			// unusable drive letter
		}
	}
	return roots;
}

/** Directory-only listing for the add-workspace picker; never reads file contents. */
async function browseFolders(input: unknown): Promise<Json> {
	const home = homedir();
	let requested = typeof input === "string" ? input.trim() : "";
	if (!requested) requested = home;
	else requested = expandHomePath(requested);
	if (!isAbsolute(requested)) requested = resolve(home, requested);
	let real: string;
	try {
		real = await realpath(requested);
	} catch (error) {
		browseError(error);
	}
	let info: Awaited<ReturnType<typeof stat>>;
	try {
		info = await stat(real);
	} catch (error) {
		browseError(error);
	}
	if (!info.isDirectory()) throw new HttpError(400, "该路径不是文件夹");
	let list: Dirent[];
	try {
		list = await readdir(real, { withFileTypes: true });
	} catch (error) {
		browseError(error);
	}
	const entries: Array<{ name: string; path: string }> = [];
	let truncated = false;
	for (const entry of list) {
		if (entry.name.startsWith(".")) continue;
		const full = join(real, entry.name);
		let isDir = entry.isDirectory();
		if (!isDir && entry.isSymbolicLink()) {
			try {
				isDir = (await stat(full)).isDirectory();
			} catch {
				isDir = false;
			}
		}
		if (!isDir) continue;
		if (entries.length >= FOLDER_BROWSE_MAX) {
			truncated = true;
			break;
		}
		entries.push({ name: entry.name, path: full });
	}
	entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
	const parentDir = dirname(real);
	return {
		path: real,
		parent: parentDir !== real ? parentDir : null,
		home,
		roots: systemRoots(),
		entries,
		truncated,
	};
}

/** Minimal standalone transcript export for demo mode (live exports are produced by pi itself). */
function demoExportHtml(entries: unknown[]): string {
	const escape = (value: string): string =>
		value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
	const messages = entries
		.filter((entry): entry is Json => Boolean(entry) && typeof entry === "object" && (entry as Json).type === "message")
		.map((entry) => {
			const message = (entry.message ?? {}) as Json;
			const role = String(message.role ?? "unknown");
			const content = message.content;
			const text = Array.isArray(content)
				? content
						.map((block) => {
							const item = block as Json | null;
							if (item?.type === "text") return String(item.text ?? "");
							if (item?.type === "thinking") return `[思考] ${String(item.thinking ?? "")}`;
							if (item?.type === "toolCall") return `[工具 ${String(item.name ?? "")}] ${JSON.stringify(item.arguments ?? {})}`;
							if (item?.type === "image") return "[图片]";
							return "";
						})
						.filter(Boolean)
						.join("\n")
				: String(content ?? "");
			return `<article class="msg ${escape(role)}"><div class="role">${escape(role)}</div><pre>${escape(text)}</pre></article>`;
		})
		.join("\n");
	return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>pi 会话导出（演示）</title>
<style>body{margin:0;background:#f6f6f8;color:#1b1b1f;font:14px/1.7 system-ui,sans-serif}main{max-width:820px;margin:0 auto;padding:32px 20px}
h1{font-size:20px}.msg{background:#fff;border:1px solid #e6e6ec;border-radius:10px;padding:12px 16px;margin:12px 0}
.role{font-size:12px;color:#8b8b96;margin-bottom:6px}pre{white-space:pre-wrap;word-break:break-word;margin:0;font:inherit}</style></head>
<body><main><h1>pi 会话导出 · 演示模式</h1>${messages || "<p>暂无消息</p>"}</main></body></html>`;
}

// ---------------------------------------------------------------- routes

async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
	const path = url.pathname;
	const hub = requestHub.getStore()!;
	if (hub.workerId && /^\/api\/(?:workers|workspaces|preferences|session\/(?:switch|new|fork|delete|restore)|demo)/.test(path)) {
		throw new HttpError(409, "并行窗口仅用于当前会话，请在主窗口管理工作区和历史");
	}
	if (path === "/api/resources" && req.method === "GET") {
		json(res, 200, { ok: true, ...await resourceStats(resources, hub.workspaceCwd),
			workerCount: workers.size, terminalCount: terminalSessions.size + countPtys() });
		return;
	}
	if (path === "/api/workers" && (req.method === "GET" || req.method === "POST")) {
		await manageWorkers(req, res);
		return;
	}
	if (workers.size && ["/api/workspaces/remove", "/api/session/delete", "/api/session/restore"].includes(path)) {
		throw new HttpError(409, "请先关闭并行会话，再修改历史或移除工作区");
	}

	if (path === "/api/reconnect" && req.method === "POST") {
		await readBody(req);
		hub.retry();
		json(res, 200, { ok: true });
		return;
	}
	if (hub.recovery && req.method === "POST") throw new HttpError(409, hub.recovery);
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
			...securityHeaders(),
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-cache, no-transform",
			connection: "keep-alive",
			"x-accel-buffering": "no",
		});
		res.write("retry: 2000\n\n");
		res.write(`event: snapshot\ndata: ${JSON.stringify(hub.snapshot())}\n\n`);
		hub.clients.add(res);
		const heartbeat = setInterval(() => {
			try {
				res.write(": ping\n\n");
			} catch {
				clearInterval(heartbeat);
			}
		}, SSE_HEARTBEAT_MS);
		heartbeat.unref?.();
		res.on("close", () => {
			clearInterval(heartbeat);
			hub.clients.delete(res);
			hub.lastActivity = Date.now();
		});
		return;
	}

	if (!hub.workspaceCwd && /^\/api\/(?:terminal|model|thinking|session\/(?:rename|fork)|compact|export|demo)(?:\/|$)/.test(path)) {
		throw new HttpError(409, "请先选择工作区");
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
		hub.sendSse("snapshot", hub.snapshot());
		json(res, 200, { ok: true, ...hub.snapshot() });
		return;
	}

	if (path === "/api/abort" && req.method === "POST") {
		await hub.abort();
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
		hub.sendSse("snapshot", hub.snapshot());
		json(res, 200, { ok: true, model: result, state });
		return;
	}

	if (path === "/api/thinking" && req.method === "POST") {
		const body = await readBody(req);
		await hub.agent?.command("set_thinking_level", { level: body.level }, 15_000);
		const state = await hub.tryCommand("get_state");
		if (state) hub.state = state;
		hub.sendSse("snapshot", hub.snapshot());
		json(res, 200, { ok: true, state });
		return;
	}

	if (path === "/api/session/new" && req.method === "POST") {
		const body = await readBody(req);
		const workspace = typeof body.workspace === "string" && body.workspace ? body.workspace : undefined;
		const snapshot = await hub.newSession(typeof body.name === "string" && body.name ? body.name : undefined, workspace);
		json(res, 200, { ok: true, ...snapshot });
		return;
	}

	if (path === "/api/workspaces" && req.method === "POST") {
		const body = await readBody(req);
		const snapshot = await hub.addWorkspace(body.path);
		json(res, 200, { ok: true, ...snapshot });
		return;
	}

	if (path === "/api/workspaces/remove" && req.method === "POST") {
		const body = await readBody(req);
		const snapshot = await hub.removeWorkspace(body.path);
		json(res, 200, { ok: true, ...snapshot });
		return;
	}

	if (path === "/api/workspaces/rename" && req.method === "POST") {
		const body = await readBody(req);
		const snapshot = await hub.renameWorkspace(body.path, body.name);
		json(res, 200, { ok: true, ...snapshot });
		return;
	}

	if (path === "/api/workspaces/reveal" && req.method === "POST") {
		const body = await readBody(req);
		const raw = typeof body.path === "string" ? body.path.trim() : "";
		if (!raw) {
			error(res, 400, "缺少路径");
			return;
		}
		const targetReal = await realpath(resolve(expandHomePath(raw))).catch(() => null);
		if (!targetReal) {
			error(res, 404, "路径不存在");
			return;
		}
		const isWorkspace = listWorkspaces().some((ws) => workspaceKey(ws.cwd) === workspaceKey(targetReal));
		const sessionsReal = await realpath(sessionsRoot()).catch(() => resolve(sessionsRoot()));
		if (!isWorkspace && !insideDir(sessionsReal, targetReal)) {
			error(res, 403, "只能打开工作区或会话目录内的路径");
			return;
		}
		revealInFileManager(targetReal);
		json(res, 200, { ok: true, path: targetReal });
		return;
	}

	if (path === "/api/session/fork" && req.method === "POST") {
		const snapshot = await hub.forkSession();
		json(res, 200, { ok: true, ...snapshot });
		return;
	}

	if (path === "/api/history" && req.method === "GET") {
		const sessions = await hub.collectSessions(true, url.searchParams.get("trash") === "1");
		json(res, 200, { ok: true, sessions });
		return;
	}

	if ((path === "/api/session/delete" || path === "/api/session/restore") && req.method === "POST") {
		const body = await readBody(req);
		const result = await hub.changeHistory(body.paths ?? [body.path], path.endsWith("/restore"));
		json(res, 200, { ok: true, ...result });
		return;
	}

	if (path === "/api/preferences" && req.method === "POST") {
		const body = await readBody(req);
		const old = { startup, preferred };
		if (body.startup === "blank" || body.startup === "resume" || body.startup === "choose") startup = body.startup;
		else if (typeof body.preferred === "string" && listWorkspaces().some(ws => ws.cwd === body.preferred && ws.exists)) preferred = body.preferred;
		else throw new HttpError(400, "无效的启动选项");
		try { writeAddedWorkspaces(); } catch (error) { ({ startup, preferred } = old); throw error; }
		hub.sendSse("snapshot", hub.snapshot());
		json(res, 200, { ok: true, ...hub.snapshot() });
		return;
	}

	if (path === "/api/session/switch" && req.method === "POST") {
		const body = await readBody(req);
		const target = typeof body.path === "string" ? body.path : "";
		if (!FORCE_DEMO && [...workers.values()].some(w => w.sessions.some(s => s.id === w.state.sessionId && workspaceKey(s.path) === workspaceKey(target)) ||
			(typeof w.state.sessionFile === "string" && workspaceKey(w.state.sessionFile) === workspaceKey(target)))) throw new HttpError(409, "请在并行窗口打开此会话");
		if (hub.mode === "demo") {
			if (!hub.sessions.some(item => item.path === target)) {
				error(res, 400, "演示模式只能切换到演示会话");
				return;
			}
			const { result, snapshot } = await hub.switchSession(target);
			json(res, 200, { ok: true, cancelled: Boolean(result.cancelled), ...snapshot });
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
		const { result, snapshot } = await hub.switchSession(targetReal);
		json(res, 200, { ok: true, cancelled: Boolean(result.cancelled), ...snapshot });
		return;
	}

	if (path === "/api/extension/respond" && req.method === "POST") {
		const body = await readBody(req);
		const id = typeof body.id === "string" ? body.id : "";
		if (!id) {
			error(res, 400, "缺少扩展请求 id");
			return;
		}
		const outcome = hub.respondExtensionUi(id, body);
		if (outcome === "missing") {
			error(res, 404, "扩展请求不存在或已结束");
			return;
		}
		if (outcome === "invalid") {
			error(res, 400, "扩展请求响应格式无效");
			return;
		}
		json(res, 200, { ok: true });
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
		if (!hub.workspaceCwd) { json(res, 200, { ok: true, sessions: hub.sessions }); return; }
		const all = url.searchParams.get("all") === "1";
		if (hub.agent instanceof DemoAgent) {
			const sessions = await hub.collectSessions();
			json(res, 200, { ok: true, sessions: all ? sessions : sessions.filter((s) => workspaceKey(s.cwd) === workspaceKey(hub.workspaceCwd)) });
			return;
		}
		if (!all) {
			json(res, 200, { ok: true, sessions: await listSessions(hub.workspaceCwd, { all: false, limit: 80 }) });
			return;
		}
		await hub.refreshSessions();
		json(res, 200, { ok: true, sessions: hub.sessions });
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
		let written = target;
		if (hub.mode === "demo") {
			// DemoAgent has no session file to export; produce a real HTML file so the download works too.
			await writeFile(target, demoExportHtml(hub.entries), "utf8");
		} else {
			const result = await hub.agent?.command<Json>("export_html", { outputPath: target }, 60_000);
			if (typeof result?.path === "string" && result.path) written = result.path;
		}
		json(res, 200, { ok: true, path: written, file: basename(written) });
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
			...securityHeaders(),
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
		const value = String(body.policy ?? "");
		const root = activeWorkspaceRoot();
		if (body.cwd && body.cwd !== root) throw new HttpError(409, "工作区已变化，请刷新");
		if (value !== "full" && value !== "plan" && value !== "readonly") throw new HttpError(400, "无效策略");
		const key = workspaceKey(root);
		const old = hub.policy;
		policies.set(key, value);
		try { writeAddedWorkspaces(); } catch (error) { policies.set(key, old); throw error; }
		for (const owner of [mainHub, ...workers.values()]) {
			if (!owner.workspaceCwd || workspaceKey(owner.workspaceCwd) !== key) continue;
			if (value === "readonly") {
				closePtys(owner);
				for (const term of terminalSessions.values()) if (term.owner === owner || workspaceKey(term.root) === key) closeTerminalSession(term);
			}
			owner.sendSse("snapshot", owner.snapshot());
		}
		json(res, 200, { ok: true, policy: hub.policy });
		return;
	}

	if (path === "/api/files" && req.method === "GET") {
		const root = activeWorkspaceRoot();
		const target = resolveWorkspacePath(url.searchParams.get("path"));
		await assertRealInside(root, target);
		json(res, 200, { ok: true, ...(await listDirectory(target)) });
		return;
	}

	if (path === "/api/files/search" && req.method === "GET") {
		if (activeScans >= resources.scans) throw new HttpError(429, "文件搜索繁忙，请稍后重试");
		const controller = new AbortController();
		const cancel = () => controller.abort();
		res.once("close", cancel);
		activeScans++;
		try {
			const result = await fileSearch.search(activeWorkspaceRoot(), url.searchParams.get("q") ?? "", url.searchParams.get("cursor"), controller.signal);
			if (!res.destroyed) json(res, 200, { ok: true, ...result });
		} catch (error) {
			if (!controller.signal.aborted) throw error;
		} finally {
			res.off("close", cancel);
			activeScans--;
		}
		return;
	}

	if (path === "/api/files/content" && req.method === "GET") {
		const target = resolveWorkspacePath(url.searchParams.get("path"));
		await assertRealInside(activeWorkspaceRoot(), target);
		json(res, 200, { ok: true, ...(await readTextFile(target)) });
		return;
	}

	if (path === "/api/fs/browse" && req.method === "GET") {
		json(res, 200, { ok: true, ...(await browseFolders(url.searchParams.get("path"))) });
		return;
	}

	if (path === "/api/terminal/pty" && req.method === "POST") {
		const body = await readBody(req);
		if (hub.policy === "readonly") throw new HttpError(403, "只读模式禁止使用终端");
		if (body.id) {
			if (!writePty(hub, body)) throw new HttpError(404, "终端已关闭");
			json(res, 200, { ok: true });
			return;
		}
		if (body.cwd !== activeWorkspaceRoot()) throw new HttpError(409, "工作区已变化，请刷新");
		checkTerminalCapacity();
		for (const [key, value] of Object.entries(securityHeaders())) res.setHeader(key, value);
		try { streamPty(hub, res, defaultTerminalShell(), sizeOf(body), TERMINAL_IDLE_MS); }
		catch (error) {
			note(String(error), "warn");
			throw new HttpError(503, "交互终端无法启动，请检查 shell 和 node-pty 安装");
		}
		return;
	}

	if (path === "/api/terminal/session" && req.method === "POST") {
		const body = await readBody(req);
		const session = await createTerminalSession(body.cwd);
		json(res, 200, { ok: true, id: session.id, cwd: session.cwd, shell: session.shell });
		return;
	}

	if (path === "/api/terminal/interrupt" && req.method === "POST") {
		const body = await readBody(req);
		const session = typeof body.sessionId === "string" ? ownedTerminal(body.sessionId) : undefined;
		if (!session) {
			error(res, 404, "终端会话不存在");
			return;
		}
		interruptTerminal(session);
		json(res, 200, { ok: true });
		return;
	}

	if (path === "/api/terminal/close" && req.method === "POST") {
		const body = await readBody(req);
		const session = typeof body.sessionId === "string" ? ownedTerminal(body.sessionId) : undefined;
		if (session) closeTerminalSession(session);
		json(res, 200, { ok: true });
		return;
	}

	if (path === "/api/terminal/complete" && req.method === "GET") {
		const sessionId = url.searchParams.get("sessionId") ?? "";
		const session = sessionId ? ownedTerminal(sessionId) : undefined;
		const line = (url.searchParams.get("line") ?? "").slice(0, 4000);
		const cursorRaw = Number(url.searchParams.get("cursor") ?? line.length);
		const cursor = Number.isFinite(cursorRaw) ? Math.max(0, Math.min(line.length, Math.trunc(cursorRaw))) : line.length;
		json(res, 200, { ok: true, ...(await completeTerminalLine(session, line, cursor)) });
		return;
	}

	if (path === "/api/terminal" && req.method === "POST") {
		if (hub.policy === "readonly") {
			error(res, 403, "当前是只读模式，终端已锁定。切换为完全权限后可执行命令。");
			return;
		}
		const body = await readBody(req);
		const command = typeof body.command === "string" ? body.command.replace(/\r\n?/g, "\n").replace(/\0/g, "").replace(/\n+$/, "") : "";
		if (!command.trim()) {
			error(res, 400, "命令为空");
			return;
		}
		let session = typeof body.sessionId === "string" ? ownedTerminal(body.sessionId) : undefined;
		if (!session) session = await createTerminalSession(body.cwd);
		if (requestHub.getStore()?.policy === "readonly" || policies.get(workspaceKey(session.root)) === "readonly") {
			throw new HttpError(403, "工作区已设为只读");
		}
		if (session.run) {
			error(res, 409, "终端正忙：上一条命令尚未结束");
			return;
		}
		await streamTerminalCommand(res, session, command);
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
		if (!this.buffer.length) {
			try {
				// Valid UTF-8 streaming chunks (node/python/modern CLIs) pass through immediately.
				return this.strictUtf8.decode(chunk);
			} catch {
				// cmd/PowerShell builtins emit the OEM code page (GBK on zh-CN Windows); buffer for line decoding.
			}
		}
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

class TerminalDecoder {
	private readonly mixed = process.platform === "win32" ? new MixedDecoder() : null;
	private readonly utf8 = new StringDecoder("utf8");

	push(chunk: Buffer): string {
		return this.mixed ? this.mixed.push(chunk) : this.utf8.write(chunk);
	}

	flush(): string {
		return this.mixed ? this.mixed.flush() : this.utf8.end();
	}
}

// ---------------------------------------------------------------- terminal sessions

type ShellKind = "cmd" | "powershell" | "posix";

interface TerminalRun {
	res: ServerResponse;
	parser: TerminalParser;
	write: (value: Json) => void;
}

interface TerminalSession {
	root: string;
	owner: WorkspaceHub;
	id: string;
	cwd: string;
	shell: string;
	child: ChildProcess | null;
	run: TerminalRun | null;
	lastUsed: number;
}

const terminalSessions = new Map<string, TerminalSession>();

function terminalShellKind(shell: string): ShellKind {
	const name = basename(shell).toLowerCase().replace(/\.exe$/, "");
	if (name === "cmd") return "cmd";
	if (name === "powershell" || name === "pwsh") return "powershell";
	return "posix";
}

function defaultTerminalShell(): string {
	if (process.env.PI_WEB_SHELL) return process.env.PI_WEB_SHELL;
	return process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : "/bin/bash";
}

/** Splits shell output from the sentinel line carrying exit code and the shell's final cwd. */
class TerminalParser {
	private buffer = "";
	private state: "text" | "marker" | "cwd" | "done" = "text";
	private code: number | null = null;
	private readonly marker: string;
	private readonly inlineCwd: boolean;
	private readonly onText: (text: string) => void;
	private readonly onDone: (result: { code: number | null; cwd: string }) => void;

	constructor(
		marker: string,
		inlineCwd: boolean,
		onText: (text: string) => void,
		onDone: (result: { code: number | null; cwd: string }) => void,
	) {
		this.marker = marker;
		this.inlineCwd = inlineCwd;
		this.onText = onText;
		this.onDone = onDone;
	}

	push(text: string): void {
		if (this.state === "done" || !text) return;
		this.buffer += text;
		if (this.state === "text") {
			const index = this.buffer.indexOf(this.marker);
			if (index === -1) {
				const keep = this.marker.length - 1;
				if (this.buffer.length > keep) {
					const emit = this.buffer.slice(0, this.buffer.length - keep);
					this.buffer = this.buffer.slice(this.buffer.length - keep);
					if (emit) this.onText(emit);
				}
				return;
			}
			const before = this.buffer.slice(0, index);
			if (before) this.onText(before);
			this.buffer = this.buffer.slice(index);
			this.state = "marker";
		}
		if (this.state === "marker") {
			const end = this.buffer.indexOf("\n");
			if (end === -1) return;
			const line = this.buffer.slice(0, end).replace(/\r$/, "");
			const payload = line.slice(this.marker.length);
			this.buffer = this.buffer.slice(end + 1);
			if (this.inlineCwd) {
				const separator = payload.indexOf("|");
				const digits = (separator >= 0 ? payload.slice(0, separator) : payload).trim();
				const cwd = separator >= 0 ? payload.slice(separator + 1).trim() : "";
				this.code = /^-?\d+$/.test(digits) ? Number(digits) : null;
				this.state = "done";
				this.onDone({ code: this.code, cwd });
				return;
			}
			const digits = payload.trim();
			this.code = /^-?\d+$/.test(digits) ? Number(digits) : null;
			this.state = "cwd";
		}
		if (this.state === "cwd") {
			const end = this.buffer.indexOf("\n");
			if (end === -1) return;
			const cwd = this.buffer.slice(0, end).replace(/\r$/, "").trim();
			this.buffer = this.buffer.slice(end + 1);
			this.state = "done";
			this.onDone({ code: this.code, cwd });
		}
	}

	/** Emit pending text when the shell exits before reporting a sentinel. */
	flush(): void {
		if (this.state === "done") return;
		if (this.buffer) {
			const rest = this.buffer;
			this.buffer = "";
			this.onText(rest);
		}
		this.state = "done";
	}
}

/**
 * Interactive cmd.exe prints a prompt and startup banner even with piped stdin. The shell gets a
 * unique PROMPT token through the environment; this filter drops the banner and strips each prompt
 * together with the blank line cmd inserts before it.
 */
class CmdPromptFilter {
	private buffer = "";
	private seenFirst = false;
	private readonly token: string;

	constructor(token: string) {
		this.token = token;
	}

	push(text: string): string {
		this.buffer += text;
		if (!this.seenFirst) {
			const index = this.buffer.indexOf(this.token);
			if (index === -1) {
				const keep = this.token.length;
				if (this.buffer.length > keep) this.buffer = this.buffer.slice(this.buffer.length - keep);
				return "";
			}
			this.buffer = this.buffer.slice(index + this.token.length);
			this.seenFirst = true;
		}
		let output = "";
		while (true) {
			const index = this.buffer.indexOf(this.token);
			if (index === -1) break;
			let before = this.buffer.slice(0, index);
			if (before.endsWith("\r\n")) before = before.slice(0, -2);
			else if (before.endsWith("\n") || before.endsWith("\r")) before = before.slice(0, -1);
			output += before;
			this.buffer = this.buffer.slice(index + this.token.length);
		}
		const keep = this.token.length - 1;
		if (this.buffer.length > keep) {
			output += this.buffer.slice(0, this.buffer.length - keep);
			this.buffer = this.buffer.slice(this.buffer.length - keep);
		}
		return output;
	}

	flush(): string {
		const rest = this.buffer;
		this.buffer = "";
		return rest;
	}
}

function ownedTerminal(id: string) {
	const session = terminalSessions.get(id);
	if (session && session.owner !== requestHub.getStore()) throw new HttpError(404, "终端不存在");
	return session;
}

function pruneTerminalSessions(): void {
	const cutoff = Date.now() - TERMINAL_IDLE_MS;
	for (const session of [...terminalSessions.values()]) {
		if (!session.run && session.lastUsed < cutoff) closeTerminalSession(session);
	}
}

function checkTerminalCapacity() {
	requireHeadroom();
	pruneTerminalSessions();
	if (terminalSessions.size + countPtys() >= TERMINAL_MAX_SESSIONS) throw new HttpError(429, "终端数量已达上限");
}

async function createTerminalSession(cwdInput?: unknown): Promise<TerminalSession> {
	const root = activeWorkspaceRoot();
	let cwd = root;
	try {
		const target = resolveWorkspacePath(typeof cwdInput === "string" && cwdInput.trim() ? cwdInput : "");
		const real = await assertRealInside(root, target);
		const info = await stat(real);
		if (info.isDirectory()) cwd = real;
	} catch {
		cwd = root;
	}
	checkTerminalCapacity();
	const session: TerminalSession = {
		owner: requestHub.getStore()!,
		root,
		id: randomBytes(9).toString("hex"),
		cwd,
		shell: defaultTerminalShell(),
		child: null,
		run: null,
		lastUsed: Date.now(),
	};
	terminalSessions.set(session.id, session);
	return session;
}

function killShellTree(child: ChildProcess | null): void {
	if (!child || child.exitCode !== null) return;
	const pid = child.pid;
	if (process.platform === "win32" && pid) {
		const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
		killer.on("error", () => {
			try {
				child.kill();
			} catch {
				// already gone
			}
		});
		return;
	}
	try {
		if (pid && process.platform !== "win32") process.kill(-pid, "SIGINT");
		else child.kill("SIGINT");
	} catch {
		try {
			child.kill();
		} catch {
			// already gone
		}
	}
	if (pid && process.platform !== "win32") {
		const timer = setTimeout(() => {
			try {
				process.kill(-pid, "SIGKILL");
			} catch {
				// already gone
			}
		}, 1200);
		timer.unref?.();
	}
}

function closeTerminalSession(session: TerminalSession): void {
	terminalSessions.delete(session.id);
	const child = session.child;
	session.child = null;
	if (child) killShellTree(child);
	if (session.run) finishTerminalRun(session, { code: null, signal: "closed", cwd: session.cwd });
}

function interruptTerminal(session: TerminalSession): void {
	const child = session.child;
	session.child = null;
	if (child) killShellTree(child);
	finishTerminalRun(session, { code: null, signal: "SIGINT", cwd: session.cwd });
}

function finishTerminalRun(
	session: TerminalSession,
	result: { code: number | null; signal?: string | null; cwd?: string },
): void {
	const run = session.run;
	if (!run) return;
	session.run = null;
	session.lastUsed = Date.now();
	const nextCwd = typeof result.cwd === "string" ? result.cwd.trim() : "";
	if (nextCwd && isAbsolute(nextCwd)) session.cwd = nextCwd;
	const payload = { type: "exit", code: result.code ?? null, signal: result.signal ?? null, cwd: session.cwd };
	if (!run.res.writableEnded && !run.res.destroyed) {
		try {
			run.write(payload);
			run.res.end();
		} catch {
			// client already gone
		}
	}
}

function ensureShell(session: TerminalSession): ChildProcess {
	if (session.child && session.child.exitCode === null && !session.child.killed) return session.child;
	const kind = terminalShellKind(session.shell);
	let args: string[];
	if (kind === "cmd") args = ["/D", "/Q"];
	else if (kind === "powershell") args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "-"];
	else {
		const name = basename(session.shell).toLowerCase().replace(/\.exe$/, "");
		args = name === "bash" || name === "zsh" ? ["--noprofile", "--norc"] : [];
	}
	const promptToken = kind === "cmd" ? `__PIW_P_${randomBytes(6).toString("hex")}__` : "";
	requireHeadroom();
	const child = spawn(session.shell, args, {
		cwd: session.cwd,
		env: promptToken ? { ...process.env, PROMPT: promptToken } : process.env,
		windowsHide: true,
		detached: process.platform !== "win32",
		stdio: ["pipe", "pipe", "pipe"],
	});
	session.child = child;
	const outDecoder = new TerminalDecoder();
	const errDecoder = new TerminalDecoder();
	const promptFilter = promptToken ? new CmdPromptFilter(promptToken) : null;
	child.stdin?.on("error", () => {
		// EPIPE when the shell exits between commands; close/error handlers below report it.
	});
	child.stdout?.on("data", (chunk: Buffer) => {
		if (session.child !== child) return;
		let text = outDecoder.push(chunk);
		if (text && promptFilter) text = promptFilter.push(text);
		if (text) session.run?.parser.push(text);
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		if (session.child !== child) return;
		const text = errDecoder.push(chunk);
		if (text) session.run?.write({ type: "out", stream: "stderr", text });
	});
	child.on("error", (error) => {
		if (session.child !== child) return;
		session.child = null;
		const run = session.run;
		if (!run) return;
		run.write({ type: "out", stream: "stderr", text: `启动 shell 失败：${error.message}\n` });
		finishTerminalRun(session, { code: null, signal: "spawn-error", cwd: session.cwd });
	});
	child.on("close", (code, signal) => {
		if (session.child !== child) return;
		session.child = null;
		let restOut = outDecoder.flush();
		if (promptFilter) restOut = promptFilter.push(restOut) + promptFilter.flush();
		if (restOut) session.run?.parser.push(restOut);
		const restErr = errDecoder.flush();
		if (restErr) session.run?.write({ type: "out", stream: "stderr", text: restErr });
		const run = session.run;
		if (!run) return;
		run.parser.flush();
		finishTerminalRun(session, { code: code ?? null, signal: signal ?? null, cwd: session.cwd });
	});
	return child;
}

function writeShellLine(session: TerminalSession, line: string): void {
	const eol = terminalShellKind(session.shell) === "posix" ? "\n" : "\r\n";
	const stdin = session.child?.stdin;
	if (stdin && !stdin.destroyed) stdin.write(`${line}${eol}`);
}

async function streamTerminalCommand(res: ServerResponse, session: TerminalSession, command: string): Promise<void> {
	const shell = session.shell;
	res.writeHead(200, {
		...securityHeaders(),
		"content-type": "application/x-ndjson; charset=utf-8",
		"cache-control": "no-store",
		"x-accel-buffering": "no",
	});
	const write = (value: Json): void => {
		if (res.writableEnded || res.destroyed) return;
		try {
			res.write(`${JSON.stringify(value)}\n`);
		} catch {
			// client disconnected mid-write
		}
	};
	write({ type: "start", command, cwd: session.cwd, shell, sessionId: session.id });
	try {
		ensureShell(session);
	} catch (error) {
		write({ type: "out", stream: "stderr", text: `启动 shell 失败：${(error as Error).message}\n` });
		write({ type: "exit", code: null, signal: "spawn-error", cwd: session.cwd });
		res.end();
		return;
	}
	const marker = `__PIW_${randomBytes(8).toString("hex")}__`;
	const kind = terminalShellKind(session.shell);
	const parser = new TerminalParser(
		marker,
		kind === "cmd",
		(text) => write({ type: "out", stream: "stdout", text }),
		(result) => finishTerminalRun(session, result),
	);
	const run: TerminalRun = { res, parser, write };
	session.run = run;
	session.lastUsed = Date.now();
	res.on("close", () => {
		if (session.run === run && !res.writableEnded) interruptTerminal(session);
	});
	try {
		for (const line of command.split("\n")) writeShellLine(session, line);
		if (kind === "cmd") {
			// Single line parsed after the user command finished, so %errorlevel% and %CD% are current.
			writeShellLine(session, `echo ${marker}%errorlevel%^|%CD%`);
		} else if (kind === "powershell") {
			writeShellLine(session, `Write-Output ("${marker}" + $(if ($?) { 0 } else { 1 }))`);
			writeShellLine(session, "(Get-Location).Path");
		} else {
			writeShellLine(session, `__piw_ec=$?; printf '%s%s\\n' '${marker}' "$__piw_ec"; pwd; (exit "$__piw_ec")`);
		}
	} catch (error) {
		write({ type: "out", stream: "stderr", text: `写入命令失败：${(error as Error).message}\n` });
		finishTerminalRun(session, { code: null, signal: "write-error", cwd: session.cwd });
	}
}

function disposeTerminalSessions(): void {
	for (const session of [...terminalSessions.values()]) closeTerminalSession(session);
}

// ---------------------------------------------------------------- terminal completion

interface TerminalCompletion {
	start: number;
	end: number;
	items: string[];
}

let pathCommandCache: { at: number; values: string[] } | null = null;

function terminalPathCommands(): string[] {
	if (pathCommandCache && Date.now() - pathCommandCache.at < 60_000) return pathCommandCache.values;
	const names = new Set<string>();
	const isWin = process.platform === "win32";
	const builtins = isWin
		? ["cd", "cls", "dir", "echo", "set", "type", "copy", "move", "del", "md", "rd", "start", "where", "tasklist", "taskkill", "powershell", "cmd", "ver", "title", "color", "exit", "help"]
		: ["cd", "clear", "ls", "pwd", "echo", "cat", "grep", "mkdir", "rm", "cp", "mv", "touch", "export", "env", "which", "exit"];
	for (const name of builtins) names.add(name);
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		try {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				if (isWin) {
					const match = /^(.+)\.(exe|cmd|bat|com)$/i.exec(entry.name);
					if (match) names.add(match[1]);
					continue;
				}
				if (!entry.isFile() && !entry.isSymbolicLink()) continue;
				try {
					accessSync(join(dir, entry.name), constants.X_OK);
					names.add(entry.name);
				} catch {
					// not executable
				}
			}
		} catch {
			// unreadable PATH entry
		}
	}
	const values = [...names].sort((a, b) => a.localeCompare(b));
	pathCommandCache = { at: Date.now(), values };
	return values;
}

function completionMatches(name: string, prefix: string): boolean {
	if (!prefix) return true;
	if (process.platform === "win32") return name.toLowerCase().startsWith(prefix.toLowerCase());
	return name.startsWith(prefix);
}

async function completeTerminalLine(session: TerminalSession | undefined, line: string, cursor: number): Promise<TerminalCompletion> {
	const text = line.slice(0, cursor);
	let start = cursor;
	while (start > 0 && !/\s/.test(text[start - 1])) start--;
	const token = text.slice(start);
	const empty: TerminalCompletion = { start, end: cursor, items: [] };
	if (!token) return empty;
	const isWin = process.platform === "win32";
	const sepChar = isWin ? "\\" : "/";
	const before = text.slice(0, start).trim();
	const isFirstToken = before === "";
	const lastSep = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
	const dirPart = lastSep >= 0 ? token.slice(0, lastSep + 1) : "";
	const basePart = lastSep >= 0 ? token.slice(lastSep + 1) : token;
	const items = new Set<string>();

	if (isFirstToken && !dirPart && !/^[a-zA-Z]:/.test(token)) {
		for (const name of terminalPathCommands()) {
			if (completionMatches(name, basePart)) items.add(name);
		}
	}

	try {
		const baseCwd = session?.cwd ?? activeWorkspaceRoot();
		const targetDir = isAbsolute(dirPart) ? dirPart : resolve(baseCwd, dirPart || ".");
		for (const entry of await readdir(targetDir, { withFileTypes: true })) {
			const name = entry.name;
			if (name.startsWith(".") && !basePart.startsWith(".")) continue;
			if (!completionMatches(name, basePart)) continue;
			items.add(`${dirPart}${name}${entry.isDirectory() ? sepChar : ""}`);
		}
	} catch {
		// Missing or unreadable directory: no path candidates.
	}

	return { start, end: cursor, items: [...items].slice(0, 500) };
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
	const assets = new Map([
		["/vendor/xterm.mjs", "@xterm/xterm/lib/xterm.mjs"],
		["/vendor/xterm.css", "@xterm/xterm/css/xterm.css"],
		["/vendor/fit.mjs", "@xterm/addon-fit/lib/addon-fit.mjs"],
	]);
	const asset = assets.get(decoded);
	const target = asset ? join(APP_DIR, "node_modules", asset) : join(PUBLIC_DIR, decoded);
	if (!asset && !insideDir(PUBLIC_DIR, target)) {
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
		...securityHeaders(),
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
			// Unauthenticated liveness probe for systemd / load balancers; no session data exposed.
			if (url.pathname === "/api/health" && (req.method === "GET" || req.method === "HEAD")) {
				json(res, 200, { ok: true, mode: mainHub.mode, uptimeMs: Date.now() - mainHub.startedAt });
				return;
			}
			if (AUTH_ENABLED) {
				const queryToken = url.searchParams.get("token");
				if (queryToken !== null) {
					if (tokenMatches(queryToken)) {
						authRedirect(req, res, url);
						return;
					}
					unauthorized(res, url);
					return;
				}
				if (!tokenMatches(requestToken(req))) {
					unauthorized(res, url);
					return;
				}
			}
			if (url.pathname.startsWith("/api/")) {
				const id = url.searchParams.get("worker");
				const selected = id ? workers.get(id) : mainHub;
				if (!selected) throw new HttpError(410, "并行会话已关闭，请返回主窗口");
				selected.requests++;
				try {
					await requestHub.run(selected, () => handleApi(req, res, url));
				} finally {
					selected.requests--;
					selected.lastActivity = Date.now();
				}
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
	if (!AUTH_ENABLED && !isLoopbackHost(HOST)) {
		note(`refusing to bind ${HOST} with authentication disabled; set PI_WEB_TOKEN or PI_WEB_AUTH=1`, "error");
		process.exit(1);
	}
	if (BIND_ALL && HOST_ALLOWLIST.size === 0) {
		process.stderr.write("warning: public bind without PI_WEB_ALLOWED_HOSTS; set it to your VPS hostname to block Host-header attacks\n");
	}
	await mainHub.start();
	server.on("error", (cause) => {
		note(`server failed to listen on ${HOST}:${PORT}: ${cause.message}`, "error");
		process.exit(1);
	});
	setInterval(() => void sweepIdle().catch(err => note(String(err), "warn")), 30000).unref();
	server.listen(PORT, HOST, () => {
		const urlHost = BIND_ALL ? "127.0.0.1" : HOST.includes(":") && !HOST.startsWith("[") ? `[${HOST}]` : HOST;
		const base = `http://${urlHost}:${PORT}`;
		const openUrl = AUTH_ENABLED ? `${base}/?token=${encodeURIComponent(AUTH_TOKEN)}` : base;
		const authLabel = AUTH_ENABLED
			? process.env.PI_WEB_TOKEN
				? "token (PI_WEB_TOKEN)"
				: TOKEN_FILE
					? `token (file: ${TOKEN_FILE})`
					: "token (generated, changes each start)"
			: "disabled (loopback only)";
		process.stdout.write(
			`\n  pi web  ·  ${base}\n  open       ${openUrl}\n  profile    ${resources.mode} (${resources.requested}, ${resources.cores} CPU, ${Math.round(resources.memory / 1048576)} MiB)\n  workspace  ${mainHub.workspaceCwd || "未选择"}\n  agent      ${mainHub.mode === "live" ? mainHub.binary : "演示模式（未连接 pi）"}\n  auth       ${authLabel}\n\n`,
		);
	});
}

let shuttingDown = false;
async function shutdown(code = 0): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	// Stop accepting new work, then give in-flight responses a short grace period.
	let closeDone = (): void => {};
	const closed = new Promise<void>((resolve) => {
		closeDone = resolve;
	});
	server.close(() => closeDone());
	fileSearch.close();
	disposeTerminalSessions();
	await Promise.all([mainHub, ...workers.values()].map(w => w.dispose()));
	await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 5_000).unref?.())]);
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
