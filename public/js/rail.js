// Right rail: tabbed tool dock (文件 / 终端 / 会话信息) with a "开始" panel when no tabs are open.
import { api } from "./api.js";
import { ctx } from "./context.js";
import { docPreviewMode, renderDocPreview, resetDocPreviewModes, supportsDocRender, toggleDocPreviewMode } from "./doc-preview.js";
import { icon } from "./icons.js";
import { closeFloatingSidebar, floatingRail, syncFloatingPanels } from "./panels.js";
import { copyWithToast, openMenu, toast } from "./overlays.js";
import { store } from "./store.js";
import { disposeTerminal, isTerminalBusy, mountTerminal, terminalHasHistory, terminalLabel } from "./terminal.js";
import { $, bytes, el, extension, formatPercent, formatTokens, pathKey } from "./util.js";

const TOOLS = {
	files: { label: "文件浏览", icon: "folder" },
	terminal: { label: "终端", icon: "terminal" },
	info: { label: "会话信息", icon: "chart" },
};

const PREVIEW_PREFIX = "preview:";

let dirPath = "";
let dirData = null;
let dirLoading = false;
let dirPromise = null;
let fileFilter = "";
let globalResults = null;
let searchTruncated = false;
let nextPage = null;
let searchIndex = 0;
let searchSeq = 0;
const previewState = new Map();
const treeNodes = new Map();
let railWorkspaceKey = "";
let workspaceEpoch = 0;
let railScrollObserver = null;
let lastRailTabsSig = "";
let lastRailActive = null;
let lastRailScrollLeft = 0;

// Per-session rail state: which tool tabs are open, which is active and whether the rail is collapsed.
const RAIL_STATE_KEY = "pi-web-rail-sessions-v2";
let railSessionKey = "";

function readRailStates() {
	try {
		const raw = JSON.parse(localStorage.getItem(RAIL_STATE_KEY) ?? "{}");
		return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
	} catch {
		return {};
	}
}

const railStates = readRailStates();
let desktopCollapsed = false;

function writeRailStates() {
	try {
		const keys = Object.keys(railStates);
		if (keys.length > 200) for (const key of keys.slice(0, keys.length - 200)) delete railStates[key];
		localStorage.setItem(RAIL_STATE_KEY, JSON.stringify(railStates));
	} catch {
		// storage unavailable; keep in-memory state only
	}
}

function railSessionKeyOf() {
	const id = store.state?.sessionId;
	return typeof id === "string" && id ? id : "";
}

function normalizedRailState(raw) {
	if (!raw || typeof raw !== "object") return null;
	const tabs = [...new Set((Array.isArray(raw.tabs) ? raw.tabs : []).filter((id) => isKnownTab(id)))];
	const active = typeof raw.active === "string" && tabs.includes(raw.active) ? raw.active : (tabs[0] ?? null);
	return { tabs, active, collapsed: Boolean(raw.collapsed) };
}

function captureRailState() {
	return { tabs: [...(store.ui.railTabs ?? [])], active: store.ui.railActive ?? null, collapsed: desktopCollapsed };
}

function persistRailState(key = railSessionKey) {
	if (!key) return;
	if (!floatingRail.matches) desktopCollapsed = store.ui.railCollapsed;
	railStates[key] = captureRailState();
	writeRailStates();
}

function applyRailState(state) {
	store.ui.railTabs = [...state.tabs];
	store.ui.railActive = state.active;
	desktopCollapsed = state.collapsed;
	store.ui.railCollapsed = floatingRail.matches || desktopCollapsed;
}

/** Save the outgoing session's rail layout and restore the incoming session's own one. */
function syncSessionRail() {
	const key = railSessionKeyOf();
	if (!key || key === railSessionKey) return;
	const previousKey = railSessionKey;
	if (previousKey) persistRailState(previousKey);
	railSessionKey = key;

	const fromUrl = Boolean(store.ui.railOverride);
	if (fromUrl) store.ui.railOverride = false;
	const saved = fromUrl ? null : normalizedRailState(railStates[key]);
	if (saved) {
		applyRailState(saved);
		return;
	}
	if (fromUrl) {
		desktopCollapsed = Boolean(railStates[key]?.collapsed);
		persistRailState(key);
		return;
	}
	// A session that has never had its rail touched starts with the empty "开始" panel.
	applyRailState({ tabs: [], active: null, collapsed: false });
	persistRailState(key);
}

/** Files, previews and search belong to one workspace; drop them when the active workspace changes. */
function maybeResetWorkspace() {
	const key = pathKey(store.workspace.cwd);
	if (railWorkspaceKey === key) return;
	const initial = railWorkspaceKey === "";
	railWorkspaceKey = key;
	workspaceEpoch += 1;
	dirPath = "";
	dirData = null;
	dirLoading = false;
	dirPromise = null;
	fileFilter = "";
	globalResults = null;
	searchTruncated = false;
	searchIndex = 0;
	searchSeq += 1;
	previewState.clear();
	resetDocPreviewModes();
	treeNodes.clear();
	// A terminal that never ran a command should start in the new workspace; one with history keeps its shell.
	if (!initial && !terminalHasHistory()) disposeTerminal();
}

export function initRail() {
	ctx.render.rail = renderRail;
	floatingRail.addEventListener("change", () => {
		store.ui.railCollapsed = floatingRail.matches || desktopCollapsed;
		renderRail();
	});
	renderRail();
}

// ------------------------------------------------------------------ tab state

function previewTabId(path) {
	return `${PREVIEW_PREFIX}${path}`;
}

function isPreviewTab(id) {
	return typeof id === "string" && id.startsWith(PREVIEW_PREFIX);
}

