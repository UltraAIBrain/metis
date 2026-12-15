// Pi RPC bridge: spawns `pi --mode rpc` and speaks strict JSONL on stdin/stdout.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { StringDecoder } from "node:string_decoder";

export type PiRecord = { type: string } & Record<string, unknown>;

export interface LaunchSpec {
	command: string;
	args: string[];
	label: string;
	viaShell?: boolean;
}

export interface PiBridgeOptions {
	cwd: string;
	extraArgs?: string[];
	onEvent: (record: PiRecord) => void;
	onExit: (info: { code: number | null; signal: string | null }) => void;
	onLog?: (line: string) => void;
}

/** Find a runnable pi: env override, the managed install under ~/.pi, then `pi` on PATH. */
export function resolvePiLaunch(): LaunchSpec | null {
	const explicit = process.env.PI_WEB_PI;
	if (explicit) {
		if (explicit.endsWith(".js") || explicit.endsWith(".mjs") || explicit.endsWith(".cjs")) {
			return { command: process.execPath, args: [explicit], label: explicit };
		}
		return {
			command: explicit,
			args: [],
			label: explicit,
			viaShell: process.platform === "win32",
		};
	}

	const launcher = join(homedir(), ".pi", "agent", "bin", "pi-launcher.js");
	if (existsSync(launcher)) {
		return { command: process.execPath, args: [launcher], label: "~/.pi/agent/bin/pi-launcher.js" };
	}

	const names = process.platform === "win32" ? ["pi.cmd", "pi.exe", "pi.bat", "pi"] : ["pi"];
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		for (const name of names) {
			const candidate = join(dir, name);
			if (!existsSync(candidate)) continue;
			return {
				command: candidate,
				args: [],
				label: `pi (${candidate})`,
				viaShell: process.platform === "win32" && name.toLowerCase().endsWith(".cmd"),
			};
		}
	}
	return null;
}

export class PiBridge {
	readonly mode = "live" as const;
	readonly label: string;
	readonly cwd: string;
	readonly log: string[] = [];
	private readonly options: PiBridgeOptions;
	private readonly launch: LaunchSpec;
	private child: ChildProcessWithoutNullStreams | null = null;
	private readonly decoder = new StringDecoder("utf8");
	private buffer = "";
	private readonly pending = new Map<
		string,
		{ resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
	>();
	private seq = 0;
	private disposed = false;
	startedAt = 0;
	version = "";

	constructor(options: PiBridgeOptions, launch: LaunchSpec) {
		this.options = options;
		this.cwd = options.cwd;
		this.label = launch.label;
		this.launch = launch;
	}

	async start(): Promise<void> {
		const extra = this.options.extraArgs ?? [];
		const args = [...this.launch.args, "--mode", "rpc", ...extra];
		const child = spawn(this.launch.command, args, {
			cwd: this.cwd,
			env: { ...process.env, PI_WEB: "1", FORCE_COLOR: "0", NO_COLOR: "1" },
			windowsHide: true,
			shell: this.launch.viaShell === true,
			stdio: ["pipe", "pipe", "pipe"],
		}) as ChildProcessWithoutNullStreams;

		await new Promise<void>((resolve, reject) => {
			const onSpawn = (): void => {
				child.off("error", onError);
				resolve();
			};
			const onError = (error: Error): void => {
				child.off("spawn", onSpawn);
				reject(error);
			};
			child.once("spawn", onSpawn);
			child.once("error", onError);
		});

		this.child = child;
		this.startedAt = Date.now();
		child.stdout.on("data", (chunk: Buffer) => this.consume(chunk));
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			for (const line of chunk.split("\n")) {
				const trimmed = line.replace(/\r$/, "").trimEnd();
				if (!trimmed) continue;
				this.pushLog(trimmed);
			}
		});
		child.on("exit", (code, signal) => {
			this.failAll(new Error(`pi exited (code=${code ?? "null"})`));
			this.child = null;
			if (!this.disposed) this.options.onExit({ code, signal });
		});
		child.on("error", (error) => {
			this.pushLog(`spawn error: ${error.message}`);
			this.failAll(error);
		});
	}

	private pushLog(line: string): void {
		this.log.push(line);
		if (this.log.length > 200) this.log.splice(0, this.log.length - 200);
		this.options.onLog?.(line);
	}

	private consume(chunk: Buffer): void {
		this.buffer += this.decoder.write(chunk);
		let index = this.buffer.indexOf("\n");
		while (index >= 0) {
			const line = this.buffer.slice(0, index).replace(/\r$/, "");
			this.buffer = this.buffer.slice(index + 1);
			if (line.trim()) this.handleLine(line);
			index = this.buffer.indexOf("\n");
		}
	}

	private handleLine(line: string): void {
		let record: PiRecord;
		try {
			record = JSON.parse(line) as PiRecord;
		} catch {
			this.pushLog(`unparseable record: ${line.slice(0, 300)}`);
			return;
		}

		if (record.type === "response") {
			const id = typeof record.id === "string" ? record.id : "";
			const entry = this.pending.get(id);
			if (!entry) {
				if (!record.success) this.pushLog(`unmatched failure: ${String(record.error ?? "").slice(0, 200)}`);
				return;
			}
			this.pending.delete(id);
			clearTimeout(entry.timer);
			if (record.success) entry.resolve(record.data);
			else entry.reject(new Error(String(record.error ?? `command failed: ${String(record.command ?? "")}`)));
			return;
		}

		if (record.type === "extension_ui_request") {
			const id = typeof record.id === "string" ? record.id : "";
			const method = String(record.method ?? "");
			if (id && method !== "notify" && method !== "setStatus" && method !== "setWidget") {
				this.send({ type: "extension_ui_response", id, cancelled: true });
				this.options.onEvent({
					type: "web_notice",
					level: "warn",
					text: `扩展请求「${method || "unknown"}」无法在 Web 界面交互，已自动取消`,
				});
			}
			this.pushLog(`extension ui request ignored: ${method}`);
			return;
		}

		this.options.onEvent(record);
	}

	send(record: Record<string, unknown>): void {
		const stdin = this.child?.stdin;
		if (!stdin || stdin.destroyed) return;
		stdin.write(`${JSON.stringify(record)}\n`);
	}

	command<T = Record<string, unknown>>(
		type: string,
		payload: Record<string, unknown> = {},
		timeoutMs = 30_000,
	): Promise<T> {
		if (!this.child) return Promise.reject(new Error("pi is not running"));
		const id = `web-${++this.seq}`;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`pi command timed out: ${type}`));
			}, timeoutMs);
			timer.unref?.();
			this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
			this.send({ id, type, ...payload });
		});
	}

	private failAll(error: Error): void {
		for (const [, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(error);
		}
		this.pending.clear();
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		const child = this.child;
		if (!child) return;
		try {
			child.stdin.end();
		} catch {
			// already closed
		}
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				try {
					child.kill();
				} catch {
					// ignore
				}
				resolve();
			}, 2_500);
			child.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
		});
	}
}
