import { workerId } from "./api.js";
// Left sidebar: brand, quick actions, nav, workspaces + sessions, footer.
import { api } from "./api.js";
import { ctx } from "./context.js";
import { folderGlyph, icon, piMark } from "./icons.js";
import { openMenu, openModal, toast } from "./overlays.js";
import { sessionFlags, sessionTitle, store } from "./store.js";
import { $, el, formatStamp, formatTokens, pathKey, relativeTime } from "./util.js";

let searchOpen = false;

export function initSidebar() {
	ctx.render.sidebar = renderSidebar;
	renderSidebar();
}

function searchableText(session) {
	const title = typeof session.title === "string" ? session.title : "";
	const cwd = typeof session.cwd === "string" ? session.cwd : "";
	const id = typeof session.id === "string" ? session.id : "";
	return `${title} ${cwd} ${id}`.toLowerCase();
}

function sessionKind(session) {
	const title = String(session.title ?? "");
	if (/tool/i.test(title)) return "tool";
	if (/skill/i.test(title)) return "skill";
	if (/compac/i.test(title) || /压缩/.test(title)) return "compaction";
	return "message";
}

function sessionMatches(session) {
	const filter = store.ui.sessionTree.filter;
	const kind = sessionKind(session);
	if (filter === "user") return kind === "message";
	if (filter === "tools") return kind === "tool" || kind === "compaction";
	if (filter === "all") return true;
	return kind !== "compaction";
}

function visibleSessions() {
	const query = store.ui.sessionTree.query.trim().toLowerCase();
	const sessions = store.sessions;
	return sessions.filter((session) => {
		if (!store.ui.sessionTree.showArchived && sessionFlags.has("archived", session.id)) return false;
		if (!sessionMatches(session)) return false;
		return !query || searchableText(session).includes(query);
	});
}

function workspaceList() {
	const list = Array.isArray(store.workspaces) ? store.workspaces : [];
	if (list.length) return list;
	return store.workspace?.cwd
		? [{ cwd: store.workspace.cwd, name: store.workspace.name || "工作区", isDefault: true, exists: true }]
		: [];
}

function isWorkspaceOpen(ws) {
	if (store.ui.sessionTree.query.trim()) return true;
	return !store.ui.sessionTree.collapsed.has(pathKey(ws.cwd));
}

function toggleWorkspace(ws) {
	const key = pathKey(ws.cwd);
	if (store.ui.sessionTree.collapsed.has(key)) store.ui.sessionTree.collapsed.delete(key);
	else store.ui.sessionTree.collapsed.add(key);
	renderSidebar();
}