function previewPathOf(id) {
	return id.slice(PREVIEW_PREFIX.length);
}

function isKnownTab(id) {
	return Boolean(TOOLS[id]) || isPreviewTab(id);
}

function baseName(path) {
	return String(path).split("/").filter(Boolean).pop() ?? path;
}

function tabMeta(id) {
	if (isPreviewTab(id)) {
		const path = previewPathOf(id);
		return { label: baseName(path), title: path };
	}
	const meta = TOOLS[id];
	if (!meta) return { label: id, icon: "file", title: id };
	const label = id === "terminal" ? terminalLabel() : meta.label;
	return { label, icon: meta.icon, title: label };
}

/** Open (or focus) a tool tab in the right rail. */
export function openRailTab(id) {
	if (!store.workspace.cwd) return toast("请先选择工作区", "info");
	if (!isKnownTab(id)) return;
	if (!Array.isArray(store.ui.railTabs)) store.ui.railTabs = [];
	if (!store.ui.railTabs.includes(id)) store.ui.railTabs.push(id);
	store.ui.railActive = id;
	store.ui.railCollapsed = false;
	persistRailState();
	renderRail();
	if (id === "files" && !dirData && !dirLoading) void loadDir(dirPath);
	if (id === "terminal") setTimeout(() => $("#termInput")?.focus(), 30);
}

/** Open a file preview in its own rail tab (reuses the tab if already open). */
export function openPreviewTab(path) {
	openRailTab(previewTabId(path));
}

function afterActivate(id) {
	if (id === "files" && !dirData && !dirLoading) void loadDir(dirPath);
	if (id === "terminal") setTimeout(() => $("#termInput")?.focus(), 30);
}

export function closeRailTab(id) {
	const tabs = store.ui.railTabs ?? [];
	const index = tabs.indexOf(id);
	if (index < 0) return;
	tabs.splice(index, 1);
	if (isPreviewTab(id)) previewState.delete(previewPathOf(id));
	if (id === "terminal") disposeTerminal();
	if (store.ui.railActive === id) {
		store.ui.railActive = tabs[index] ?? tabs[index - 1] ?? null;
	}
	persistRailState();
	renderRail();
	afterActivate(store.ui.railActive);
}

function activateTab(id) {
	if (!isKnownTab(id) || store.ui.railActive === id) return;
	store.ui.railActive = id;
	persistRailState();
	renderRail();
	afterActivate(id);
}

export function toggleRail() {
	store.ui.railCollapsed = !store.ui.railCollapsed;
	persistRailState();
	renderRail();
}

function openAddMenu(anchor) {
	const tabs = store.ui.railTabs ?? [];
	openMenu(
		anchor,
		[
			{ label: "文件浏览", icon: "folder", hint: "Ctrl+Shift+F", checked: tabs.includes("files"), onClick: () => void openWorkspaceFiles() },
			{ label: "终端", icon: "terminal", hint: "Ctrl+`", onClick: () => openRailTab("terminal") },
			{ label: "会话信息", icon: "chart", checked: tabs.includes("info"), onClick: () => openRailTab("info") },
			"separator",
			{ label: "更多工具…", icon: "grid", onClick: () => ctx.actions.openMoreTools() },
		],
		{ align: "right", width: 230 },
	);
}

// ------------------------------------------------------------------ render

