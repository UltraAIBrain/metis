import assert from "node:assert/strict";
import test from "node:test";
import { DemoAgent } from "../src/demo-agent.ts";

async function setup(t) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const agent = new DemoAgent({ cwd: process.cwd(), onEvent() {} });
	t.after(() => agent.dispose());
	await agent.command("new_session");
	await agent.prompt("hello");
	return agent;
}

test("demo history restores the original conversation and skips unused drafts", async t => {
	const agent = new DemoAgent({ cwd: process.cwd(), onEvent() {} });
	t.after(() => agent.dispose());
	const original = await agent.command("get_entries");
	const current = agent.sessions()[0];
	await agent.command("new_session");
	await agent.command("new_session");
	assert.equal(agent.sessions().length, 3);
	agent.moveHistory([current.path], false);
	assert.equal(agent.sessions().length, 2);
	assert.equal(agent.sessions(true)[0].id, current.id);
	agent.moveHistory([current.path], true);
	await agent.command("switch_session", { sessionPath: current.path });
	assert.deepEqual(await agent.command("get_entries"), original);
});

test("queued messages enter history once, in order, including images", async (t) => {
	const agent = await setup(t);
	const image = { type: "image", data: "YWJj", mimeType: "image/png" };
	await agent.prompt("hi again", [image]);
	await agent.prompt("hello again");
	assert.equal((await agent.command("get_entries")).entries.length, 1);
	// Each completed turn schedules the next set of timers.
	for (let turn = 0; turn < 3; turn++) t.mock.timers.tick(10_000);
	const { entries } = await agent.command("get_entries");
	assert.deepEqual(entries.map(e => e.message.role), ["user", "assistant", "user", "assistant", "user", "assistant"]);
	assert.deepEqual(entries[2].message.content, [{ type: "text", text: "hi again" }, image]);
	assert.equal(entries[4].message.content[0].text, "hello again");
});

for (const command of ["clear_queue", "abort"]) {
	test(`${command} leaves unsent messages out of history`, async (t) => {
		const agent = await setup(t);
		await agent.prompt("queued");
		await agent.command(command);
		t.mock.timers.tick(60_000);
		const { entries } = await agent.command("get_entries");
		assert.deepEqual(entries.filter(e => e.message.role === "user").map(e => e.message.content[0].text), ["hello"]);
	});
}
