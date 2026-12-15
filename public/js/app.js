// Boot: wire the renderers/actions, connect SSE, translate pi events into UI state.
import { api, connectEvents } from "./api.js";
import { actions } from "./actions.js";
import { initChat, renderComposer, renderHeader, renderMetrics, renderTabs, renderTranscript, scheduleLiveRender, updateTabsVisibility } from "./chat.js";
import { ctx } from "./context.js";
import { icon, piMark } from "./icons.js";
import { initOverlays, openMenu, toast } from "./overlays.js";
import { initRail, openRailTab, renderRail } from "./rail.js";
import { initSidebar, renderSidebar } from "./sidebar.js";
import {
	applyAssistantUpdate,
	applySnapshot,
	modelLabel,
	policyLabel,
	registerTool,
	resetLive,
	sessionTitle,
	store,
} from "./store.js";
import { initTrace, renderTrace } from "./trace.js";
import { $, el } from "./util.js";

let connection = "connecting";

setThemeEarly();
initOverlays();
initSidebar();
initChat();
initTrace();
initRail();

ctx.actions = actions;
ctx.render.all = renderAll;
ctx.render.allViews = updateTabsVisibility;
ctx.render.tabs = renderTabs;

renderAll();
wireTitlebar();
wireShortcuts();

void bootstrap();

function setThemeEarly() {
	// Deep links: ?theme=dark&tab=trace&rail=terminal for docs and screenshots.
	const params = new URLSearchParams(location.search);
	const theme = params.get("theme");
	if (theme === "dark" || theme === "light") store.ui.theme = theme;
	const tab = params.get("tab");
	if (tab === "trace" || tab === "chat") store.ui.tab = tab;
	// ?rail=files|terminal|info opens that tool tab; ?rail=none collapses the rail.
	const rail = params.get("rail");
	if (rail === "none") {
		store.ui.railCollapsed = true;
	} else if (rail === "start") {
		store.ui.railCollapsed = false;
	} else if (rail && ["files", "terminal", "info"].includes(rail)) {
		store.ui.railTabs = [rail];
		store.ui.railActive = rail;
	}
	document.documentElement.dataset.theme = store.ui.theme === "dark" ? "dark" : "light";
	store.ui.scopeAll = store.ui.sidebarScope === "all";
	if (window.innerWidth < 1100 && !params.has("rail")) store.ui.railCollapsed = true;
	if (window.innerWidth < 880) document.addEventListener("DOMContentLoaded", () => document.querySelector("#sidebar")?.classList.add("hidden"));
}

function renderAll() {
	renderSidebar();
	renderHeader();
	renderTabs();
	updateTabsVisibility();
	if (store.ui.tab === "trace") renderTrace();
	else renderTranscript();
	renderComposer();
	renderMetrics();
	renderRail();
	renderTitlebarChrome();
	setConnection(store.ready ? (store.mode === "demo" ? "demo" : "live") : connection);
}

// ------------------------------------------------------------------ titlebar

function wireTitlebar() {
	$("#brandMark").innerHTML = piMark(19);
	document.getElementById("appMenuBtn")?.addEventListener("click", (event) => openAppMenu(event.currentTarget));
	for (const button of document.querySelectorAll(".tb-menu")) {
		button.addEventListener("click", (event) => {
			const kind = button.dataset.menu;
			const rect = button.getBoundingClientRect();
			if (kind === "app") openAppMenu(button);
			else if (kind === "edit") openEditMenu(button);
			else openViewMenu(button);
			event.stopPropagation();
		});
	}
	$("#themeToggle")?.addEventListener("click", () => actions.toggleTheme());
	$("#sidebarToggle")?.addEventListener("click", () => {
		const sidebar = $("#sidebar");
		sidebar?.classList.toggle("hidden");
	});
	$("#railToggle")?.addEventListener("click", () => actions.toggleRail());
}

function renderTitlebarChrome() {
	const center = $("#tbCenter");
	if (center) {
		center.replaceChildren(
			el("span", { class: "crumb" }, [
				el("span", { html: icon("folder", 12) }),
				el("span", { text: store.workspace.name || "workspace" }),
			]),
			el("span", { class: "sep", text: "›" }),
			el("span", { class: "crumb", text: sessionTitle() }),
			el("span", { class: "sep", text: "·" }),
			el("span", { text: modelLabel() }),
			el("span", { class: "sep", text: "·" }),
			el("span", { text: policyLabel() }),
		);
	}
	const themeButton = $("#themeToggle");
	if (themeButton) themeButton.innerHTML = icon(store.ui.theme === "dark" ? "sun" : "moon", 15);
	const sidebarButton = $("#sidebarToggle");
	if (sidebarButton) sidebarButton.innerHTML = icon("panel-left", 15);
	const railButton = $("#railToggle");
	if (railButton) railButton.innerHTML = icon("panel-right", 15);
}