export function renderRail() {
	const root = $("#rail");
	if (!root) return;
	if (store.ready && !store.workspace.cwd) {
		maybeResetWorkspace();
		store.ui.railCollapsed = true;
		$("#railToggle").setAttribute("aria-expanded", "false");
		root.replaceChildren();
		syncFloatingPanels();
		return;
	}
	syncSessionRail();
	maybeResetWorkspace();
	root.classList.toggle("collapsed", store.ui.railCollapsed);
	$("#railToggle").setAttribute("aria-expanded", String(!store.ui.railCollapsed));
	if (!store.ui.railCollapsed) closeFloatingSidebar();
	syncFloatingPanels();
	if (store.ui.railCollapsed) {
		railScrollObserver?.disconnect();
		railScrollObserver = null;
		lastRailTabsSig = "";
		lastRailActive = null;
		lastRailScrollLeft = 0;
		root.replaceChildren();
		return;
	}
	const tabs = store.ui.railTabs ?? [];
	const active = tabs.length ? store.ui.railActive : null;
	if (!active) {
		root.replaceChildren(
			el("div", { class: "rail-head rail-head-start" }, [
				el("div", { class: "rail-title" }, [el("span", { class: "rail-title-icon", html: icon("grid", 16) }), el("span", { text: "工作区工具" })]),
				el("button", { class: "icon-btn", type: "button", title: "收起面板", html: icon("panel-right", 15), onclick: () => toggleRail() }),
			]),
			renderStart(),
		);
		return;
	}

	const tabBar = el(
		"div",
		{ class: "rail-tabs", role: "tablist" },
		tabs.map((id) => {
			const meta = tabMeta(id);
			const label = meta.label;
			const selected = id === active;
			const tab = el(
				"div",
				{
					class: `rail-tab${selected ? " active" : ""}${id === "terminal" && isTerminalBusy() ? " running" : ""}${isPreviewTab(id) ? " preview" : ""}`,
					role: "tab",
					tabindex: "0",
					title: meta.title,
					"aria-selected": selected ? "true" : "false",
					dataset: { tab: id },
					onclick: () => activateTab(id),
					onkeydown: (event) => {
						if (event.key === "Enter" || event.key === " ") {
							event.preventDefault();
							activateTab(id);
						}
					},
				},
				[
					isPreviewTab(id)
						? el("span", { class: "rail-tab-icon rail-tab-file" }, [fileTypeIcon(previewPathOf(id), 15)])
						: el("span", { class: "rail-tab-icon", html: icon(meta.icon, 13) }),
					el("span", { class: "rail-tab-label", text: label }),
					el("button", {
						class: "rail-tab-close",
						type: "button",
						title: `关闭${label}`,
						"aria-label": `关闭${label}`,
						html: icon("x", 11),
						// Keep Enter / Space on the close button from also triggering the tab's own handler.
						onkeydown: (event) => event.stopPropagation(),
						onclick: (event) => {
							event.stopPropagation();
							closeRailTab(id);
						},
					}),
				],
			);
			return tab;
		}),
	);

	const tabsSig = tabs.join("\u0000");
	const shouldRevealActive = tabsSig !== lastRailTabsSig || active !== lastRailActive;
	lastRailTabsSig = tabsSig;
	lastRailActive = active;
	const prevButton = el("button", {
		class: "rail-scroll-btn prev hidden",
		type: "button",
		title: "向左滚动标签",
		"aria-label": "向左滚动标签",
		html: icon("chevron-left", 13),
	});
	const nextButton = el("button", {
		class: "rail-scroll-btn next hidden",
		type: "button",
		title: "向右滚动标签",
		"aria-label": "向右滚动标签",
		html: icon("chevron-right", 13),
	});
	const tabsWrap = el("div", { class: "rail-tabs-wrap" }, [prevButton, tabBar, nextButton]);
	const scrollTabs = (direction) => {
		const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
		tabBar.scrollBy({ left: direction * Math.max(140, Math.round(tabBar.clientWidth * 0.7)), behavior: reduce ? "auto" : "smooth" });
	};
	prevButton.addEventListener("click", () => scrollTabs(-1));
	nextButton.addEventListener("click", () => scrollTabs(1));
	const updateScrollButtons = () => updateRailScrollButtons(tabBar, tabsWrap, prevButton, nextButton);

	const header = el("div", { class: "rail-head rail-head-tabs" }, [
		tabsWrap,
		el("button", { class: "rail-tab-add", type: "button", title: "打开工具", "aria-label": "打开工具", html: icon("plus", 13), onclick: (event) => openAddMenu(event.currentTarget) }),
		el("button", { class: "icon-btn", type: "button", title: "收起面板", html: icon("panel-right", 15), onclick: () => toggleRail() }),
	]);

	let body;
	if (active === "files") {
		body = renderFiles();
		if (!dirData && !dirLoading) void loadDir(dirPath);
	} else if (active === "terminal") {
		body = mountTerminal();
	} else if (isPreviewTab(active)) {
		const path = previewPathOf(active);
		body = renderPreview(path);
		if (!previewState.has(path)) void loadPreview(path);
	} else {
		body = renderInfo();
	}
	const focus = active === "files" ? captureSearchFocus() : null;
	const activeNode = document.activeElement;
	const termFocus = active === "terminal" && activeNode?.id === "termInput" ? { start: activeNode.selectionStart, end: activeNode.selectionEnd } : null;
	const termScroll = active === "terminal" ? body?.querySelector?.(".term")?.scrollTop ?? null : null;
	const previousScrollLeft = root.querySelector(".rail-tabs")?.scrollLeft ?? lastRailScrollLeft;
	root.replaceChildren(header, body);
	tabBar.addEventListener("scroll", updateScrollButtons, { passive: true });
	railScrollObserver?.disconnect();
	railScrollObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateScrollButtons);
	if (railScrollObserver) {
		railScrollObserver.observe(tabBar);
		for (const tab of tabBar.children) railScrollObserver.observe(tab);
	}
	updateScrollButtons();
	if (shouldRevealActive) {
		revealActiveRailTab(tabBar);
		updateScrollButtons();
		// Padding for the arrow buttons lands one frame later; align once layout settles.
		requestAnimationFrame(() => {
			if (!tabBar.isConnected) return;
			revealActiveRailTab(tabBar);
			updateScrollButtons();
		});
	} else {
		// Restore after the overflow class is set, otherwise the browser clamps to the unpadded range.
		tabBar.scrollLeft = previousScrollLeft;
		updateScrollButtons();
	}
	requestAnimationFrame(updateScrollButtons);
	if (focus) restoreSearchFocus(focus);
	if (termFocus) {
		const input = $("#termInput");
		if (input) {
			input.focus();
			try {
				input.setSelectionRange(termFocus.start ?? input.value.length, termFocus.end ?? input.value.length);
			} catch {
				// ignore selection errors
			}
		}
	}
	if (active === "terminal" && termScroll !== null) {
		const termEl = body?.querySelector?.(".term");
		if (termEl) termEl.scrollTop = termScroll;
	}
}

/** Show both arrow buttons once the tab strip overflows, disabling one at each end. */
function updateRailScrollButtons(bar, wrap, prev, next) {
	const overflow = bar.scrollWidth - bar.clientWidth > 1;
	prev.classList.toggle("hidden", !overflow);
	next.classList.toggle("hidden", !overflow);
	wrap.classList.toggle("is-scrollable", overflow);
	const max = Math.max(0, bar.scrollWidth - bar.clientWidth);
	const canLeft = overflow && bar.scrollLeft > 1;
	const canRight = overflow && max - bar.scrollLeft > 1;
	prev.disabled = !canLeft;
	next.disabled = !canRight;
	wrap.classList.toggle("can-left", canLeft);
	wrap.classList.toggle("can-right", canRight);
	lastRailScrollLeft = bar.scrollLeft;
}

