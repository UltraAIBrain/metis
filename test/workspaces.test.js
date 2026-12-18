import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sessionSlug } from "../src/sessions.ts";

test("workspace lifecycle, active deletion, undo and restart", { timeout: 30000 }, async t => {
	const dir = await mkdtemp(join(tmpdir(), "metis-history-"));
	const a = join(dir, "a"), b = join(dir, "b"), root = join(dir, "sessions");
	const config = join(dir, "config.json"), rpc = join(dir, "fixture.mjs");
	let child;
	async function stop() {
		if (!child || child.exitCode !== null || child.signalCode) return;
		const exit = once(child, "exit");
		child.kill();
		await exit;
	}
	t.after(async () => {
		await stop();
		await rm(dir, { recursive: true, force: true, maxRetries: 3 });
	});
	await mkdir(a);
	await mkdir(b);
	await writeFile(config, JSON.stringify({ workspaces: [b], names: {} }));
	await writeFile(rpc, `
		import { createInterface } from "node:readline";
		import { basename } from "node:path";
		let state = { sessionId: "fresh", args: process.argv.slice(2) };
		for await (const line of createInterface({input:process.stdin})) {
			const cmd = JSON.parse(line);
			if (cmd.type === "switch_session") state = {sessionFile:cmd.sessionPath,sessionId:basename(cmd.sessionPath,".jsonl")};
			if (cmd.type === "new_session") state = {sessionId:crypto.randomUUID()};
			console.log(JSON.stringify({type:"response",id:cmd.id,success:true,data:cmd.type==="get_state"?state:{}}));
		}
	`);
	const folder = join(root, sessionSlug(a));
	await mkdir(folder, { recursive: true });
	const paths = ["first", "second"].map(id => join(folder, id + ".jsonl"));
	for (const [i, id] of ["first", "second", "empty"].entries()) {
		const entries = [{ type: "session", cwd: a, id }];
		if (i < 2) entries.push({ type: "message", message: { role: "user", content: id } });
		await writeFile(join(folder, id + ".jsonl"), entries.map(e => JSON.stringify(e)).join("\n"));
	}
	const original = await readFile(paths[0], "utf8");
	const socket = createServer().listen(0, "127.0.0.1");
	await once(socket, "listening");
	const port = String(socket.address().port);
	await new Promise(resolve => socket.close(resolve));
	async function api(route, body, status = 200) {
		const res = await fetch("http://127.0.0.1:" + port + "/api/" + route, body ? {
			method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
		} : {});
		const result = await res.json();
		assert.equal(res.status, status, route + " " + result.error);
		return result;
	}
	async function start() {
		await stop();
		child = spawn(process.execPath, ["src/server.ts"], { windowsHide: true, env: {
			...process.env, HOST: "127.0.0.1", PORT: port, PI_WEB_AUTH: "0", PI_WEB_DEMO: "0",
			PI_WEB_RESUME: "", PI_WEB_CWD: a, PI_WEB_PI: rpc, PI_WEB_WORKSPACES_FILE: config, PI_WEB_SESSION_DIR: root,
		} });
		child.stderr.on("data", data => t.diagnostic(String(data)));
		await Promise.race([once(child.stdout, "data"), once(child, "exit").then(() => { throw Error("startup failed"); })]);
		return api("bootstrap");
	}
	const initial = await start();
	assert.equal(initial.sessions.length, 2);
	assert.equal(initial.workspaces.length, 2);
	assert.ok(!initial.state.args.includes("--continue"));
	await api("session/switch", { path: paths[0] });
	await api("session/delete", { paths: [...paths, config] }, 404);
	const removed = await api("session/delete", { paths });
	assert.equal(removed.active, true);
	assert.equal(removed.sessions.length, 0);
	assert.notEqual(removed.state.sessionId, "first");
	await start();
	assert.equal((await api("history?trash=1")).sessions.length, 2);
	await writeFile(paths[0], "occupied");
	await api("session/restore", { paths: removed.moved }, 409);
	assert.equal(await readFile(paths[0], "utf8"), "occupied");
	await rm(paths[0]);
	assert.equal((await api("session/restore", { paths: removed.moved })).sessions.length, 2);
	assert.equal(await readFile(paths[0], "utf8"), original);
	await api("policy", { policy: "readonly", cwd: a });
	assert.equal((await api("bootstrap")).policy, "readonly");
	await api("preferences", { preferred: b });
	assert.equal((await start()).workspace.cwd, b);
	assert.equal((await api("bootstrap")).policy, "full");
	await api("preferences", { startup: "choose" });
	assert.equal((await start()).workspace.cwd, "");
	await api("session/new", { workspace: a });
	await api("preferences", { startup: "resume" });
	const resumed = await start();
	assert.equal(resumed.workspace.cwd, a);
	assert.equal(resumed.policy, "readonly");
	assert.ok(resumed.state.args.includes("--continue"));
	await api("session/switch", { path: paths[0] });
	assert.deepEqual((await start()).state.args.slice(-2), ["--session", paths[0]]);
	assert.equal((await api("workspaces/remove", { path: a })).workspace.cwd, b);
	assert.equal((await api("workspaces/remove", { path: b })).workspace.cwd, "");
	assert.deepEqual((await start()).workspaces, []);
	await api("prompt", { text: "no workspace" }, 409);
	await api("files", null, 409);
	await api("workspaces", { path: a });
	assert.equal((await api("session/new", { workspace: a })).sessions.length, 2);
	assert.equal(await readFile(paths[0], "utf8"), original);
});