function renderWorkspaceList() {
	const query = store.ui.sessionTree.query.trim();
	const visible = visibleSessions();
	const workspaces = workspaceList();
	const groups = [];

	for (const ws of workspaces) {
		const key = pathKey(ws.cwd);
		const members = visible
			.filter((session) => pathKey(session.cwd) === key)
			.sort((a, b) => {
				const pinDelta = Number(sessionFlags.has("pinned", b.id)) - Number(sessionFlags.has("pinned", a.id));
				return pinDelta || b.updatedAt - a.updatedAt;
			});
		if (query && members.length === 0) continue;
		const open = isWorkspaceOpen(ws) && Boolean(ws.exists);
		const active = pathKey(store.workspace.cwd) === key;

		const group = el("div", { class: `ws-group${open ? " open" : " closed"}${active ? " active" : ""}` });
		const moreButton = el("button", {
			class: "ws-more",
			type: "button",
			title: "工作区操作",
			"aria-label": `工作区「${ws.name}」操作`,
			html: icon("dots", 16),
			onclick: (event) => {
				event.stopPropagation();
				openWorkspaceMenu(event.currentTarget, ws);
			},
		});
		group.append(
			el(
				"div",
				{
					class: "ws-row",
					oncontextmenu: (event) => {
						event.preventDefault();
						openWorkspaceMenu(event.currentTarget, ws, { x: event.clientX, y: event.clientY });
					},
				},
				[
					el(
						"button",
						{
							class: "ws-toggle",
							type: "button",
							title: `${ws.name} — ${ws.cwd}\n${open ? "点击收起" : "点击展开"}，右键查看更多操作`,
							"aria-expanded": String(open),
							onclick: () => {
								if (!ws.exists) {
									toast("工作区目录不存在，可从右键菜单移除", "warn");
									return;
								}
								toggleWorkspace(ws);
							},
						},
						[
							el("span", { class: "ws-folder", html: folderGlyph(open, 19) }),
							el("span", { class: "ws-name", text: ws.name }),
							ws.isDefault ? el("small", { class: "ws-default", text: "默认" }) : null,
						],
					),
					el("span", { class: "ws-meta" }, [
						moreButton,
						el("button", {
							class: "ws-add",
							type: "button",
							title: ws.exists ? `在「${ws.name}」新建会话` : "工作区目录不存在",
							"aria-label": `在「${ws.name}」新建会话`,
							disabled: !ws.exists,
							html: icon("plus-circle", 17),
							onclick: (event) => {
								event.stopPropagation();
								if (!ws.exists) return;
								void ctx.actions.newSessionInWorkspace(ws.cwd);
							},
						}),
					]),
				],
			),
		);

		if (open) {
			if (members.length) {
				group.append(el("div", { class: "ws-sessions" }, members.map((session) => renderSession(session))));
			} else {
				group.append(
					el("div", { class: "ws-empty" }, [
						el("span", { text: query ? "没有匹配的会话" : "暂无会话" }),
						query
							? null
							: el(
									"button",
									{
										class: "ws-new-link",
										type: "button",
										onclick: () => void ctx.actions.newSessionInWorkspace(ws.cwd),
									},
									"新建会话",
								),
					]),
				);
			}
		} else if (!ws.exists) {
			group.append(el("div", { class: "ws-empty" }, [el("span", { text: "目录不存在" })]));
		}
		groups.push(group);
	}

	if (!groups.length && !query) groups.push(el("button", { type: "button", class: "ws-new-link", text: "添加工作区", onclick: openAddWorkspaceDialog }));
	if (!groups.length && query) {
		groups.push(el("div", { class: "tree-status", text: "没有匹配的会话" }));
	}
	return groups;
}

function openFilterMenu(anchor) {
	const current = store.ui.sessionTree.filter;
	const options = [
		["default", "默认", "list", "隐藏压缩记录"],
		["tools", "工具与压缩", "wrench", "只看工具与压缩记录"],
		["user", "仅用户消息", "message", "只看普通消息"],
		["all", "全部", "layers", "显示全部记录"],
	];
	const items = options.map(([value, label, iconName, hint]) => ({
		label,
		icon: iconName,
		hint: value === current ? "已启用" : hint,
		checked: current === value,
		onClick: () => {
			store.ui.sessionTree.filter = value;
			renderSidebar();
		},
	}));
	items.push("separator", {
		label: "显示已归档会话",
		icon: "archive",
		checked: Boolean(store.ui.sessionTree.showArchived),
		onClick: () => {
			store.ui.sessionTree.showArchived = !store.ui.sessionTree.showArchived;
			renderSidebar();
		},
	});
	openMenu(anchor, items, { align: "right", width: 240 });
}

function toggleSearch(force) {
	searchOpen = typeof force === "boolean" ? force : !searchOpen;
	if (!searchOpen) store.ui.sessionTree.query = "";
	renderSidebar();
}

