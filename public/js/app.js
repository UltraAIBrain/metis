// Boot: wire the renderers/actions, connect SSE, translate pi events into UI state.
import { api, connectEvents } from "./api.js";
import { actions } from "./actions.js";
import { clearDraft, initChat, renderComposer, renderHeader, renderMetrics, renderTabs, renderTranscript, scheduleLiveRender, updateTabsVisibility } from "./chat.js";
import { ctx } from "./context.js";
import { handleExtensionResolved, handleExtensionUi, syncExtensionRequests } from "./extensions.js";
import { icon } from "./icons.js";
import { floatingRail, floatingSidebar, setSidebarOpen, syncSidebar } from "./panels.js";
import { hasOverlay, initOverlays, openMenu, toast } from "./overlays.js";
import { initRail, openRailTab, renderRail } from "./rail.js";
import { initSidebar, renderSidebar } from "./sidebar.js";
import {
	applyAssistantUpdate,
	applySnapshot,
	FONT_SCALES,
	registerTool,
	resetLive,
	setFontScale,
	sessionTitle,
	store,
} from "./store.js";
import { initTrace, refreshTraceBody, renderTrace } from "./trace.js";
import { $, el } from "./util.js";

let renderedEpoch;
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
ctx.render.chrome = renderTitlebarChrome;

renderAll();
wireTitlebar();
wireSidebarResize();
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
		store.ui.railOverride = true;
	} else if (rail === "start") {
		store.ui.railCollapsed = false;
		store.ui.railOverride = true;
	} else if (rail && ["files", "terminal", "info"].includes(rail)) {
		store.ui.railTabs = [rail];
		store.ui.railActive = rail;
		store.ui.railCollapsed = false;
		store.ui.railOverride = true;
	} else if (floatingRail.matches) {
		store.ui.railCollapsed = true;
	}
	document.documentElement.dataset.theme = store.ui.theme === "dark" ? "dark" : "light";
	setFontScale(store.ui.fontScale);
	syncSidebar();
	floatingSidebar.addEventListener("change", syncSidebar);
}

function renderAll() {
	if (store.ready) {
		if (renderedEpoch !== undefined && renderedEpoch !== store.epoch) {
			clearDraft();
			store.ui.tab = "chat";
		}
		renderedEpoch = store.epoch;
		if (!store.workspace.cwd) store.ui.tab = "chat";
		document.querySelector(".app").classList.toggle("choosing", !store.workspace.cwd);
	}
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
	setConnection(store.ready && connection !== "offline" ? (store.mode === "demo" ? "demo" : "live") : connection);
}

// ------------------------------------------------------------------ titlebar

function wireTitlebar() {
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
	$("#sessionSearch .search-symbol").innerHTML = icon("search", 15);
	$("#sessionSearch .search-key").textContent = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K";
	$("#sessionSearch").addEventListener("click", () => actions.openSearch());
	$("#themeToggle")?.addEventListener("click", () => actions.toggleTheme());
	$("#sidebarToggle")?.addEventListener("click", toggleSidebar);
	$("#panelShade").addEventListener("click", dismissPanel);
	$("#railToggle")?.addEventListener("click", () => actions.toggleRail());
}

function dismissPanel() {
	if (floatingRail.matches && !store.ui.railCollapsed) {
		actions.toggleRail();
		$("#railToggle").focus();
	} else if (floatingSidebar.matches && !$("#sidebar").classList.contains("hidden")) {
		setSidebarOpen(false);
		$("#sidebarToggle").focus();
	}
}

function toggleSidebar() {
	const open = $("#sidebar").classList.contains("hidden");
	if (open && floatingSidebar.matches && !store.ui.railCollapsed) actions.toggleRail();
	setSidebarOpen(open);
}

function wireSidebarResize() {
	const resizer = $("#sidebarResizer");
	const sidebar = $("#sidebar");
	if (!resizer || !sidebar) return;
	try {
		const saved = Number(localStorage.getItem("pi-web-sidebar-width"));
		if (Number.isFinite(saved) && saved >= 240) {
			document.documentElement.style.setProperty("--sidebar-width", `${Math.min(saved, 560)}px`);
		}
	} catch {}
	let startX = 0;
	let startWidth = 0;
	let width = 0;
	const onMove = (event) => {
		width = Math.min(560, Math.max(240, startWidth + event.clientX - startX));
		document.body.classList.add("sidebar-resizing");
		document.documentElement.style.setProperty("--sidebar-width", `${width}px`);
	};
	const stop = () => {
		document.removeEventListener("pointermove", onMove);
		document.removeEventListener("pointerup", stop);
		document.removeEventListener("pointercancel", stop);
		document.body.classList.remove("sidebar-resizing");
		try {
			localStorage.setItem("pi-web-sidebar-width", String(Math.round(width)));
		} catch {}
	};
	resizer.addEventListener("pointerdown", (event) => {
		startX = event.clientX;
		startWidth = sidebar.getBoundingClientRect().width;
		width = startWidth;
		document.addEventListener("pointermove", onMove);
		document.addEventListener("pointerup", stop);
		document.addEventListener("pointercancel", stop);
	});
}

