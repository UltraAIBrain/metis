// Right rail: tabbed tool dock (文件 / 终端 / 会话信息) with a "开始" panel when no tabs are open.
import { api, runTerminal } from "./api.js";
import { ctx } from "./context.js";
import { icon } from "./icons.js";
import { copyWithToast, openMenu, toast } from "./overlays.js";
import { store } from "./store.js";
import { $, bytes, el, extension, formatNumber, formatPercent, formatTokens } from "./util.js";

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
let searchIndex = 0;
let searchSeq = 0;
const previewState = new Map();
let termLines = [];
let termInput = "";
let termBusy = false;
let termHistory = [];
let termHistoryIndex = -1;
let termOutputEl = null;
let termCwd = "";
let termShell = "";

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
	const label = id === "terminal" ? `终端 (${termShellLabel()})` : meta.label;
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
				el("div", { class: "rail-title", text: "开始" }),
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
					class: `rail-tab${selected ? " active" : ""}${id === "terminal" && termBusy ? " running" : ""}${isPreviewTab(id) ? " preview" : ""}`,
					role: "tab",
					tabindex: "0",
					title: meta.title,
					"aria-selected": selected ? "true" : "false",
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
		body = renderTerminal();
	} else if (isPreviewTab(active)) {
		const path = previewPathOf(active);
		body = renderPreview(path);
		if (!previewState.has(path)) void loadPreview(path);
	} else {
		body = renderInfo();
	}
	const focus = active === "files" ? captureSearchFocus() : null;
	root.replaceChildren(header, body);
	if (focus) restoreSearchFocus(focus);

	if (active === "terminal") {
		termOutputEl = $("#termOut");
		scrollTerm();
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
	const model = store.state.model;
	const cards = [
		{ icon: "folder-open", cls: "browse", title: "文件浏览", desc: "浏览目录、搜索并引用工作区文件", kbd: "Ctrl P", act: () => void openWorkspaceFiles() },
		{ icon: "terminal", cls: "terminal", title: "新建终端", desc: "在标签页中运行命令", kbd: "Ctrl `", act: () => openRailTab("terminal") },
		{ icon: "chart", cls: "info", title: "会话信息", desc: "统计、导出、压缩与重命名", kbd: "", act: () => openRailTab("info") },
		{ icon: "grid", cls: "tools", title: "更多工具", desc: "技能指令、插件、设置与诊断", kbd: "", act: () => ctx.actions.openMoreTools() },
	];

	return el("div", { class: "rail-body" }, [
		el("div", { class: "start-hero" }, [el("div", { class: "hero-ring", html: icon("pencil", 19) })]),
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
		el("div", { class: "rail-section" }, [
			el("div", { class: "rail-section-head" }, [el("span", { text: "当前会话" }), el("span", { class: "spacer" })]),
			el("div", { class: "big-stat" }, [
				el("div", { class: "stat-tile" }, [
					el("b", { text: formatNumber(store.stats?.contextUsage?.tokens ?? 0) }),
					el("small", { text: "上下文 tok" }),
				]),
				el("div", { class: "stat-tile" }, [
					el("b", { text: String(store.stats?.toolCalls ?? 0) }),
					el("small", { text: "工具调用" }),
				]),
				el("div", { class: "stat-tile" }, [
					el("b", { text: formatPercent(store.stats?.contextUsage?.percent ?? 0) }),
					el("small", { text: "上下文占比" }),
				]),
			]),
		]),
		el("div", { class: "rail-section" }, [
			el("div", { class: "rail-section-head" }, [el("span", { text: "环境" }), el("span", { class: "spacer" })]),
			el("div", { class: "info-card" }, [
				infoRow("模型", model ? `${model.name ?? model.id}` : "未选择", model?.provider),
				infoRow("思考", String(store.state.thinkingLevel ?? "—")),
				infoRow("工作区", store.workspace.cwd || "—", null, true),
				infoRow("连接", store.mode === "demo" ? "演示模式" : "已连接 pi"),
			]),
		]),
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

function loadDir(path) {
	dirLoading = true;
	dirPromise = (async () => {
		try {
			const result = await api.files(path || "");
			dirData = result;
			dirPath = result.path === "." ? "" : result.path;
			fileFilter = "";
			globalResults = null;
			searchIndex = 0;
			searchSeq += 1;
			renderRail();
		} catch (error) {
			toast(`读取目录失败：${error.message}`, "error");
		} finally {
			dirLoading = false;
			dirPromise = null;
		}
	})();
	return dirPromise;
}

const runSearch = debounceLocal(async () => {
	const query = fileFilter.trim();
	if (!query) return;
	const seq = ++searchSeq;
	try {
		const result = await api.searchFiles(query);
		if (seq !== searchSeq) return;
		globalResults = result.files ?? [];
		searchIndex = 0;
		renderFileList();
	} catch (error) {
		if (seq !== searchSeq) return;
		globalResults = [];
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
				onclick: () => void loadDir(dirPath),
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
	list.replaceChildren(...currentRows());
	const activeRow = list.querySelector(".file-row.active");
	activeRow?.scrollIntoView({ block: "nearest" });
}

function currentRows() {
	const query = fileFilter.trim();
	if (query) {
		if (!globalResults) return [el("div", { class: "rail-empty", text: "搜索中…" })];
		if (!globalResults.length) return [el("div", { class: "rail-empty", text: `没有匹配“${query}”的文件` })];
		return fileRows(globalResults, true, searchIndex);
	}
	return fileRows(dirData?.entries ?? [], false);
}

function fileRows(entries, absolute, activeIndex = -1) {
	if (!entries.length) return [el("div", { class: "rail-empty", text: "这里是空的" })];
	return entries.map((entry, index) => {
		const kind = entry.dir ? "dir" : "file";
		const name = entry.name ?? entry.path?.split("/").at(-1) ?? "";
		const iconName = entry.dir ? "folder" : fileIconFor(name);
		const active = index === activeIndex;
		return el(
			"div",
			{
				class: `file-row ${kind}${active ? " active" : ""}`,
				role: "button",
				tabindex: "0",
				"aria-selected": active ? "true" : null,
				title: entry.dir ? `进入 ${entry.path}` : `在新标签页预览 ${entry.path}`,
				onclick: () => (entry.dir ? void loadDir(entry.path) : openPreviewTab(entry.path)),
				onkeydown: (event) => {
					if (event.key === "Enter") entry.dir ? void loadDir(entry.path) : openPreviewTab(entry.path);
				},
			},
			[
				el("span", { html: icon(iconName, 14) }),
				el("span", { class: "name", text: absolute ? entry.path : name }),
				el("span", {
					class: "ins",
					text: "@引用",
					onclick: (event) => {
						event.stopPropagation();
						ctx.actions.insertText(`@${entry.path} `);
					},
				}),
				!entry.dir && entry.size ? el("span", { class: "size", text: bytes(entry.size) }) : null,
			],
		);
	});
}

// ------------------------------------------------------------------ file preview tab

async function loadPreview(path, force = false) {
	const existing = previewState.get(path);
	if (existing && existing.status === "loading" && !force) return;
	if (existing && existing.status === "ready" && !force) return;
	previewState.set(path, { status: "loading" });
	const id = previewTabId(path);
	if (store.ui.railActive === id && !store.ui.railCollapsed) renderRail();
	try {
		const result = await api.fileContent(path);
		previewState.set(path, { status: "ready", text: result.text, size: result.size, lines: result.text.split("\n").length });
	} catch (error) {
		previewState.set(path, { status: "error", error: error.message });
	}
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

// ------------------------------------------------------------------ terminal tab

function termShellLabel() {
	if (termShell) return termShell;
	const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
	return /Windows/i.test(ua) ? "cmd.exe" : "bash";
}

function termBannerPath() {
	return termCwd || displayPath(dirPath);
}

function renderTerminal() {
	const body = el("div", { class: "rail-body rail-body-term" });
	const toolbar = el("div", { class: "tab-toolbar" }, [
		el("span", { class: "tab-toolbar-title" }, [
			el("span", { class: "tab-toolbar-icon", html: icon("terminal", 13) }),
			el("span", { text: termShellLabel() }),
		]),
		el("span", { class: "spacer" }),
		el("button", {
			class: "copy-mini",
			type: "button",
			title: "清屏",
			html: icon("trash", 13),
			onclick: () => {
				termLines = [];
				renderRail();
			},
		}),
	]);

	const out = el("div", { class: "term-out", id: "termOut" });
	out.append(
		el("div", { class: "term-banner" }, [
			el("div", { class: "term-banner-line" }, [el("b", { text: termShellLabel() }), el("span", { text: " · pi web terminal" })]),
			el("div", { class: "term-banner-path", text: termBannerPath() }),
		]),
	);
	for (const line of termLines) {
		if (line.kind === "cmd") {
			out.append(
				el("div", {}, [el("span", { class: "prompt", text: "❯ " }), el("span", { class: "cmd", text: line.text })]),
			);
			continue;
		}
		out.append(el("span", { class: line.kind === "err" ? "err" : undefined, text: line.text }));
	}
	if (!termLines.length) {
		out.append(el("div", { class: "term-hint", text: "输入命令，Enter 执行。命令不会进入模型上下文。" }));
	}

	const input = el("input", {
		id: "termInput",
		type: "text",
		placeholder: termBusy ? "命令执行中…" : "输入命令，Enter 执行",
		value: termInput,
		disabled: termBusy,
		oninput: (event) => {
			termInput = event.target.value;
		},
		onkeydown: (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				void submitTerminal();
			} else if (event.key === "ArrowUp") {
				event.preventDefault();
				if (!termHistory.length) return;
				termHistoryIndex = termHistoryIndex <= 0 ? termHistory.length - 1 : termHistoryIndex - 1;
				termInput = termHistory[termHistoryIndex] ?? "";
				renderRail();
			} else if (event.key === "ArrowDown") {
				event.preventDefault();
				if (!termHistory.length) return;
				termHistoryIndex = Math.min(termHistory.length - 1, termHistoryIndex + 1);
				termInput = termHistory[termHistoryIndex] ?? "";
				renderRail();
			}
		},
	});

	const inputRow = el("div", { class: "term-input" }, [el("span", { class: "ps1", text: "❯" }), input]);
	body.append(toolbar, el("div", { class: "term-box", id: "termBox" }, [out, inputRow]));
	return body;
}

function scrollTerm() {
	if (termOutputEl) termOutputEl.scrollTop = termOutputEl.scrollHeight;
}

async function submitTerminal() {
	if (termBusy) return;
	const command = termInput.trim();
	if (!command) return;
	termInput = "";
	termHistory.push(command);
	termHistoryIndex = termHistory.length;
	termLines.push({ kind: "cmd", text: command });
	termBusy = true;
	renderRail();
	try {
		await runTerminal(command, dirPath || "", {
			onStart: (record) => {
				termCwd = record.cwd ?? termCwd;
				const shell = String(record.shell ?? "").split(/[\\/]/).pop();
				if (shell) termShell = shell;
			},
			onOutput: (text, stream) => {
				termLines.push({ kind: stream === "stderr" ? "err" : "out", text });
				termOutputEl = $("#termOut");
				if (termOutputEl) {
					termOutputEl.append(el("span", { class: stream === "stderr" ? "err" : undefined, text }));
					scrollTerm();
				}
			},
			onExit: (code) => {
				if (code !== 0 && code !== null) termLines.push({ kind: "err", text: `\n[exit ${code}]\n` });
				else termLines.push({ kind: "out", text: "\n" });
			},
		});
	} catch (error) {
		termLines.push({ kind: "err", text: `${error.message}\n` });
		toast(error.message, "error");
	} finally {
		termBusy = false;
		renderRail();
	}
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