export function renderSidebar() {
	const root = $("#sidebar");
	if (!root) return;
	const previousList = $(".session-list", root);
	const scrollTop = previousList ? previousList.scrollTop : 0;
	const query = store.ui.sessionTree.query.trim();
	const showSearch = searchOpen || Boolean(query);
	const filter = store.ui.sessionTree.filter;

	const children = [
		el("div", { class: "brand" }, [
			el("span", { class: "brand-mark", html: piMark(24) }),
			el("span", { class: "brand-word", text: "pi" }),
			el("span", { class: "brand-badge", text: workerId ? "并行会话" : "WORKSPACE" }),
		]),
		workerId ? el("a", { class: "new-session", href: "/", target: "_blank", rel: "noopener", text: "打开主窗口" }) : el(
			"button",
			{
				class: "new-session",
				type: "button",
				title: "选择工作区并新建会话",
				onclick: (event) => ctx.actions.newSession(event.currentTarget),
			},
			[el("span", { html: icon("plus", 15) }), el("span", { text: "新会话" })],
		),
		el("nav", { class: "nav", "aria-label": "快捷功能" }, [
			navItem("folder-open", "文件浏览", () => void ctx.actions.openWorkspaceFiles()),
			navItem("book", "技能指令", () => ctx.actions.openCommands()),
			navItem("puzzle", "插件", () => ctx.actions.openPlugins()),
		]),
		workerId ? null : el("div", { class: "side-section" }, [
			el("span", { class: "label", text: "工作区" }),
			sideAction("search", "搜索会话", () => toggleSearch(), showSearch),
			sideAction("sliders", `筛选会话（${filter}）`, (event) => openFilterMenu(event.currentTarget), filter !== "default"),
			sideAction("folder-plus", "添加工作区", () => openAddWorkspaceDialog()),
		]),
		showSearch ? renderSearch(query) : null,
		el("div", { class: "session-list tree-container", id: "sidebarTree" }, workerId ? [el("p", { class: "rail-note", text: store.workspace.cwd })] : renderWorkspaceList()),
		el("div", { class: "side-foot" }, [
			el(
				"button",
				{
					class: "foot-more",
					type: "button",
					title: "更多工具与设置",
					onclick: (event) => ctx.actions.openMoreMenu(event.currentTarget),
				},
				[el("span", { html: icon("dots", 15) }), el("span", { text: workerId ? "并行 · 更多" : "更多" })],
			),
			el("span", { class: "foot-spacer" }),
			el(
				"button",
				{
					class: `conn-pill${store.mode === "demo" ? " demo" : ""}`,
					id: "connStatus",
					type: "button",
					title: "连接详情",
					onclick: () => ctx.actions.openConnectionInfo(),
				},
				[el("i", { class: "dot" }), el("span", { text: store.mode === "demo" ? "演示模式" : "已连接 pi" })],
			),
			el("button", { class: "side-action", type: "button", title: "设置", html: icon("settings", 15), onclick: () => ctx.actions.openSettings() }),
		]),
	];
	root.replaceChildren(...children.filter(Boolean));

	const list = $(".session-list", root);
	if (list) list.scrollTop = scrollTop;
	if (searchOpen && showSearch) {
		const input = $(".tree-search", root);
		if (input && document.activeElement !== input) input.focus();
	}
}

function navItem(iconName, label, onClick) {
	return el(
		"button",
		{
			class: "nav-item",
			type: "button",
			onclick: (event) => onClick(event),
		},
		[el("span", { html: icon(iconName, 15) }), el("span", { text: label })],
	);
}

function sideAction(iconName, title, onClick, active = false) {
	return el("button", {
		class: `side-action${active ? " active" : ""}`,
		type: "button",
		title,
		"aria-label": title,
		html: icon(iconName, 14),
		onclick: onClick,
	});
}

function renderSearch(query) {
	return el("div", { class: "sidebar-search" }, [
		el("span", { class: "search-icon", html: icon("search", 13) }),
		el("input", {
			class: "tree-search",
			type: "text",
			value: store.ui.sessionTree.query,
			placeholder: "搜索会话标题、路径或 ID",
			"aria-label": "搜索会话树",
			oninput: (event) => {
				store.ui.sessionTree.query = event.target.value;
				const container = $("#sidebarTree");
				if (container) container.replaceChildren(...renderWorkspaceList());
			},
			onkeydown: (event) => {
				if (event.key === "Escape" && !event.isComposing) {
					event.preventDefault();
					toggleSearch(false);
				}
			},
		}),
		el("button", {
			class: "search-clear",
			type: "button",
			title: "关闭搜索",
			"aria-label": "关闭搜索",
			html: icon("x", 12),
			onclick: () => toggleSearch(false),
		}),
	]);
}

function sessionAction(iconName, title, onClick, active = false) {
	return el("button", {
		class: `session-act${active ? " active" : ""}`,
		type: "button",
		title,
		"aria-label": title,
		html: icon(iconName, 15),
		// Keep Enter / Space on these buttons from also triggering the row's own handler.
		onkeydown: (event) => event.stopPropagation(),
		onclick: onClick,
	});
}