function renderTitlebarChrome() {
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
			{ label: "新建会话", icon: "plus", onClick: () => void actions.newSession() },
			{ label: "文件浏览", icon: "folder", hint: "Ctrl+Shift+F", onClick: () => void actions.openWorkspaceFiles() },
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
			{ label: "聚焦输入框", icon: "corner-down-left", hint: "Ctrl+/", onClick: () => actions.focusComposer() },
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
			{ label: "侧边栏", icon: "panel-left", onClick: toggleSidebar },
			{ label: "右侧面板", icon: "panel-right", onClick: () => actions.toggleRail() },
			"separator",
			{
				label: "字体大小",
				icon: "font",
				submenu: FONT_SCALES.map((size) => ({
					label: size === 1 ? "100%（默认）" : `${Math.round(size * 100)}%`,
					checked: store.ui.fontScale === size,
					onClick: () => actions.setFontScale(size),
				})),
			},
			{ label: store.ui.theme === "dark" ? "切换到浅色" : "切换到深色", icon: store.ui.theme === "dark" ? "sun" : "moon", onClick: () => actions.toggleTheme() },
		],
		{ width: 230 },
	);
}

// ------------------------------------------------------------------ shortcuts

function wireShortcuts() {
	document.addEventListener("keydown", (event) => {
		if (event.defaultPrevented || event.isComposing || hasOverlay()) return;
		if (event.key === "Escape") return dismissPanel();
		const meta = event.ctrlKey || event.metaKey;
		if (!meta) return;
		const key = event.key.toLowerCase();
		if (event.altKey && !event.shiftKey) {
			if (key === "g") {
				event.preventDefault();
				void actions.renameSession();
			} else if (key === "f") {
				event.preventDefault();
				void actions.forkSession();
			} else if (key === "u") {
				event.preventDefault();
				actions.toggleUnreadSession();
			} else if (key === "a") {
				event.preventDefault();
				actions.toggleArchiveSession();
			}
			return;
		}
		if (event.shiftKey && !event.altKey) {
			if (key === "f") {
				event.preventDefault();
				void actions.openWorkspaceFiles();
			}
			return;
		}
		if (key === "k" && !event.altKey && !event.target.closest("#rail")) {
			event.preventDefault();
			actions.openSearch();
		} else if (key === "`") {
			event.preventDefault();
			openRailTab("terminal");
		} else if (key === "/") {
			event.preventDefault();
			actions.focusComposer();
		}
	});
}

// ------------------------------------------------------------------ data

async function bootstrap() {
	try {
		const payload = await api.bootstrap();
		if (applySnapshot(payload)) {
			renderAll();
			syncExtensionRequests(store.extensionRequests);
		}
	} catch (error) {
		setConnection("offline");
		toast(`无法连接本地服务：${error.message}`, "error", 6000);
	}
}

async function reload() {
	try {
		const payload = await api.refresh();
		if (!applySnapshot(payload)) return;
		renderAll();
		syncExtensionRequests(store.extensionRequests);
		toast("已重新读取 pi 状态", "success", 1600);
	} catch (error) {
		toast(error.message, "error");
	}
}

const STATIC_RENDER = new URLSearchParams(location.search).has("static");
if (!STATIC_RENDER) connectEvents({
	onOpen: () => setConnection(store.mode === "demo" ? "demo" : "live"),
	onSnapshot: (payload) => {
		if (!applySnapshot(payload)) return;
		renderAll();
		syncExtensionRequests(store.extensionRequests);
		setConnection(payload.mode === "demo" ? "demo" : "live");
	},
	onAgent: (record) => handleAgentEvent(record),
	onMetrics: (metrics) => {
		if (Number.isFinite(metrics?.epoch) && metrics.epoch !== store.epoch) return;
		store.metrics = metrics;
		renderMetrics();
	},
	onNotice: (notice) => toast(notice.text, notice.level ?? "info"),
	onExtensionUi: (payload) => {
		if (Number.isFinite(payload?.epoch) && payload.epoch !== store.epoch) return;
		handleExtensionUi(payload);
	},
	onExtensionResolved: (payload) => handleExtensionResolved(payload),
	onDisconnect: () => setConnection("offline"),
});

function handleAgentEvent(record) {
	if (Number.isFinite(record?.epoch) && record.epoch !== store.epoch) return;
	switch (record.type) {
		case "agent_start":
			store.running = true;
			resetLive();
			store.live.startedAt = Date.now();
			store.tools.clear();
			renderComposer();
			renderHeader();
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
			scheduleTraceRender();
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
			scheduleTraceRender();
			break;
		case "tool_execution_update":
			registerTool(record.toolCallId, { output: resultText(record.partialResult) });
			scheduleLiveRender();
			scheduleTraceRender();
			break;
		case "tool_execution_end":
			registerTool(record.toolCallId, {
				status: "done",
				output: resultText(record.result),
				isError: Boolean(record.isError),
				durationMs: record.durationMs,
			});
			scheduleLiveRender();
			scheduleTraceRender();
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
			renderHeader();
			renderTranscript();
			break;
		}
		case "queue_update":
			store.queue = {
				steering: Array.isArray(record.steering) ? record.steering : [],
				followUp: Array.isArray(record.followUp) ? record.followUp : [],
			};
			renderComposer();
			renderHeader();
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

/** The trajectory tab mirrors the live run too; throttle re-renders while tokens stream in. */
let traceRenderTimer = null;
function scheduleTraceRender() {
	if (store.ui.tab !== "trace" || traceRenderTimer) return;
	traceRenderTimer = setTimeout(() => {
		traceRenderTimer = null;
		if (store.ui.tab === "trace") refreshTraceBody();
	}, 250);
}
