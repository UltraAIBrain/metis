import test from "node:test";
import assert from "node:assert/strict";
import { configure, MiB, systemdLimits, underPressure } from "../src/resources.ts";

test("auto mode chooses a profile using both RAM and CPU capacity", () => {
	for (const [cores, mb, mode, workers] of [
		[1, 512, "lite", 0], [1, 1024, "lite", 0], [8, 1024, "lite", 0],
		[0.5, 8192, "lite", 0], [1, 2048, "standard", 1], [2, 4096, "standard", 2],
		[2, 8192, "standard", 2], [4, 8192, "performance", 3],
	]) {
		const config = configure({ cores, memory: mb * MiB }, {});
		assert.equal(config.requested, "auto");
		assert.equal(config.mode, mode);
		assert.equal(config.workers, workers);
		assert.ok(underPressure(config, 100 * MiB));
		assert.ok(!underPressure(config, config.reserve));
	}
});

test("manual profile, explicit limits and invalid environment settings", () => {
	const capacity = { memory: 8192 * MiB, cores: 4 };
	const config = configure(capacity, { PI_WEB_MODE: "lite", PI_WEB_MAX_WORKERS: "1",
		PI_WEB_TERMINAL_MAX_SESSIONS: "-1", PI_WEB_FILE_INDEX_MAX: "2000" });
	assert.equal(config.mode, "lite");
	assert.equal(config.workers, 1);
	assert.equal(config.terminals, 2);
	assert.equal(config.entries, 2000);
	assert.equal(config.terminalIdle, 300000);
	assert.equal(config.scans, 1);
	assert.equal(config.watchers, 32);
	assert.equal(configure(capacity, { PI_WEB_MAX_WORKERS: "0" }).workers, 0);
	assert.throws(() => configure(capacity, { PI_WEB_MODE: "typo" }), /PI_WEB_MODE/);
});

test("VPS limits leave headroom and include the full service", () => {
	assert.equal(systemdLimits({ cores: 1, memory: 1024 * MiB }),
		"MemoryHigh=665M\nMemoryMax=819M\nCPUQuota=85%");
	assert.match(systemdLimits({ cores: 4, memory: 8192 * MiB }), /CPUQuota=340%/);
});