function renderSession(session) {
	const active = session.id === store.state.sessionId;

	const pinned = sessionFlags.has("pinned", session.id);
	const unread = sessionFlags.has("unread", session.id);
	const archived = sessionFlags.has("archived", session.id);

	let row;
	const openSession = () => {
		if (active) {
			if (unread) {
				sessionFlags.set("unread", session.id, false);
				renderSidebar();
			}
			ctx.actions.focusComposer();
			return;
		}
		void ctx.actions.switchSession(session.path);
	};

	row = el(
		"div",
		{
			class: `session-item${active ? " active" : ""}${archived ? " archived" : ""}${pinned ? " pinned" : ""}`,
			role: "button",
			tabindex: "0",
			title: `${session.title}\n${session.cwd || ""}\n${formatStamp(session.updatedAt)} · ${formatTokens(session.tokens)}`,

			onclick: openSession,
			onkeydown: (event) => {
				if (event.target !== event.currentTarget) return;
				if (event.key === "Enter" || event.key === " ") {
					event.preventDefault();
					openSession();
				}
			},
			oncontextmenu: (event) => {
				event.preventDefault();
				openSessionMenu(row, session, { x: event.clientX, y: event.clientY });
			},
		},
		[
			unread ? el("span", { class: "session-unread-dot", title: "未读" }) : null,
			pinned ? el("span", { class: "session-pin-mark", title: "已置顶", html: icon("pin", 12) }) : null,
			el("span", { class: "tree-name", text: session.title || "新会话" }),
			archived ? el("span", { class: "session-flag", text: "已归档" }) : null,
			el("span", { class: "tree-time", text: relativeTime(session.updatedAt) }),
			el("span", { class: "session-actions" }, [
				sessionAction("dots", "会话菜单", (event) => {
					event.stopPropagation();
					openSessionMenu(event.currentTarget, session);
				}),
				sessionAction("archive", archived ? "取消归档" : "归档会话", (event) => {
					event.stopPropagation();
					ctx.actions.toggleArchiveSession(session);
				}),
				sessionAction(
					"pin",
					pinned ? "取消置顶" : "置顶会话",
					(event) => {
						event.stopPropagation();
						ctx.actions.togglePinSession(session);
					},
					pinned,
				),
			]),
		],
	);
	return row;
}

function activeSession() {
	const found = store.sessions.find((item) => item.id === store.state.sessionId);
	if (found) return found;
	return {
		id: String(store.state.sessionId ?? ""),
		path: String(store.state.sessionFile ?? ""),
		cwd: store.workspace.cwd,
		title: sessionTitle(),
		updatedAt: Date.now(),
	};
}

export function openWorkspaceMenu(anchor, ws, point) {
	const active = pathKey(ws.cwd) === pathKey(store.workspace.cwd);
	const removeBlocked = active && store.running;
	openMenu(
		anchor,
		[
			{
				label: ws.isDefault ? "默认工作区" : "设为默认工作区",
				icon: "home",
				disabled: ws.isDefault || !ws.exists,
				onClick: () => ctx.actions.preferences({ preferred: ws.cwd }),
			},
			{
				label: "重命名",
				icon: "pencil",
				onClick: () => void ctx.actions.renameWorkspace(ws),
			},
			{
				label: "在文件夹显示",
				icon: "folder-open",
				disabled: !ws.exists,
				onClick: () => void ctx.actions.revealPath(ws.cwd),
			},
			"separator",
			{
				label: "移除工作区",
				icon: "trash",
				danger: true,
				disabled: removeBlocked,
				title: removeBlocked ? "请先停止任务" : "保留文件夹与会话文件",
				onClick: () => void ctx.actions.removeWorkspace(ws),
			},
		],
		{ width: 216, ...(point ? { point } : {}) },
	);
}

