import { availableParallelism, cpus, totalmem } from "node:os";
import { readFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { join } from "node:path";

export const MiB = 1024 * 1024;
const minute = 60_000;
const profiles = {
	lite: { workers: 0, terminals: 2, terminalIdle: 5 * minute, workerIdle: 10 * minute, entries: 10000,
		ttl: 30000, watchers: 32, scans: 1, pause: 8, toolChars: 20000 },
	standard: { workers: 2, terminals: 6, terminalIdle: 15 * minute, workerIdle: 30 * minute, entries: 75000,
		ttl: 15000, watchers: 128, scans: 2, pause: 3, toolChars: 50000 },
	performance: { workers: 3, terminals: 16, terminalIdle: 30 * minute, workerIdle: 60 * minute, entries: 200000,
		ttl: 10000, watchers: 512, scans: 3, pause: 1, toolChars: 100000 },
} as const;

export function detectCapacity() {
	const cap = process.constrainedMemory();
	const memory = Math.min(totalmem(), cap || Infinity);
	let cores = availableParallelism();
	// availableParallelism can round fractional quotas up. Check the systemd unit and parent slices.
	if (process.platform === "linux") {
		try {
			const path = readFileSync("/proc/self/cgroup", "utf8").match(/^0::(.*)$/m)?.[1];
			const parts = (path ?? "").split("/").filter(part => part && part !== "..");
			for (let i = parts.length; i >= 0; i--) {
				try {
					const [quota, period] = readFileSync(join("/sys/fs/cgroup", ...parts.slice(0, i), "cpu.max"), "utf8").split(/\s+/).map(Number);
					if (quota > 0 && period > 0) cores = Math.min(cores, quota / period);
				} catch { /* no CPU controller at this level */ }
			}
		} catch { /* non-cgroup host */ }
	}
	return { memory, cores };
}

export function configure(capacity = detectCapacity(), env: NodeJS.ProcessEnv = process.env) {
	const { memory, cores } = capacity;
	const requested = env.PI_WEB_MODE?.trim().toLowerCase() || "auto";
	if (!["auto", "lite", "standard", "performance"].includes(requested)) {
		throw Error("PI_WEB_MODE must be auto, lite, standard or performance");
	}
	const automatic = memory < 1536 * MiB || cores < 0.75 ? "lite"
		: memory >= 6144 * MiB && cores >= 3 ? "performance" : "standard";
	const mode = requested === "auto" ? automatic : requested as keyof typeof profiles;
	const p = profiles[mode];
	function setting(name: string, fallback: number, min: number, max: number) {
		const n = Number(env[name]?.trim() || fallback);
		return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
	}
	return {
		...capacity, ...p, requested, mode,
		workers: setting("PI_WEB_MAX_WORKERS", mode === "standard" && (memory < 3072 * MiB || cores < 1.5) ? 1 : p.workers, 0, 8),
		terminals: setting("PI_WEB_TERMINAL_MAX_SESSIONS", p.terminals, 1, 256),
		terminalIdle: setting("PI_WEB_TERMINAL_IDLE_MS", p.terminalIdle, minute, 1440 * minute),
		workerIdle: setting("PI_WEB_WORKER_IDLE_MS", p.workerIdle, minute, 1440 * minute),
		entries: setting("PI_WEB_FILE_INDEX_MAX", p.entries, 1000, Number.MAX_SAFE_INTEGER),
		ttl: setting("PI_WEB_FILE_INDEX_TTL_MS", p.ttl, 1000, 600000),
		reserve: Math.max(128 * MiB, Math.min(384 * MiB, Math.ceil(memory * 0.15))),
	};
}

export function availableBytes(total: number) {
	let free = Math.min(total, process.availableMemory());
	if (process.platform === "linux") {
		try {
			const available = readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s+(\d+)/m);
			if (available) free = Math.min(free, Number(available[1]) * 1024);
		} catch { /* rely on Node */ }
	}
	return free;
}

export function underPressure(config: ReturnType<typeof configure>, available = availableBytes(config.memory)) {
	return available < config.reserve;
}

function cpuSample() {
	let idle = 0, total = 0;
	for (const { times } of cpus()) {
		idle += times.idle;
		total += times.idle + times.user + times.nice + times.sys + times.irq;
	}
	return { idle, total };
}

let previous: ReturnType<typeof cpuSample> | undefined;
let measuredAt = 0;
let cpuPercent: number | null = null;

// Called only by the authenticated information pane.
export async function resourceStats(config: ReturnType<typeof configure>, cwd: string) {
	if (Date.now() - measuredAt > 1000) {
		const sample = cpuSample();
		if (previous && sample.total > previous.total) {
			const busy = 1 - (sample.idle - previous.idle) / (sample.total - previous.total);
			cpuPercent = Math.max(0, Math.min(100, Math.round(busy * 100)));
		}
		previous = sample;
		measuredAt = Date.now();
	}
	const free = availableBytes(config.memory);
	const disk = cwd ? await statfs(cwd).catch(() => null) : null;
	return { ...config, free, cpuPercent, lowMemory: underPressure(config, free),
		diskFree: disk ? disk.bavail * disk.bsize : null };
}

export function systemdLimits({ memory, cores } = detectCapacity()) {
	// Bound the complete service including pi, terminals and build subprocesses.
	return [
		"MemoryHigh=" + Math.floor(memory * 0.65 / MiB) + "M",
		"MemoryMax=" + Math.floor(memory * 0.80 / MiB) + "M",
		"CPUQuota=" + Math.max(1, Math.floor(cores * 85)) + "%",
	].join("\n");
}