/** Bring the active tab into the visible strip, leaving room for the arrow overlay. */
function revealActiveRailTab(bar) {
	const tab = bar.querySelector(".rail-tab.active");
	if (!tab || bar.scrollWidth - bar.clientWidth <= 1) return;
	if (tab === bar.lastElementChild) {
		bar.scrollLeft = bar.scrollWidth - bar.clientWidth;
		return;
	}
	const tabRect = tab.getBoundingClientRect();
	const barRect = bar.getBoundingClientRect();
	const pad = 24;
	if (tabRect.left < barRect.left + pad) bar.scrollLeft -= barRect.left + pad - tabRect.left;
	else if (tabRect.right > barRect.right - pad) bar.scrollLeft += tabRect.right - (barRect.right - pad);
}

function captureSearchFocus() {
	const active = document.activeElement;
	if (active?.id !== "fileSearchInput") return null;
	return { start: active.selectionStart, end: active.selectionEnd };
}

function restoreSearchFocus(state) {
	const input = $("#fileSearchInput");
	if (!input || document.activeElement === input) return;
	input.focus();
	try {
		input.setSelectionRange(state.start ?? input.value.length, state.end ?? input.value.length);
	} catch {
		// input types without selection support
	}
}

// ------------------------------------------------------------------ start panel

function renderStart() {
	const { cwd, name } = store.workspace;
	const cards = [
		{ icon: "folder-open", cls: "browse", title: "工作区文件", desc: "浏览、搜索和引用文件", kbd: "Ctrl+Shift+F", act: () => void openWorkspaceFiles() },
		{ icon: "terminal", cls: "terminal", title: "新建终端", desc: "在持久终端中运行命令", kbd: "Ctrl+`", act: () => openRailTab("terminal") },
		{ icon: "chart", cls: "info", title: "会话信息", desc: "统计、导出、压缩与重命名", kbd: "", act: () => openRailTab("info") },
		{ icon: "grid", cls: "tools", title: "更多工具", desc: "技能指令、插件与设置", kbd: "", act: () => ctx.actions.openMoreTools() },
	];

	return el("div", { class: "rail-body rail-body-start" }, [
		cwd ? el("div", { class: "quick-workspace" }, [
			el("strong", { text: name, title: name }),
			el("span", { title: cwd }, cwd.split(/(?<=[\\/])/).flatMap((part) => [part, el("wbr")])),
			el("button", {
				class: "icon-btn", type: "button", title: "复制工作区路径", html: icon("copy", 15),
				onclick: () => copyWithToast(cwd, "工作区路径已复制"),
			}),
		]) : null,
		el(
			"div",
			{ class: "quick-list" },
			cards.map((card) =>
				el("button", { class: "quick-card", type: "button", onclick: card.act }, [
					el("span", { class: `quick-tile ${card.cls}`, html: icon(card.icon, 19) }),
					el("span", { class: "quick-text" }, [el("b", { text: card.title }), el("small", { text: card.desc })]),
					card.kbd ? el("span", { class: "quick-kbd", text: card.kbd }) : null,
				]),
			),
		),
	]);
}

function infoRow(key, value, sub, copyable = false) {
	return el("div", { class: "info-row" }, [
		el("span", { class: "k", text: key }),
		el("span", { class: "v", text: sub ? `${value} · ${sub}` : value, title: value }),
		copyable
			? el("button", {
					class: "copy-mini",
					type: "button",
					title: "复制路径",
					html: icon("copy", 12),
					onclick: () => copyWithToast(value, "路径已复制"),
				})
			: null,
	]);
}

// ------------------------------------------------------------------ path helpers

function displayPath(rel) {
	const base = String(store.workspace.cwd || "").replace(/[\\/]+$/, "");
	if (!rel) return base || "/";
	const sep = base.includes("\\") ? "\\" : "/";
	return `${base}${sep}${String(rel).split("/").join(sep)}`;
}

function parentPath() {
	const parts = (dirPath || "").split("/").filter(Boolean);
	parts.pop();
	return parts.join("/");
}

// ------------------------------------------------------------------ files tab

function getTreeNode(path) {
	let node = treeNodes.get(path);
	if (!node) {
		node = { expanded: false, status: "idle", entries: [], error: "" };
		treeNodes.set(path, node);
	}
	return node;
}

function loadDir(path) {
	const gen = workspaceEpoch;
	dirLoading = true;
	dirPromise = (async () => {
		try {
			const result = await api.files(path || "");
			if (gen !== workspaceEpoch) return;
			dirData = result;
			dirPath = result.path === "." ? "" : result.path;
			treeNodes.clear();
			fileFilter = "";
			globalResults = null;
			searchTruncated = false;
			searchIndex = 0;
			searchSeq += 1;
			renderRail();
		} catch (error) {
			if (gen === workspaceEpoch) toast(`读取目录失败：${error.message}`, "error");
		} finally {
			if (gen === workspaceEpoch) {
				dirLoading = false;
				dirPromise = null;
			}
		}
	})();
	return dirPromise;
}

function fetchChildren(path, node) {
	node.status = "loading";
	node.error = "";
	return api
		.files(path)
		.then((result) => {
			node.status = "ready";
			node.entries = Array.isArray(result.entries) ? result.entries : [];
		})
		.catch((error) => {
			node.status = "error";
			node.entries = [];
			node.error = error.message || String(error);
		});
}

async function toggleFolder(entry) {
	const node = getTreeNode(entry.path);
	node.expanded = !node.expanded;
	if (!node.expanded || node.status === "ready" || node.status === "loading") {
		renderFileList();
		return;
	}
	const pending = fetchChildren(entry.path, node);
	renderFileList();
	await pending;
	renderFileList();
}