function setConnection(state) {
	connection = state;
	const pill = $("#connStatus");
	if (!pill) return;
	pill.classList.toggle("demo", state === "demo");
	pill.classList.toggle("offline", state === "offline");
	const label = state === "live" ? "已连接 pi" : state === "demo" ? "演示模式" : state === "offline" ? "连接断开" : "连接中…";
	pill.replaceChildren(el("i", { class: "dot" }), el("span", { text: label }));
	pill.title = store.binary ? `${label} · ${store.binary}` : label;
}

function openAppMenu(anchor) {
	openMenu(
		anchor,
		[
			{ label: "新建会话", icon: "plus", hint: "Ctrl N", onClick: () => void actions.newSession() },
			{ label: "文件浏览", icon: "folder", hint: "Ctrl P", onClick: () => void actions.openWorkspaceFiles() },
			"separator",
			{ label: "导出会话 HTML", icon: "download", onClick: () => void actions.exportHtml() },
			{ label: "压缩上下文", icon: "layers", onClick: () => void actions.compact() },
			"separator",
			{ label: "设置", icon: "settings", onClick: () => actions.openSettings() },
			{ label: "关于 pi web", icon: "info", onClick: () => actions.openAbout() },
			"separator",
			{ label: "重新读取 pi 状态", icon: "refresh", onClick: () => void reload() },
		],
		{ width: 240 },
	);
}

function openEditMenu(anchor) {
	openMenu(
		anchor,
		[
			{ label: "复制会话标题", icon: "copy", onClick: () => actions.copy(sessionTitle()) },
			{ label: "复制会话 ID", icon: "copy", onClick: () => actions.copy(String(store.state.sessionId ?? "")) },
			{ label: "复制工作区路径", icon: "copy", onClick: () => actions.copy(store.workspace.cwd ?? "") },
			"separator",
			{ label: "搜索当前会话", icon: "search", onClick: () => actions.openSearch() },
			{ label: "聚焦输入框", icon: "corner-down-left", hint: "Ctrl /", onClick: () => document.querySelector(".composer-input")?.focus() },
		],
		{ width: 240 },
	);
}

function openViewMenu(anchor) {
	openMenu(
		anchor,
		[
			{ label: "对话", icon: "message", checked: store.ui.tab === "chat", onClick: () => actions.setTab("chat") },
			{ label: "轨迹", icon: "chart", checked: store.ui.tab === "trace", onClick: () => actions.setTab("trace") },
			"separator",
			{ label: "侧边栏", icon: "panel-left", onClick: () => $("#sidebar")?.classList.toggle("hidden") },
			{ label: "右侧面板", icon: "panel-right", onClick: () => actions.toggleRail() },
			"separator",
			{ label: store.ui.theme === "dark" ? "切换到浅色" : "切换到深色", icon: store.ui.theme === "dark" ? "sun" : "moon", onClick: () => actions.toggleTheme() },
		],
		{ width: 230 },
	);
}

// ------------------------------------------------------------------ shortcuts

function wireShortcuts() {
	document.addEventListener("keydown", (event) => {
		const meta = event.ctrlKey || event.metaKey;
		if (!meta) return;
		const key = event.key.toLowerCase();
		if (key === "n" && !event.shiftKey) {
			event.preventDefault();
			void actions.newSession();
		} else if (key === "p" && !event.shiftKey) {
			event.preventDefault();
			void actions.openWorkspaceFiles();
		} else if (key === "`") {
			event.preventDefault();
			openRailTab("terminal");
		} else if (key === "/") {
			event.preventDefault();
			document.querySelector(".composer-input")?.focus();
		}
	});
}

// ------------------------------------------------------------------ data

async function bootstrap() {
	try {
		const payload = await api.bootstrap();
		applySnapshot(payload);
		renderAll();
	} catch (error) {
		setConnection("offline");
		toast(`无法连接本地服务：${error.message}`, "error", 6000);
	}
}

async function reload() {
	try {
		const payload = await api.refresh();
		applySnapshot(payload);
		renderAll();
		toast("已重新读取 pi 状态", "success", 1600);
	} catch (error) {
		toast(error.message, "error");
	}
}

