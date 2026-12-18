import { updateBlocks } from "./stream.js";
// Central client state. Rendering modules read from here; mutations go through apply* helpers.

const FONT_SCALE_KEY = "pi-web-font-scale-v4";
export const FONT_SCALES = [0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.4, 1.5];
const DEFAULT_FONT_SCALE = 1;

export const store = {
	ready: false,
	mode: "demo",
	binary: "",
	workspace: { cwd: "", name: "pi", root: "" },
	workspaces: [],
	sessionDir: "",
	state: {},
	stats: {},
	models: [],
	commands: [],
	sessions: [],
	entries: [],
	running: false,
	metrics: { tokens: 0, runTokens: 0, runMs: 0, tokPerSec: 0, contextPercent: 0, turns: 0, steps: 0 },
	policy: "full",
	epoch: 0,
	extensionRequests: [],
	queue: { steering: [], followUp: [] },
	live: { blocks: [], startedAt: 0, endedAt: 0, usage: null, source: null },
	tools: new Map(),
	notices: [],
	log: [],
	ui: {
		tab: "chat",
		railTabs: [],
		railActive: null,
		railCollapsed: false,
		railOverride: false,
		theme: localStorage.getItem("pi-web-theme") || "light",
		fontScale: normalizeFontScale(localStorage.getItem(FONT_SCALE_KEY) ?? document.documentElement.style.getPropertyValue("--ui-scale")),
		sidebarScope: localStorage.getItem("pi-web-scope") || "workspace",
		sessionTree: {
			query: "",
			filter: "default",
			showArchived: false,
			collapsed: new Set(),
		},
	},
};

function normalizeFontScale(value) {
	const scale = Number(value);
	return FONT_SCALES.includes(scale) ? scale : DEFAULT_FONT_SCALE;
}

const FLAG_KEYS = {
	pinned: "pi-web-pinned-sessions",
	unread: "pi-web-unread-sessions",
	archived: "pi-web-archived-sessions",
};

function readFlagList(key) {
	try {
		const value = JSON.parse(localStorage.getItem(key) ?? "[]");
		return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
	} catch {
		return [];
	}
}

/** Per-session UI flags persisted in localStorage (pinned / unread / archived). */
export const sessionFlags = {
	pinned: new Set(readFlagList(FLAG_KEYS.pinned)),
	unread: new Set(readFlagList(FLAG_KEYS.unread)),
	archived: new Set(readFlagList(FLAG_KEYS.archived)),
	has(kind, id) {
		return Boolean(id) && Boolean(this[kind]?.has(id));
	},
	set(kind, id, on) {
		const bucket = this[kind];
		if (!id || !bucket || !FLAG_KEYS[kind]) return;
		if (on) bucket.add(id);
		else bucket.delete(id);
		try {
			localStorage.setItem(FLAG_KEYS[kind], JSON.stringify([...bucket]));
		} catch {
			// storage unavailable; keep in-memory state only
		}
	},
	toggle(kind, id) {
		const next = !this.has(kind, id);
		this.set(kind, id, next);
		return next;
	},
};

export function applySnapshot(payload) {
	if (!payload) return false;
	if (Number.isFinite(payload.epoch) && payload.epoch < store.epoch) return false;
	if (Number.isFinite(payload.epoch) && payload.epoch !== store.epoch) {
		store.epoch = payload.epoch;
		store.queue = { steering: [], followUp: [] };
	}
	store.startup = payload.startup ?? "blank";
	store.lastWorkspace = payload.lastWorkspace ?? "";
	store.mode = payload.mode ?? store.mode;
	store.binary = payload.binary ?? store.binary;
	store.workspace = payload.workspace ?? store.workspace;
	store.workspaces = Array.isArray(payload.workspaces) ? payload.workspaces : store.workspaces;
	store.sessionDir = payload.sessionDir ?? store.sessionDir;
	store.state = payload.state ?? {};
	store.stats = payload.stats ?? {};
	store.models = payload.models ?? store.models;
	store.commands = payload.commands ?? store.commands;
	store.sessions = payload.sessions ?? [];
	store.entries = Array.isArray(payload.entries) ? payload.entries : [];
	store.widgets = payload.widgets ?? [];
	store.recovery = payload.recovery ?? "";
	store.canRetry = payload.canRetry;
	store.running = Boolean(payload.running);
	store.metrics = payload.metrics ?? store.metrics;
	if (payload.policy) store.policy = payload.policy;
	store.extensionRequests = Array.isArray(payload.extensionRequests) ? payload.extensionRequests : [];
	if (Array.isArray(payload.log)) store.log = payload.log;
	const stream = store.running ? payload.stream : null;
	store.live = stream?.live ?? { blocks: [], startedAt: 0, endedAt: 0, usage: null, source: null };
	store.tools = new Map(stream?.tools ?? []);
	store.queue = payload.queue ?? { steering: [], followUp: [] };
	store.ready = true;
	return true;
}

export function currentModel() {
	const model = store.state.model;
	if (model && typeof model === "object") return model;
	return store.models[0] ?? null;
}

export function modelLabel(model = currentModel()) {
	if (!model) return "选择模型";
	return model.name || model.id || "模型";
}

export function sessionTitle() {
	if (store.state.sessionName) return store.state.sessionName;
	const session = store.sessions.find((item) => item.id === store.state.sessionId);
	if (session?.title) return session.title;
	const firstUser = store.entries.find((entry) => entry.type === "message" && entry.message?.role === "user");
	if (firstUser) {
		const content = firstUser.message.content;
		const text =
			typeof content === "string"
				? content
				: Array.isArray(content)
					? content.filter((block) => block?.type === "text").map((block) => block.text).join(" ")
					: "";
		if (text.trim()) return text.trim().slice(0, 28);
	}
	return "新会话";
}

export function applyAssistantUpdate(event) { updateBlocks(store.live, event); }

export function registerTool(id, patch) {
	if (!id) return;
	const previous = store.tools.get(id) ?? {};
	store.tools.set(id, { ...previous, ...patch });
}

export function toolState(id) {
	return store.tools.get(id) ?? null;
}

export function resetLive() {
	store.live = { blocks: [], startedAt: 0, endedAt: 0, usage: null, source: null };
}

export function setTheme(theme) {
	store.ui.theme = theme;
	document.documentElement.dataset.theme = theme;
	localStorage.setItem("pi-web-theme", theme);
}

export function setFontScale(scale) {
	store.ui.fontScale = normalizeFontScale(scale);
	localStorage.setItem(FONT_SCALE_KEY, String(store.ui.fontScale));
	document.documentElement.style.setProperty("--ui-scale", String(store.ui.fontScale));
}

export function setPolicy(policy) {
	store.policy = policy === "readonly" || policy === "plan" ? policy : "full";
}

export function policyLabel(policy = store.policy) {
	if (policy === "readonly") return "只读模式";
	if (policy === "plan") return "计划模式";
	return "完全权限";
}

export function pushNotice(text, level = "info") {
	store.notices.push({ text, level, at: Date.now() });
	if (store.notices.length > 50) store.notices.shift();
}