async function refreshTree() {
	const expanded = [...treeNodes.entries()].filter(([, node]) => node.expanded).map(([path]) => path);
	await loadDir(dirPath);
	if (!expanded.length) return;
	await Promise.all(
		expanded.map((path) => {
			const node = getTreeNode(path);
			node.expanded = true;
			return fetchChildren(path, node);
		}),
	);
	if ($("#fileList")) renderFileList();
}

const runSearch = debounceLocal(async () => {
	const query = fileFilter.trim();
	if (!query) return;
	const seq = ++searchSeq;
	try {
		const result = await api.searchFiles(query);
		if (seq !== searchSeq) return;
		globalResults = result.files ?? [];
		searchTruncated = Boolean(result.truncated);
		nextPage = result.next;
		searchIndex = 0;
		renderFileList();
	} catch (error) {
		if (seq !== searchSeq) return;
		globalResults = [];
		searchTruncated = false;
		renderFileList();
		toast(`搜索失败：${error.message}`, "error");
	}
}, 140);

function renderFiles() {
	const body = el("div", { class: "rail-body rail-body-files" });
	const absolute = displayPath(dirPath);

	body.append(
		el("div", { class: "path-bar" }, [
			el("button", {
				class: "path-text",
				type: "button",
				title: `${absolute}\n点击复制路径`,
				text: absolute,
				onclick: () => copyWithToast(absolute, "路径已复制"),
			}),
			el("button", {
				class: "icon-btn",
				type: "button",
				title: "刷新目录",
				html: icon("refresh", 14),
				onclick: () => void refreshTree(),
			}),
		]),
	);

	const input = el("input", {
		id: "fileSearchInput",
		type: "text",
		placeholder: "搜索工作区文件，Enter 引用",
		value: fileFilter,
		autocomplete: "off",
		spellcheck: false,
		"aria-label": "搜索工作区文件",
		oninput: (event) => {
			fileFilter = event.target.value;
			searchIndex = 0;
			globalResults = null;
			searchTruncated = false;
			if (fileFilter.trim().length >= 1) {
				renderFileList();
				void runSearch();
			} else {
				searchSeq += 1;
				renderFileList();
			}
			syncSearchClear(input);
		},
		onkeydown: (event) => {
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				if (!globalResults?.length) return;
				event.preventDefault();
				const delta = event.key === "ArrowDown" ? 1 : -1;
				searchIndex = (searchIndex + delta + globalResults.length) % globalResults.length;
				renderFileList();
			} else if (event.key === "Enter") {
				const item = globalResults?.[searchIndex];
				if (!item) return;
				event.preventDefault();
				ctx.actions.insertText(`@${item.path} `);
			} else if (event.key === "Escape") {
				if (!fileFilter) return;
				event.preventDefault();
				event.stopPropagation();
				fileFilter = "";
				globalResults = null;
				searchTruncated = false;
				searchIndex = 0;
				searchSeq += 1;
				input.value = "";
				renderFileList();
				syncSearchClear(input);
			}
		},
	});

	body.append(
		el("div", { class: "file-toolbar" }, [
			el("div", { class: `mini-search${fileFilter ? " has-value" : ""}` }, [
				el("span", { html: icon("search", 13) }),
				input,
				el("button", {
					class: "search-clear",
					type: "button",
					title: "清空搜索",
					"aria-label": "清空搜索",
					hidden: !fileFilter,
					html: icon("x", 11),
					onclick: () => {
						fileFilter = "";
						globalResults = null;
						searchTruncated = false;
						searchIndex = 0;
						searchSeq += 1;
						input.value = "";
						renderFileList();
						syncSearchClear(input);
						input.focus();
					},
				}),
			]),
			el("button", {
				class: "icon-btn",
				type: "button",
				title: "上一级",
				disabled: !dirPath,
				html: icon("arrow-up", 14),
				onclick: () => void loadDir(parentPath()),
			}),
		]),
	);

	if (dirLoading && !dirData) {
		body.append(el("div", { class: "rail-empty", text: "加载中…" }));
		return body;
	}

	const list = el("div", { class: "file-list", id: "fileList" });
	list.append(...currentRows());
	body.append(list);
	return body;
}

function syncSearchClear(input) {
	const field = input?.closest?.(".mini-search");
	if (!field) return;
	const has = Boolean(fileFilter);
	field.classList.toggle("has-value", has);
	const clear = field.querySelector(".search-clear");
	if (clear) clear.hidden = !has;
}

function renderFileList() {
	const list = $("#fileList");
	if (!list) return;
	const active = document.activeElement;
	const focusPath = active?.classList?.contains("file-row") && list.contains(active) ? active.dataset.path : null;
	const scroller = list.closest(".rail-body");
	const scrollTop = scroller?.scrollTop ?? 0;
	list.replaceChildren(...currentRows());
	if (scroller) scroller.scrollTop = scrollTop;
	if (focusPath) {
		const next = [...list.querySelectorAll(".file-row")].find((row) => row.dataset.path === focusPath);
		next?.focus({ preventScroll: true });
	}
	const activeRow = list.querySelector(".file-row.active");
	activeRow?.scrollIntoView({ block: "nearest" });
}