/** Dialog for adding an existing folder on disk as a top-level workspace. */
export function openAddWorkspaceDialog() {
	const input = el("input", {
		class: "text-input",
		type: "text",
		placeholder: "例如 C:\\Users\\you\\Documents\\project 或 ~/projects/app",
		spellcheck: "false",
		autocomplete: "off",
	});
	const error = el("div", { class: "ws-add-error" });
	let busy = false;
	let modal;
	const submitButton = el("button", { class: "btn primary", type: "button", text: "添加", onclick: () => void submit() });

	// ---- folder browser state ----
	let browseOpen = false;
	let browseSeq = 0;
	let browsePath = "";
	let browseHome = "";
	let browseParent = null;
	let entries = [];
	let roots = [];

	const pathLabel = el("div", { class: "ws-browser-path" });
	const upButton = el("button", {
		class: "ws-browser-icon",
		type: "button",
		title: "上一级",
		"aria-label": "上一级",
		html: icon("arrow-up", 15),
		onclick: () => {
			if (browseParent) void loadFolder(browseParent);
		},
	});
	const homeButton = el("button", {
		class: "ws-browser-icon",
		type: "button",
		title: "主目录",
		"aria-label": "主目录",
		html: icon("home", 15),
		onclick: () => {
			if (browseHome) void loadFolder(browseHome);
		},
	});
	const rootsBar = el("div", { class: "ws-browser-roots" });
	const list = el("div", { class: "ws-browser-list", tabindex: "0", "aria-label": "子文件夹" });
	const status = el("div", { class: "ws-browser-status" });
	const browser = el("section", { class: "ws-browser hidden", "aria-label": "文件夹浏览" }, [
		el("div", { class: "ws-browser-bar" }, [upButton, pathLabel, homeButton]),
		rootsBar,
		list,
		status,
	]);
	const browseButton = el("button", {
		class: "btn ws-browse-btn",
		type: "button",
		"aria-expanded": "false",
		html: `${icon("folder-open", 15)}<span>浏览…</span>`,
		onclick: () => void toggleBrowser(),
	});

	const renderRoots = () => {
		rootsBar.replaceChildren();
		const chips = [];
		if (browseHome) chips.push({ path: browseHome, label: "主目录" });
		for (const root of roots) {
			if (chips.some((chip) => pathKey(chip.path) === pathKey(root.path))) continue;
			chips.push(root);
		}
		for (const chip of chips) {
			const active = browsePath && pathKey(chip.path) === pathKey(browsePath);
			rootsBar.append(
				el("button", {
					class: `ws-root-chip${active ? " active" : ""}`,
					type: "button",
					text: chip.label,
					title: chip.path,
					onclick: () => void loadFolder(chip.path),
				}),
			);
		}
		rootsBar.classList.toggle("hidden", chips.length === 0);
	};

	const renderEntries = (truncated) => {
		list.replaceChildren();
		status.classList.remove("error", "hidden");
		if (!entries.length) {
			status.textContent = "此文件夹下没有子文件夹，点击「添加」即可选择当前文件夹。";
			return;
		}
		for (const entry of entries) {
			list.append(
				el(
					"button",
					{
						class: "ws-browser-row",
						type: "button",
						title: entry.path,
						onclick: () => void loadFolder(entry.path),
					},
					[el("span", { class: "ws-browser-row-icon", html: icon("folder", 16) }), el("span", { class: "ws-browser-row-name", text: entry.name })],
				),
			);
		}
		status.textContent = truncated ? "子文件夹过多，仅显示前 2000 个，可在上方直接输入路径。" : "";
		if (!status.textContent) status.classList.add("hidden");
	};

	const loadFolder = async (target) => {
		const seq = ++browseSeq;
		error.textContent = "";
		status.textContent = "加载中…";
		status.classList.remove("error", "hidden");
		try {
			const data = await api.browseFolders(target ?? "");
			if (seq !== browseSeq) return;
			browsePath = String(data.path ?? "");
			browseHome = String(data.home ?? "");
			browseParent = typeof data.parent === "string" ? data.parent : null;
			entries = Array.isArray(data.entries) ? data.entries : [];
			roots = Array.isArray(data.roots) ? data.roots : [];
			input.value = browsePath;
			pathLabel.textContent = browsePath;
			pathLabel.title = browsePath;
			upButton.disabled = !browseParent;
			renderRoots();
			renderEntries(Boolean(data.truncated));
		} catch (cause) {
			if (seq !== browseSeq) return;
			status.textContent = cause?.message ?? String(cause);
			status.classList.add("error");
		}
	};

	const toggleBrowser = async () => {
		browseOpen = !browseOpen;
		browser.classList.toggle("hidden", !browseOpen);
		browseButton.setAttribute("aria-expanded", String(browseOpen));
		if (!browseOpen) return;
		await loadFolder(input.value.trim() || browsePath);
		if (browseOpen) list.focus();
	};

	list.addEventListener("keydown", (event) => {
		const rows = [...list.querySelectorAll(".ws-browser-row")];
		if (!rows.length) return;
		const active = rows.indexOf(document.activeElement);
		if (event.key === "ArrowDown") {
			event.preventDefault();
			rows[active < 0 ? 0 : Math.min(rows.length - 1, active + 1)].focus();
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			if (active > 0) rows[active - 1].focus();
			else list.focus();
		} else if (event.key === "Home") {
			event.preventDefault();
			rows[0].focus();
		} else if (event.key === "End") {
			event.preventDefault();
			rows[rows.length - 1].focus();
		}
	});
	browser.addEventListener("keydown", (event) => {
		if (event.key === "Backspace" && !event.target.closest?.("input, textarea")) {
			event.preventDefault();
			if (browseParent) void loadFolder(browseParent);
		}
	});

	const submit = async () => {
		if (busy) return;
		const value = input.value.trim();
		if (!value) {
			error.textContent = "请输入文件夹路径";
			input.focus();
			return;
		}
		busy = true;
		error.textContent = "";
		submitButton.disabled = true;
		submitButton.textContent = "添加中…";
		try {
			await ctx.actions.addWorkspace(value);
			modal.close();
		} catch (cause) {
			error.textContent = cause?.message ?? String(cause);
			busy = false;
			submitButton.disabled = false;
			submitButton.textContent = "添加";
			input.focus();
		}
	};

	modal = openModal({
		title: "添加工作区",
		subtitle: "把本机已有的文件夹加入左侧工作区列表，然后即可在其中新建会话。",
		width: 520,
		content: el("div", { class: "ws-add-form" }, [
			el("div", { class: "field" }, [el("span", { text: "文件夹路径" }), el("div", { class: "ws-path-row" }, [input, browseButton])]),
			browser,
			el("p", { class: "ws-add-hint", text: "支持绝对路径或 ~ 开头的路径；点击「浏览…」可逐级选择文件夹。添加后，文件浏览与新建终端会跟随当前活动工作区。" }),
			error,
		]),
		footer: [
			el("button", { class: "btn ghost", type: "button", text: "取消", onclick: () => modal.close() }),
			submitButton,
		],
	});
	setTimeout(() => input.focus(), 30);
	input.addEventListener("input", () => {
		error.textContent = "";
	});
	input.addEventListener("keydown", (event) => {
		if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
			event.preventDefault();
			void submit();
		}
	});
}

