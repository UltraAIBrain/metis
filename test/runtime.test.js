import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { FileSearch } from "../src/file-search.ts";

async function temp(t) {
	const dir = await mkdtemp(join(tmpdir(), "metis-runtime-"));
	t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
	return dir;
}

test("search pages include matches beyond the cache budget", async t => {
	const dir = await temp(t);
	const index = new FileSearch(4, 10000, new Set());
	t.after(() => index.close());
	await Promise.all(Array.from({ length: 83 }, (_, i) => writeFile(join(dir, "file-" + i), "")));
	const paths = [];
	let cursor;
	do {
		const page = await index.search(dir, "file-", cursor);
		cursor = page.next;
		paths.push(...page.files.map(file => file.path));
		assert.ok(paths.length <= 83);
	} while (cursor);
	assert.equal(new Set(paths).size, 83);
});

async function start(t, demo = false, settings = {}, nodeArgs = []) {
	const dir = await mkdtemp(join(tmpdir(), "metis-runtime-"));
	const rpc = join(dir, "fixture.mjs");
	await writeFile(rpc, `
		import { createInterface } from "node:readline";
		const emit = record => console.log(JSON.stringify(record));
		for await (const line of createInterface({ input: process.stdin })) {
			const cmd = JSON.parse(line);
			if (cmd.type === "prompt" && cmd.message === "exit") {
				emit({ type:"response", id:cmd.id, success:true, data:{} });
				process.exit(1);
			}
			if (cmd.type === "prompt") {
				emit({ type:"agent_start" });
				emit({ type:"message_start", message:{role:"user",content:cmd.message} });
				emit({ type:"message_start", message:{role:"assistant"} });
				emit({ type:"message_update", assistantMessageEvent:{type:"text_delta",delta:"stream"} });
				emit({ type:"tool_execution_start",toolCallId:"id",toolName:"read" });
				emit({ type:"tool_execution_update",toolCallId:"id",partialResult:{content:"partial"} });
				emit({ type:"extension_ui_request",method:"setStatus",statusKey:"key",statusText:"working" });
				emit({ type:"extension_ui_request",method:"setWidget",widgetKey:"widget",widgetLines:["a","b"] });
			}
			if (cmd.type === "abort") emit({type:"agent_settled"});
			emit({type:"response",id:cmd.id,success:true,data:cmd.type==="get_state"?{sessionId:String(process.pid)}:{}});
		}
	`);
	const socket = createServer().listen(0, "127.0.0.1");
	await once(socket, "listening");
	const port = socket.address().port;
	await new Promise(resolve => socket.close(resolve));
	const child = spawn(process.execPath, [...nodeArgs, "src/server.ts"], { windowsHide: true, env: {
		...process.env, HOST: "127.0.0.1", PORT: port, PI_WEB_AUTH: "0", PI_WEB_DEMO: demo ? "1" : "0",
		PI_WEB_CWD: dir, PI_WEB_PI: rpc, PI_WEB_WORKSPACES_FILE: join(dir, "config.json"),
		PI_WEB_SESSION_DIR: join(dir, "sessions"), PI_WEB_MAX_WORKERS: demo ? "" : "1",
		PI_WEB_MODE: "standard", PI_WEB_TERMINAL_MAX_SESSIONS: "", ...settings,
	} });
	t.after(async () => {
		if (child.exitCode !== null || child.signalCode) return;
		const exit = once(child, "exit");
		child.kill();
		await exit;
	});
	t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
	await Promise.race([once(child.stdout, "data"), once(child, "exit").then(() => { throw Error("server failed"); })]);
	const raw = (route, body, signal) => fetch("http://127.0.0.1:" + port + "/api/" + route, body ? {
		method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal,
	} : {});
	async function api(route, body, status = 200) {
		const res = await raw(route, body);
		const data = await res.json();
		assert.equal(res.status, status, route + " " + data.error);
		return data;
	}
	return { dir, raw, api };
}

test("low memory blocks new processes but keeps the current workspace responsive", async t => {
	const simulate = "process.availableMemory = () => 32 * 1024 * 1024";
	const { api, dir } = await start(t, true, { PI_WEB_MAX_WORKERS: "1" }, [
		"--import", "data:text/javascript," + encodeURIComponent(simulate),
	]);
	const stats = await api("resources");
	assert.equal(stats.lowMemory, true);
	await api("workers", { action: "start", cwd: dir }, 503);
	await api("terminal/session", {}, 503);
	await api("terminal/pty", { cwd: dir }, 503);
	assert.equal((await api("bootstrap")).workspace.cwd, dir);
	assert.equal((await api("workers")).workers.length, 0);
});