function fileTypeInfo(name) {
	const lower = String(name ?? "").toLowerCase();
	const base = lower.split("/").pop() ?? lower;
	const ext = extension(lower);
	if (base === ".gitignore" || base === ".gitattributes" || base === ".gitmodules") return { icon: "git-branch", tone: "git" };
	if (base === ".env" || base.startsWith(".env.") || base === ".npmrc" || base === ".editorconfig") return { icon: "settings", tone: "config" };
	switch (ext) {
		case "js":
		case "mjs":
		case "cjs":
		case "jsx":
			return { label: "JS", tone: "js" };
		case "ts":
		case "tsx":
		case "mts":
		case "cts":
			return { label: "TS", tone: "ts" };
		case "json":
		case "jsonc":
			return { label: "{}", tone: "json" };
		case "html":
		case "htm":
		case "xml":
		case "vue":
		case "svelte":
			return { label: "<>", tone: "html" };
		case "md":
		case "mdx":
		case "markdown":
			return { label: "MD", tone: "md" };
		case "css":
		case "scss":
		case "sass":
		case "less":
			return { label: "#", tone: "css" };
		case "py":
		case "pyw":
			return { label: "PY", tone: "py" };
		case "sh":
		case "bash":
		case "zsh":
		case "fish":
		case "ps1":
		case "bat":
		case "cmd":
			return { icon: "terminal", tone: "shell" };
		case "png":
		case "jpg":
		case "jpeg":
		case "gif":
		case "webp":
		case "ico":
		case "bmp":
		case "svg":
			return { icon: "image", tone: "image" };
		case "yml":
		case "yaml":
		case "toml":
		case "ini":
		case "conf":
		case "cfg":
		case "lock":
			return { icon: "settings", tone: "config" };
		default:
			return { icon: "file", tone: "file" };
	}
}

function fileTypeIcon(name, size = 15) {
	const info = fileTypeInfo(name);
	if (info.label) return el("span", { class: `file-ft file-ft-text ft-${info.tone}`, text: info.label, "aria-hidden": "true" });
	return el("span", { class: `file-ft ft-${info.tone}`, html: icon(info.icon, size), "aria-hidden": "true" });
}

function quoteButton(entry) {
	return el("button", {
		class: "file-quote",
		type: "button",
		title: "插入 @引用",
		"aria-label": `插入 ${entry.path} 的引用`,
		text: "@",
		onclick: (event) => {
			event.stopPropagation();
			ctx.actions.insertText(`@${entry.path} `);
		},
		onkeydown: (event) => event.stopPropagation(),
	});
}

function treeRow(entry) {
	const name = entry.name ?? entry.path?.split("/").at(-1) ?? "";
	if (entry.dir) {
		const node = treeNodes.get(entry.path);
		const expanded = Boolean(node?.expanded);
		const loading = expanded && node?.status === "loading";
		return el(
			"div",
			{
				class: `file-row dir${expanded ? " expanded" : ""}${loading ? " loading" : ""}`,
				role: "button",
				tabindex: "0",
				"aria-expanded": expanded ? "true" : "false",
				dataset: { path: entry.path, kind: "dir" },
				title: `${entry.path}\n单击展开 / 收起，双击进入目录`,
				onclick: (event) => {
					if (event.detail > 1) return;
					void toggleFolder(entry);
				},
				ondblclick: (event) => {
					event.preventDefault();
					void loadDir(entry.path);
				},
				onkeydown: (event) => {
					if (event.key === "Enter" || event.key === " ") {
						event.preventDefault();
						void toggleFolder(entry);
					}
				},
			},
			[
				el("span", { class: "file-chevron", html: icon("chevron-right", 11) }),
				el("span", { class: "file-folder", html: icon(expanded ? "folder-open" : "folder", 16) }),
				el("span", { class: "name", text: name, title: name }),
				quoteButton(entry),
			],
		);
	}
	return el(
		"div",
		{
			class: "file-row file",
			role: "button",
			tabindex: "0",
			dataset: { path: entry.path, kind: "file" },
			title: `${entry.path}${entry.size ? ` · ${bytes(entry.size)}` : ""}`,
			onclick: () => openPreviewTab(entry.path),
			onkeydown: (event) => {
				if (event.key === "Enter" || event.key === " ") {
					event.preventDefault();
					openPreviewTab(entry.path);
				}
			},
		},
		[
			el("span", { class: "file-dot" }),
			fileTypeIcon(name),
			el("span", { class: "name", text: name, title: name }),
			quoteButton(entry),
		],
	);
}

function renderTree(entries) {
	const nodes = [];
	for (const entry of entries) {
		nodes.push(treeRow(entry));
		if (!entry.dir) continue;
		const node = treeNodes.get(entry.path);
		if (!node?.expanded) continue;
		const children = el("div", { class: "file-children", role: "group" });
		if (node.status === "loading" || node.status === "idle") {
			children.append(el("div", { class: "tree-note", text: "加载中…" }));
		} else if (node.status === "error") {
			children.append(el("div", { class: "tree-note error", text: `读取失败：${node.error}` }));
		} else if (!node.entries.length) {
			children.append(el("div", { class: "tree-note", text: "空文件夹" }));
		} else {
			children.append(...renderTree(node.entries));
		}
		nodes.push(children);
	}
	return nodes;
}

function searchRow(entry, active) {
	const path = entry.path ?? entry.name ?? "";
	const name = entry.name ?? baseName(path);
	const isDir = Boolean(entry.dir);
	return el(
		"div",
		{
			class: `file-row ${isDir ? "result-dir" : "file"} result${active ? " active" : ""}`,
			role: "button",
			tabindex: "0",
			"aria-selected": active ? "true" : null,
			dataset: { path },
			title: isDir ? `进入 ${path}` : `${path}${entry.size ? ` · ${bytes(entry.size)}` : ""}`,
			onclick: () => (isDir ? void loadDir(path) : openPreviewTab(path)),
			onkeydown: (event) => {
				if (event.key === "Enter" || event.key === " ") {
					event.preventDefault();
					if (isDir) void loadDir(path);
					else openPreviewTab(path);
				}
			},
		},
		[
			el("span", { class: "file-dot" }),
			isDir ? el("span", { class: "file-folder", html: icon("folder", 16) }) : fileTypeIcon(name),
			el("span", { class: "name", text: path, title: path }),
			quoteButton(entry),
		],
	);
}