const STATIC_RENDER = new URLSearchParams(location.search).has("static");
if (!STATIC_RENDER) connectEvents({
	onOpen: () => setConnection(store.mode === "demo" ? "demo" : "live"),
	onSnapshot: (payload) => {
		applySnapshot(payload);
		renderAll();
		setConnection(payload.mode === "demo" ? "demo" : "live");
	},
	onAgent: (record) => handleAgentEvent(record),
	onMetrics: (metrics) => {
		store.metrics = metrics;
		renderMetrics();
	},
	onNotice: (notice) => toast(notice.text, notice.level ?? "info"),
	onDisconnect: () => setConnection("offline"),
});

function handleAgentEvent(record) {
	switch (record.type) {
		case "agent_start":
			store.running = true;
			resetLive();
			store.live.startedAt = Date.now();
			store.tools.clear();
			renderComposer();
			renderTranscript();
			renderTabs();
			break;
		case "message_start": {
			const message = record.message ?? {};
			if (message.role === "user") {
				store.entries.push({
					type: "message",
					id: `local-user-${Date.now()}`,
					timestamp: new Date().toISOString(),
					message,
				});
				renderTranscript();
				renderTabs();
			} else if (message.role === "assistant") {
				resetLive();
				store.live.startedAt = Date.now();
				store.live.source = message;
				store.running = true;
				renderTranscript();
				renderComposer();
			}
			break;
		}
		case "message_update": {
			applyAssistantUpdate(record.assistantMessageEvent);
			if (record.usage) store.metrics = { ...store.metrics, runTokens: Number(record.usage.output ?? store.metrics.runTokens) };
			scheduleLiveRender();
			break;
		}
		case "message_end": {
			const message = record.message ?? {};
			if (message.role === "assistant") {
				store.entries.push({
					type: "message",
					id: `local-assistant-${Date.now()}`,
					timestamp: new Date().toISOString(),
					message,
				});
				resetLive();
				renderTranscript();
				renderTabs();
			}
			break;
		}
		case "tool_execution_start":
			registerTool(record.toolCallId, { status: "running", name: record.toolName, args: record.args, output: "" });
			scheduleLiveRender();
			break;
		case "tool_execution_update":
			registerTool(record.toolCallId, { output: resultText(record.partialResult) });
			scheduleLiveRender();
			break;
		case "tool_execution_end":
			registerTool(record.toolCallId, {
				status: "done",
				output: resultText(record.result),
				isError: Boolean(record.isError),
				durationMs: record.durationMs,
			});
			scheduleLiveRender();
			renderMetrics();
			break;
		case "turn_end":
			break;
		case "agent_end":
			break;
		case "agent_settled": {
			store.running = false;
			if (store.live.blocks.length) {
				const blocks = store.live.blocks.filter(Boolean);
				const hasText = blocks.some((block) => (block.type === "text" && block.text?.trim()) || block.type === "toolCall");
				if (hasText) {
					store.entries.push({
						type: "message",
						id: `local-aborted-${Date.now()}`,
						timestamp: new Date().toISOString(),
						message: {
							role: "assistant",
							content: blocks,
							stopReason: "aborted",
							usage: store.live.usage ?? { totalTokens: 0 },
							timestamp: Date.now(),
						},
					});
				}
				resetLive();
			}
			renderComposer();
			renderTranscript();
			break;
		}
		case "queue_update":
			store.queue = {
				steering: Array.isArray(record.steering) ? record.steering : [],
				followUp: Array.isArray(record.followUp) ? record.followUp : [],
			};
			renderComposer();
			break;
		case "compaction_start":
			toast("正在压缩上下文…", "info");
			break;
		case "compaction_end":
			toast("上下文压缩完成", "success");
			break;
		case "auto_retry_start":
			toast(`请求失败，${record.delayMs ?? 0}ms 后重试（第 ${record.attempt} 次）`, "warn");
			break;
		case "extension_error":
			toast(`扩展错误：${record.error}`, "error");
			break;
		case "session_info_changed":
			store.state = { ...store.state, sessionName: record.name ?? "" };
			renderHeader();
			renderSidebar();
			break;
		case "thinking_level_changed":
			store.state = { ...store.state, thinkingLevel: record.level };
			renderComposer();
			break;
		default:
			break;
	}
}

function resultText(result) {
	if (!result) return "";
	if (typeof result === "string") return result;
	const content = result.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((block) => (block?.type === "text" ? block.text : block?.type === "image" ? "[图片]" : ""))
			.filter(Boolean)
			.join("\n");
	}
	return "";
}