test("lite mode limits new sessions and exposes authenticated resource data", async t => {
	const { api, dir } = await start(t, true, { PI_WEB_MODE: "lite" });
	const stats = await api("resources");
	assert.equal(stats.mode, "lite");
	assert.ok(stats.memory > 0 && stats.free <= stats.memory && stats.diskFree >= 0);
	assert.equal(stats.terminals, 2);
	assert.equal(stats.workers, 0);
	await api("workers", { action: "start", cwd: dir }, 409);
	if (!stats.lowMemory) {
		const session = await api("terminal/session", {});
		await api("terminal/session", {});
		await api("terminal/session", {}, 429);
		await api("terminal/close", { sessionId: session.id });
		assert.equal((await api("resources")).terminalCount, 1);
	}
});

test("demo keeps streamed messages separate from saved entries and supports workers in standard mode", async t => {
	const { api, dir } = await start(t, true);
	const { workers } = await api("workers", { action: "start", cwd: dir });
	assert.equal(workers.length, 1);
	await api("session/new", { workspace: dir });
	await api("prompt", { text: "one" });
	const snapshot = await api("bootstrap");
	assert.equal(snapshot.running, true);
	assert.equal(snapshot.entries.filter(entry => entry.message?.role === "user").length, 1);
	await api("abort", {});
	await delay(300);
	const settled = await api("bootstrap");
	assert.equal(settled.entries.filter(entry => entry.message?.role === "user").length, 1);
	assert.equal(settled.stream, null);
});

test("parallel streams, widgets, worker limit and RPC recovery", { timeout: 20000 }, async t => {
	const { api, dir } = await start(t);
	const initial = await api("bootstrap");
	const { workers } = await api("workers", { action: "start", cwd: dir });
	const id = workers[0].id;
	const scope = "?worker=" + id;
	await api("workers", { action: "start", cwd: dir }, 409);
	await api("prompt" + scope, { text: "worker" });
	const live = await api("bootstrap" + scope);
	assert.equal(live.stream.live.blocks[0].text, "stream");
	assert.equal(live.stream.tools[0][1].output, "partial");
	assert.deepEqual(live.widgets.map(w => w.text), ["working", "a\nb"]);
	assert.equal(live.entries[0].message.content, "worker");
	assert.equal((await api("bootstrap")).running, false);
	await api("workers", { action: "close", id }, 409);
	await api("workers", { action: "abort", id });
	await api("workers", { action: "close", id });
	await api("bootstrap" + scope, undefined, 410);
	await api("prompt", { text: "exit" });
	for (let i = 0; i < 60; i++) {
		await delay(100);
		const state = await api("bootstrap");
		if (!state.recovery && state.state.sessionId !== initial.state.sessionId) return;
	}
	assert.fail("pi did not reconnect");
});

test("interactive shell accepts I/O and enforces readonly mode", { timeout: 15000 }, async t => {
	try { await import("node-pty"); } catch { return t.skip("optional node-pty unavailable"); }
	const { dir, raw, api } = await start(t);
	const controller = new AbortController();
	t.after(() => controller.abort());
	const response = await raw("terminal/pty", { cwd: dir }, controller.signal);
	assert.equal(response.status, 200);
	let buffer = "", output = "";
	for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
		buffer += chunk;
		const lines = buffer.split("\n");
		buffer = lines.pop();
		for (const line of lines) {
			if (!line) continue;
			const { id, data } = JSON.parse(line);
			if (id) {
				await api("terminal/pty", { id, cols: 90, rows: 25 });
				await api("terminal/pty", { id, data: process.platform === "win32" ? "echo METIS_%OS%\r" : "echo METIS_$(uname)\r" });
			} else output += data;
		}
		if (/METIS_(Windows_NT|Linux|Darwin|FreeBSD)/.test(output)) break;
	}
	assert.match(output, /METIS_(Windows_NT|Linux|Darwin|FreeBSD)/);
	await api("policy", { policy: "readonly" });
	await api("terminal/pty", { cwd: dir }, 403);
});
