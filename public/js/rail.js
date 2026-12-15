// Right rail: tabbed tool dock (文件 / 终端 / 会话信息) with a "开始" panel when no tabs are open.
import { api } from "./api.js";
import { ctx } from "./context.js";
import { icon, piMark } from "./icons.js";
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
let searchIndex = 0;
let searchSeq = 0;
const previewState = new Map();
const treeNodes = new Map();
let railWorkspaceKey = "";
let workspaceEpoch = 0;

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
	treeNodes.clear();
	const tabs = store.ui.railTabs;
	if (Array.isArray(tabs)) {
		const filtered = tabs.filter((id) => !isPreviewTab(id));
		if (filtered.length !== tabs.length) {
			store.ui.railTabs = filtered;
			if (isPreviewTab(store.ui.railActive)) store.ui.railActive = filtered[0] ?? null;
		}
		// A terminal that never ran a command should start in the new workspace; one with history keeps its shell.
		if (!initial && store.ui.railTabs.includes("terminal") && !isTerminalBusy() && !terminalHasHistory()) disposeTerminal();
	}
}

export function initRail() {
	ctx.render.rail = renderRail;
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

function fileIconFor(name) {
	return ["ts", "tsx", "js", "mjs", "json"].includes(extension(name)) ? "file-code" : "file";
}

function tabMeta(id) {
	if (isPreviewTab(id)) {
		const path = previewPathOf(id);
		return { label: baseName(path), icon: fileIconFor(path), title: path };
	}
	const meta = TOOLS[id];
	if (!meta) return { label: id, icon: "file", title: id };
	const label = id === "terminal" ? terminalLabel() : meta.label;
	return { label, icon: meta.icon, title: label };
}

/** Open (or focus) a tool tab in the right rail. */
export function openRailTab(id) {
	if (!isKnownTab(id)) return;
	if (!Array.isArray(store.ui.railTabs)) store.ui.railTabs = [];
	if (!store.ui.railTabs.includes(id)) store.ui.railTabs.push(id);
	store.ui.railActive = id;
	store.ui.railCollapsed = false;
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
	renderRail();
	afterActivate(store.ui.railActive);
}

function activateTab(id) {
	if (!isKnownTab(id) || store.ui.railActive === id) return;
	store.ui.railActive = id;
	renderRail();
	afterActivate(id);
}

export function toggleRail() {
	store.ui.railCollapsed = !store.ui.railCollapsed;
	renderRail();
}

function openAddMenu(anchor) {
	const tabs = store.ui.railTabs ?? [];
	openMenu(
		anchor,
		[
			{ label: "文件浏览", icon: "folder", hint: "Ctrl P", checked: tabs.includes("files"), onClick: () => void openWorkspaceFiles() },
			{ label: "终端", icon: "terminal", hint: "Ctrl `", onClick: () => openRailTab("terminal") },
			{ label: "会话信息", icon: "chart", checked: tabs.includes("info"), onClick: () => openRailTab("info") },
			"separator",
			{ label: "更多工具…", icon: "grid", onClick: () => ctx.actions.openMoreTools() },
		],
		{ up: true, align: "left", width: 230 },
	);
}

// ------------------------------------------------------------------ render

export function renderRail() {
	const root = $("#rail");
	if (!root) return;
	maybeResetWorkspace();
	root.classList.toggle("collapsed", store.ui.railCollapsed);
	if (store.ui.railCollapsed) {
		root.replaceChildren();
		return;
	}
	const tabs = store.ui.railTabs ?? [];
	const active = tabs.length ? store.ui.railActive : null;
	if (!active) {
		root.replaceChildren(
			el("div", { class: "rail-head rail-head-start" }, [
				el("div", { class: "rail-title" }, [el("span", { class: "rail-title-icon", html: icon("sparkles", 13) }), el("span", { text: "开始" })]),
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
					el("span", { class: "rail-tab-icon", html: icon(meta.icon, 13) }),
					el("span", { class: "rail-tab-label", text: label }),
					el("button", {
						class: "rail-tab-close",
						type: "button",
						title: `关闭${label}`,
						"aria-label": `关闭${label}`,
						html: icon("x", 11),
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

	const header = el("div", { class: "rail-head rail-head-tabs" }, [
		tabBar,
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
	root.replaceChildren(header, body);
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
	const cards = [
		{ icon: "folder-open", cls: "browse", title: "工作区文件", desc: "浏览目录、搜索并引用工作区文件", kbd: "Ctrl P", act: () => void openWorkspaceFiles() },
		{ icon: "terminal", cls: "terminal", title: "新建终端", desc: "在持久终端中运行命令", kbd: "Ctrl `", act: () => openRailTab("terminal") },
		{ icon: "chart", cls: "info", title: "会话信息", desc: "统计、导出、压缩与重命名", kbd: "", act: () => openRailTab("info") },
		{ icon: "grid", cls: "tools", title: "更多工具", desc: "技能指令、插件与设置", kbd: "", act: () => ctx.actions.openMoreTools() },
	];

	return el("div", { class: "rail-body rail-body-start" }, [
		el("div", { class: "quick-mark", html: piMark(52) }),
		el(
			"div",
			{ class: "quick-list" },
			cards.map((card) =>
				el("button", { class: "quick-card", type: "button", onclick: card.act }, [
					el("span", { class: `quick-tile ${card.cls}`, html: icon(card.icon, 16) }),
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
			return { icon: "info", tone: "md" };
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

function fileTypeIcon(name) {
	const info = fileTypeInfo(name);
	if (info.label) return el("span", { class: `file-ft file-ft-text ft-${info.tone}`, text: info.label, "aria-hidden": "true" });
	return el("span", { class: `file-ft ft-${info.tone}`, html: icon(info.icon, 15), "aria-hidden": "true" });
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
		if (searchTruncated) {
			rows.push(
				el("div", {
					class: "rail-note",
					text: "工作区文件超过当前索引上限，搜索结果可能不完整；可用 PI_WEB_FILE_INDEX_MAX 调高上限。",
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
		body.append(el("div", { class: "rail-empty", text: "加载中…" }));
		return body;
	}
	if (state.status === "error") {
		body.append(el("div", { class: "rail-empty preview-error", text: state.error }));
		return body;
	}

	body.append(
		el("div", { class: "preview-toolbar" }, [
			el("span", { class: "preview-meta", text: `${bytes(state.size)} · ${state.lines} 行` }),
			el("span", { class: "spacer" }),
			el("button", { class: "preview-btn", type: "button", text: "复制路径", onclick: () => copyWithToast(absolute, "路径已复制") }),
			el("button", { class: "preview-btn primary", type: "button", text: "插入输入框", onclick: () => ctx.actions.insertText(`@${path} `) }),
		]),
		el("pre", { class: "file-preview file-preview-tab", text: state.text }),
	);
	return body;
}

// ------------------------------------------------------------------ info tab

function renderInfo() {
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

// ------------------------------------------------------------------ workspace files entry (Ctrl+P)

/** Open the files tab and focus its search box (Ctrl+P / 工作区文件 entry). */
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
