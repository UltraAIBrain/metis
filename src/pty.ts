import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";

type Owner = { policy: string; workspaceCwd: string };
type Size = { cols: number; rows: number };
type Pty = {
	onData(fn: (data: string) => void): void;
	onExit(fn: () => void): void;
	write(data: string): void;
	resize(cols: number, rows: number): void;
	kill(): void;
	pause(): void;
	resume(): void;
};

const require = createRequire(import.meta.url);
const sessions = new Map<string, { owner: Owner; close: () => void; send: (data: unknown, size: Size) => void }>();
export const countPtys = (owner?: Owner) => owner ? [...sessions.values()].filter(s => s.owner === owner).length : sessions.size;

export function closePtys(owner?: Owner) {
	for (const session of sessions.values()) if (!owner || session.owner === owner) session.close();
}

export function sizeOf(body: Record<string, unknown>) {
	const cell = (n: unknown, fallback: number) => Math.max(2, Math.min(500, Math.floor(Number(n) || fallback)));
	return { cols: cell(body.cols, 80), rows: cell(body.rows, 24) };
}

export function writePty(owner: Owner, body: Record<string, unknown>) {
	const session = sessions.get(String(body.id));
	if (!session || session.owner !== owner) return false;
	session.send(body.data, sizeOf(body));
	return true;
}

export function streamPty(owner: Owner, res: ServerResponse, shell: string, size: Size, idle: number) {
	const id = randomUUID();
	const child: Pty = require("node-pty").spawn(shell, [], {
		...size, name: "xterm-256color", cwd: owner.workspaceCwd,
		env: { ...process.env, TERM: "xterm-256color", PI_WEB_TOKEN: "", PI_WEB_TOKEN_FILE: "" },
	});
	let last = Date.now();
	const timer = setInterval(() => {
		if (Date.now() - last >= idle || owner.policy === "readonly") close();
		else res.write("\n");
	}, Math.min(idle, 15000));
	function close(exited = false) {
		if (!sessions.delete(id)) return;
		clearInterval(timer);
		if (!exited) {
			try { child.kill(); } catch { /* already exited */ }
		}
		res.end();
	}
	sessions.set(id, { owner, close, send(data, next) {
		last = Date.now();
		if (typeof data === "string") child.write(data);
		else child.resize(next.cols, next.rows);
	} });
	res.on("close", () => close());
	child.onExit(() => close(true));
	res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" });
	res.write(JSON.stringify({ id }) + "\n");
	let paused = false;
	child.onData(data => {
		if (res.writableEnded) return;
		last = Date.now();
		if (!res.write(JSON.stringify({ data }) + "\n") && !paused) {
			paused = true;
			child.pause();
			res.once("drain", () => {
				paused = false;
				if (sessions.has(id)) child.resume();
			});
		}
	});
}