function currentRows() {
	const query = fileFilter.trim();
	if (query) {
		if (!globalResults) return [el("div", { class: "rail-empty", text: "搜索中…" })];
		if (!globalResults.length) return [el("div", { class: "rail-empty", text: `没有匹配“${query}”的文件` })];
		const rows = globalResults.map((entry, index) => searchRow(entry, index === searchIndex));
		if (nextPage) rows.push(el("button", {
			type: "button", class: "trace-more", text: "加载更多文件",
			onclick: async event => {
				const seq = searchSeq;
				const button = event.currentTarget;
				button.disabled = true;
				try {
					const result = await api.searchFiles(query, nextPage);
					if (seq !== searchSeq || fileFilter.trim() !== query) return;
					globalResults.push(...result.files);
					nextPage = result.next;
					renderFileList();
				} catch (error) { toast(error.message, "error"); }
				finally { button.disabled = false; }
			},
		}));
		if (searchTruncated) {
			rows.push(
				el("div", {
					class: "rail-note",
					text: "部分目录无法读取，搜索结果可能不完整。",
				}),
			);
		}
		return rows;
	}
	const entries = dirData?.entries ?? [];
	if (!entries.length) return [el("div", { class: "rail-empty", text: "这里是空的" })];
	return renderTree(entries);
}

// ------------------------------------------------------------------ file preview tab

async function loadPreview(path, force = false) {
	const existing = previewState.get(path);
	if (existing && existing.status === "loading" && !force) return;
	if (existing && existing.status === "ready" && !force) return;
	const gen = workspaceEpoch;
	previewState.set(path, { status: "loading" });
	const id = previewTabId(path);
	if (store.ui.railActive === id && !store.ui.railCollapsed) renderRail();
	try {
		const result = await api.fileContent(path);
		if (gen !== workspaceEpoch) return;
		previewState.set(path, { status: "ready", text: result.text, size: result.size, lines: result.text.split("\n").length });
	} catch (error) {
		if (gen !== workspaceEpoch) return;
		previewState.set(path, { status: "error", error: error.message });
	}
	if (gen !== workspaceEpoch) return;
	if (store.ui.railActive === id && !store.ui.railCollapsed) renderRail();
}

function renderPreview(path) {
	const body = el("div", { class: "rail-body rail-body-preview" });
	const absolute = displayPath(path);
	const state = previewState.get(path);

	body.append(
		el("div", { class: "path-bar" }, [
			el("span", { class: "preview-path-icon" }, [fileTypeIcon(path, 17)]),
			el("button", {
				class: "path-text",
				type: "button",
				title: `${absolute}\n点击复制路径`,
				text: path,
				onclick: () => copyWithToast(absolute, "路径已复制"),
			}),
			el("button", {
				class: "icon-btn",
				type: "button",
				title: "重新读取文件",
				html: icon("refresh", 14),
				onclick: () => void loadPreview(path, true),
			}),
		]),
	);

	if (!state || state.status === "loading") {
		body.append(
			el("div", { class: "rail-empty" }, [
				el("span", { class: "preview-state-icon" }, [fileTypeIcon(path, 18)]),
				el("span", { text: "正在读取文件…" }),
			]),
		);
		return body;
	}
	if (state.status === "error") {
		body.append(
			el("div", { class: "rail-empty preview-error" }, [
				el("span", { class: "preview-state-icon error", html: icon("alert", 18), "aria-hidden": "true" }),
				el("span", { text: state.error }),
			]),
		);
		return body;
	}

	const renderable = supportsDocRender(path);
	const mode = docPreviewMode(path);
	const actions = el("div", { class: "preview-actions" }, [
		renderable
			? el(
					"button",
					{
						class: "preview-btn",
						type: "button",
						title: mode === "rendered" ? "查看源码" : "查看渲染效果",
						onclick: () => {
							toggleDocPreviewMode(path);
							renderRail();
						},
					},
					[
						el("span", { class: "preview-btn-icon", html: icon(mode === "rendered" ? "code" : "eye", 12), "aria-hidden": "true" }),
						el("span", { text: mode === "rendered" ? "源码" : "预览" }),
					],
				)
			: null,
		el("button", { class: "preview-btn", type: "button", onclick: () => copyWithToast(absolute, "路径已复制") }, [
			el("span", { class: "preview-btn-icon", html: icon("copy", 12), "aria-hidden": "true" }),
			el("span", { text: "复制路径" }),
		]),
		el("button", { class: "preview-btn primary", type: "button", title: "将文件引用插入输入框", onclick: () => ctx.actions.insertText(`@${path} `) }, [
			el("span", { class: "preview-btn-icon", html: icon("corner-down-left", 12), "aria-hidden": "true" }),
			el("span", { text: "插入引用" }),
		]),
	]);
	const toolbar = el("div", { class: "preview-toolbar" }, [
		el("span", { class: "preview-meta", text: `${bytes(state.size)} · ${state.lines} 行` }),
		actions,
	]);
	body.append(toolbar, renderDocPreview(path, state.text, renderable ? mode : "source"));
	return body;
}

// ------------------------------------------------------------------ info tab

const profileLabels = { lite: "轻量", standard: "标准", performance: "性能" };
let latestResources;
let resourceTimer;
let checkingResources = false;
let checkedAt = 0;

