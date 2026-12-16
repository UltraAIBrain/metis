// Left sidebar: brand, quick actions, nav, workspaces + sessions, footer.
import { ctx } from "./context.js";
import { folderGlyph, icon, piMark } from "./icons.js";
import { openMenu, openModal, toast } from "./overlays.js";
import { sessionTitle, store } from "./store.js";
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
	const fallback =
		store.sessions.length === 0 && store.state.sessionId
			? [
					{
						id: store.state.sessionId,
						path: store.state.sessionFile ?? "",
						cwd: store.workspace.cwd,
						title: sessionTitle(),
						updatedAt: Date.now(),
						turns: 0,
						tokens: 0,
					},
				]
			: [];
	const sessions = store.sessions.length ? store.sessions : fallback;
	return sessions.filter((session) => {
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
			.sort((a, b) => b.updatedAt - a.updatedAt);
		if (query && members.length === 0) continue;
		const open = isWorkspaceOpen(ws) && Boolean(ws.exists);
		const total = store.sessions.filter((session) => pathKey(session.cwd) === key && sessionMatches(session)).length;
		const active = pathKey(store.workspace.cwd) === key;

		const group = el("div", { class: `ws-group${open ? " open" : " closed"}${active ? " active" : ""}` });
		group.append(
			el(
				"div",
				{
					class: "ws-row",
					oncontextmenu: (event) => {
						event.preventDefault();
						openWorkspaceMenu(event.currentTarget, ws);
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
							active ? el("span", { class: "ws-current", title: "当前活动工作区" }) : null,
						],
					),
					el("span", { class: "ws-meta" }, [
						el("span", { class: "ws-count", text: String(total), title: `${total} 个会话` }),
						el("button", {
							class: "ws-add",
							type: "button",
							title: ws.exists ? `在「${ws.name}」新建会话` : "工作区目录不存在",
							"aria-label": `在「${ws.name}」新建会话`,
							disabled: !ws.exists,
							html: icon("plus", 14),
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
	openMenu(
		anchor,
		options.map(([value, label, iconName, hint]) => ({
			label,
			icon: iconName,
			hint: value === current ? "已启用" : hint,
			checked: current === value,
			onClick: () => {
				store.ui.sessionTree.filter = value;
				renderSidebar();
			},
		})),
		{ align: "right", width: 230 },
	);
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
			el("span", { class: "brand-badge", text: "WORKSPACE" }),
		]),
		el(
			"button",
			{
				class: "new-session",
				type: "button",
				title: "选择工作区并新建会话",
				onclick: (event) => ctx.actions.newSession(event.currentTarget),
			},
			[el("span", { html: icon("plus", 15) }), el("span", { text: "新会话" }), el("span", { class: "kbd", text: "Ctrl N" })],
		),
		el("nav", { class: "nav", "aria-label": "快捷功能" }, [
			navItem("folder-open", "文件浏览", () => void ctx.actions.openWorkspaceFiles()),
			navItem("book", "技能指令", () => ctx.actions.openCommands()),
			navItem("puzzle", "插件", () => ctx.actions.openPlugins()),
			navItem("dots", "更多", (event) => ctx.actions.openMoreMenu(event.currentTarget)),
		]),
		el("div", { class: "side-section" }, [
			el("span", { class: "label", text: "工作区" }),
			sideAction("search", "搜索会话", () => toggleSearch(), showSearch),
			sideAction("filter", `筛选会话（${filter}）`, (event) => openFilterMenu(event.currentTarget), filter !== "default"),
			sideAction("plus", "添加工作区", () => openAddWorkspaceDialog()),
			sideAction("refresh", "刷新会话列表", () => ctx.actions.refreshSessions()),
		]),
		showSearch ? renderSearch(query) : null,
		el("div", { class: "session-list tree-container", id: "sidebarTree" }, renderWorkspaceList()),
		el(
			"button",
			{ class: "ws-add-row", type: "button", title: "添加本机文件夹作为工作区", onclick: () => openAddWorkspaceDialog() },
			[el("span", { class: "ws-add-row-icon", html: icon("plus", 13) }), el("span", { text: "添加工作区" })],
		),
		el("div", { class: "side-foot" }, [
			el(
				"button",
				{
					class: "foot-more",
					type: "button",
					title: "更多工具与设置",
					onclick: (event) => ctx.actions.openMoreMenu(event.currentTarget),
				},
				[el("span", { html: icon("dots", 15) }), el("span", { text: "更多" })],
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
				if (event.key === "Escape") toggleSearch(false);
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

function renderSession(session) {
	const active = session.id === store.state.sessionId;
	const disabled = store.mode === "demo" && !active;
	return el(
		"button",
		{
			class: `session-item${active ? " active" : ""}`,
			type: "button",
			title: `${session.title}\n${session.cwd || ""}\n${formatStamp(session.updatedAt)} · ${formatTokens(session.tokens)}`,
			style: disabled ? { opacity: "0.6" } : {},
			onclick: () => {
				if (disabled) {
					toast("演示模式只有当前会话可切换；连接真实 pi 后可打开历史会话。", "info");
					return;
				}
				if (!active) void ctx.actions.switchSession(session.path);
			},
			oncontextmenu: (event) => {
				event.preventDefault();
				if (active) ctx.actions.openSessionMenu(event.currentTarget);
			},
		},
		[el("span", { class: "tree-name", text: session.title || "新会话" }), el("span", { class: "tree-time", text: relativeTime(session.updatedAt) })],
	);
}

export function openWorkspaceMenu(anchor, ws) {
	const active = pathKey(ws.cwd) === pathKey(store.workspace.cwd);
	const items = [
		{
			label: "新建会话",
			icon: "plus",
			description: `在「${ws.name}」中开启新会话`,
			disabled: !ws.exists,
			onClick: () => void ctx.actions.newSessionInWorkspace(ws.cwd),
		},
		{ label: "复制路径", icon: "copy", onClick: () => ctx.actions.copy(ws.cwd) },
		"separator",
		{ label: "添加工作区…", icon: "folder", onClick: () => openAddWorkspaceDialog() },
	];
	if (!ws.isDefault) {
		items.push("separator", {
			label: "移除工作区",
			icon: "trash",
			danger: true,
			disabled: active,
			description: active ? "当前活动工作区不能移除，请先切换到其他工作区" : "不会删除文件夹和会话文件",
			onClick: () => void ctx.actions.removeWorkspace(ws),
		});
	}
	openMenu(anchor, items, { align: "right", width: 280 });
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
			el("label", { class: "field" }, [el("span", { text: "文件夹路径" }), input]),
			el("p", { class: "ws-add-hint", text: "支持绝对路径或 ~ 开头的路径。添加后，文件浏览与新建终端会跟随当前活动工作区。" }),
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

export function openSessionMenu(anchor) {
	openMenu(
		anchor,
		[
			{ label: "重命名会话", icon: "pencil", onClick: () => ctx.actions.renameSession() },
			{ label: "导出为 HTML", icon: "download", onClick: () => ctx.actions.exportHtml() },
			{ label: "压缩上下文", icon: "layers", onClick: () => ctx.actions.compact() },
			"separator",
			{ label: "会话详情", icon: "info", onClick: () => ctx.actions.openConnectionInfo() },
		],
		{ align: "right" },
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