export function openSessionMenu(anchor, session, point) {
	const target = session ?? activeSession();
	const pinned = sessionFlags.has("pinned", target.id);
	const active = target.id === store.state.sessionId;
	const canSwitch = store.mode !== "demo" || active;
	const deleteBlocked = !target.path || (active && store.running);
	openMenu(
		anchor,
		[
			{
				label: pinned ? "取消置顶" : "置顶会话",
				icon: "pin",
				onClick: () => ctx.actions.togglePinSession(target),
			},
			{
				label: "重命名",
				icon: "pencil",
				hint: "Ctrl+Alt+G",
				disabled: !canSwitch,
				onClick: () => void ctx.actions.renameSession(target),
			},
			"separator",
			{
				label: "删除会话",
				icon: "trash",
				danger: true,
				disabled: deleteBlocked,
				title: active && store.running ? "请先停止任务" : "移入回收站，可恢复",
				onClick: () => void ctx.actions.deleteSession(target),
			},
		],
		{ width: 236, ...(point ? { point } : {}) },
	);
}

export function openConnectionInfo() {
	const state = store.state;
	const rows = [
		["连接", store.mode === "demo" ? "演示模式（未连接 pi）" : "已连接"],
		["可执行文件", store.binary || "—"],
		["工作区", store.workspace.cwd],
		["会话 ID", String(state.sessionId ?? "—")],
		["会话文件", String(state.sessionFile ?? store.sessionDir)],
		["模型", state.model ? `${state.model.name ?? state.model.id} (${state.model.provider})` : "未选择"],
		["思考等级", String(state.thinkingLevel ?? "—")],
		["消息数", String(state.messageCount ?? 0)],
	];
	openModal({
		title: "连接与会话",
		subtitle: store.mode === "demo" ? "没有找到可用的 pi 进程，界面正在使用脚本化演示数据。" : "通过 pi --mode rpc 驱动的本地会话。",
		width: 620,
		content: el("div", { class: "info-card" }, [
			...rows.map(([key, value]) =>
				el("div", { class: "info-row" }, [
					el("span", { class: "k", text: key }),
					el("span", { class: "v", text: value, title: value }),
					el("button", {
						class: "copy-mini",
						type: "button",
						title: "复制",
						html: icon("copy", 13),
						onclick: () => ctx.actions.copy(String(value)),
					}),
				]),
			),
			el("div", { class: "info-row" }, [
				el("span", { class: "k", text: "会话标题" }),
				el("span", { class: "v", text: sessionTitle() }),
			]),
		]),
	});
}