function showResources(panel, stats) {
	if (!stats) return;
	const capacity = n => n == null ? "—" : n >= 2 ** 30 ? (n / 2 ** 30).toFixed(1) + " GiB" : Math.round(n / 2 ** 20) + " MiB";
	panel.replaceChildren(
		infoRow("运行模式", profileLabels[stats.mode], stats.requested === "auto" ? "自动识别" : "手动指定"),
		infoRow("主机 CPU", stats.cpuPercent == null ? "采样中…" : stats.cpuPercent + "%", "配额 " + Number(stats.cores.toFixed(2)) + " 核"),
		infoRow("可用内存", capacity(stats.free) + " / " + capacity(stats.memory)),
		infoRow("剩余磁盘", capacity(stats.diskFree)),
		infoRow("进程额度", "并行 " + stats.workerCount + "/" + stats.workers + " · 终端 " + stats.terminalCount + "/" + stats.terminals),
	);
	if (stats.lowMemory) panel.append(el("div", { class: "rail-note", text: "内存不足，已暂停新建并行会话和终端。" }));
}

async function pollResources() {
	clearTimeout(resourceTimer);
	if (checkingResources || !$("#serverResources") || store.ui.railCollapsed) return;
	const remaining = 5000 - (Date.now() - checkedAt);
	if (document.hidden || remaining > 0) {
		resourceTimer = setTimeout(pollResources, document.hidden ? 5000 : remaining);
		return;
	}
	checkingResources = true;
	checkedAt = Date.now();
	try {
		latestResources = await api.resources();
		const panel = $("#serverResources");
		if (panel) showResources(panel, latestResources);
	} catch {
		const panel = $("#serverResources");
		if (panel) panel.textContent = "暂时无法获取服务器状态";
	} finally {
		checkingResources = false;
		resourceTimer = setTimeout(pollResources, 5000);
	}
}

function renderInfo() {
	const panel = el("div", { class: "info-card", id: "serverResources", text: "读取中…" });
	showResources(panel, latestResources);
	queueMicrotask(pollResources);
	const stats = store.stats ?? {};
	const tokens = stats.tokens ?? {};
	const body = el("div", { class: "rail-body" });
	body.append(
		el("div", { class: "big-stat" }, [
			el("div", { class: "stat-tile" }, [el("b", { text: formatTokens(tokens.total ?? 0).replace(" tok", "") }), el("small", { text: "累计 tokens" })]),
			el("div", { class: "stat-tile" }, [el("b", { text: `$${(Number(stats.cost) || 0).toFixed(3)}` }), el("small", { text: "估算成本" })]),
			el("div", { class: "stat-tile" }, [el("b", { text: formatPercent(stats.contextUsage?.percent ?? 0) }), el("small", { text: "上下文" })]),
		]),
		el("div", { class: "rail-section" }, [
			el("div", { class: "rail-section-head", text: "服务器资源" }), panel,
		]),
		el("div", { class: "rail-section" }, [
			el("div", { class: "rail-section-head" }, [el("span", { text: "统计" }), el("span", { class: "spacer" })]),
			el("div", { class: "info-card" }, [
				infoRow("消息", String(stats.totalMessages ?? 0)),
				infoRow("用户", String(stats.userMessages ?? 0)),
				infoRow("助手", String(stats.assistantMessages ?? 0)),
				infoRow("工具", `${stats.toolCalls ?? 0} 次调用 / ${stats.toolResults ?? 0} 结果`),
				infoRow("缓存", `${formatTokens(tokens.cacheRead ?? 0).replace(" tok", "")} 读 / ${formatTokens(tokens.cacheWrite ?? 0).replace(" tok", "")} 写`),
			]),
		]),
		el("div", { class: "rail-section" }, [
			el("div", { class: "rail-section-head" }, [el("span", { text: "环境" }), el("span", { class: "spacer" })]),
			el("div", { class: "info-card" }, [
				infoRow("模型", store.state.model ? `${store.state.model.name ?? store.state.model.id}` : "未选择", store.state.model?.provider),
				infoRow("思考", String(store.state.thinkingLevel ?? "—")),
				infoRow("工作区", store.workspace.cwd || "—", null, true),
				infoRow("连接", store.mode === "demo" ? "演示模式" : "已连接 pi"),
			]),
		]),
		el("div", { class: "rail-section" }, [
			el("div", { class: "rail-section-head" }, [el("span", { text: "操作" }), el("span", { class: "spacer" })]),
			el("div", { class: "info-card" }, [
				actionRow("download", "导出会话 HTML", () => ctx.actions.exportHtml()),
				actionRow("layers", "压缩上下文", () => ctx.actions.compact()),
				actionRow("pencil", "重命名会话", () => ctx.actions.renameSession()),
				actionRow("settings", "设置与诊断", () => ctx.actions.openSettings()),
			]),
		]),
	);
	return body;
}

function actionRow(iconName, label, onClick) {
	return el("button", { class: "file-row", type: "button", onclick: onClick }, [
		el("span", { html: icon(iconName, 14) }),
		el("span", { class: "name", text: label }),
		el("span", { class: "ins", text: "›" }),
	]);
}

// ------------------------------------------------------------------ workspace files entry (Ctrl+Shift+F)

/** Open the files tab and focus its search box (Ctrl+Shift+F / 工作区文件 entry). */
export async function openWorkspaceFiles() {
	openRailTab("files");
	if (dirPromise) await dirPromise;
	const input = $("#fileSearchInput");
	if (!input) return;
	input.focus();
	input.select();
}

function debounceLocal(fn, delay) {
	let timer = null;
	return (...args) => {
		clearTimeout(timer);
		timer = setTimeout(() => fn(...args), delay);
	};
}

export { TOOLS };
