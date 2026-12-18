// User actions: session lifecycle, model/thinking selection, menus, dialogs.
import { openHistory } from "./history.js";
import { api, workerId } from "./api.js";
import { revealMessage, clearDraft, focusComposer, insertText, openRawMessage, openSearch } from "./chat.js";
import { ctx } from "./context.js";
import { icon } from "./icons.js";
import { closeFloatingSidebar, floatingRail } from "./panels.js";
import { askText, confirmDialog, copyWithToast, openMenu, openModal, toast } from "./overlays.js";
import { openRailTab, openWorkspaceFiles, toggleRail } from "./rail.js";
import { syncExtensionRequests } from "./extensions.js";
import { openAddWorkspaceDialog, openConnectionInfo, openSessionMenu } from "./sidebar.js";
import { applySnapshot, FONT_SCALES, policyLabel, sessionFlags, setPolicy, setFontScale as applyFontScale, setTheme as applyTheme, store } from "./store.js";
import { openEntryJson, revealInTrace } from "./trace.js";
import { el, formatNumber, pathKey } from "./util.js";

const THINKING_LABELS = { off: "关闭", minimal: "极简", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最大" };

function toastError(error) {
	toast(error?.message ?? String(error), "error");
}

function applyServerSnapshot(payload) {
	if (!payload || payload.state === undefined) return false;
	if (!applySnapshot(payload)) return false;
	syncExtensionRequests(store.extensionRequests);
	ctx.render.all();
	return true;
}

export const actions = {
	openHistory,
	addFolder: openAddWorkspaceDialog,

	async preferences(changes) {
		try {
			const result = await api.preferences(changes);
			applyServerSnapshot(result);
			toast("设置已保存", "success");
			return true;
		} catch (error) {
			toastError(error);
			return false;
		}
	},

	showToast: (text, level = "info") => toast(text, level),
	copy: (text) => copyWithToast(text),

	setTab(tab) {
		if (!store.workspace.cwd) tab = "chat";
		store.ui.tab = tab === "trace" ? "trace" : "chat";
		ctx.render.tabs();
		ctx.render.allViews?.();
		if (store.ui.tab === "trace") ctx.render.trace();
		else ctx.render.transcript();
	},

	toggleRail,

	focusComposer() {
		if (!store.workspace.cwd) return;
		closeFloatingSidebar();
		if (floatingRail.matches && !store.ui.railCollapsed) toggleRail();
		if (store.ui.tab !== "chat") this.setTab("chat");
		focusComposer();
	},

	insertText(text) {
		this.focusComposer();
		insertText(text);
	},

	scrollToEntry(id) {
		closeFloatingSidebar();
		if (floatingRail.matches && !store.ui.railCollapsed) toggleRail();
		this.setTab("chat");
		requestAnimationFrame(() => {
			revealMessage(id);
			const node = [...document.querySelectorAll("[data-entry-id]")].find((item) => item.dataset.entryId === String(id));
			if (!node) return;
			const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
			node.scrollIntoView({ block: "center", behavior: reduced ? "instant" : "smooth" });
			if (reduced) return;
			node.animate(
				[
					{ background: "color-mix(in srgb, var(--accent) 10%, transparent)" },
					{ background: "transparent" },
				],
				{ duration: 1400, easing: "ease-out" },
			);
		});
	},

	revealInTrace,
	openEntryJson,
	openRawMessage,
	openSearch,
	openWorkspaceFiles,
	openConnectionInfo,
	openSessionMenu,

	/** 新建会话：先选择工作区（或添加工作区）。 */
	newSession(anchor) {
		if (!store.workspaces.length) return openAddWorkspaceDialog();
		const fallback = document.querySelector(".new-session") ?? document.querySelector(".tb-left");
		const target = anchor instanceof Element ? anchor : fallback;
		const workspaces = store.workspaces?.length
			? store.workspaces
			: store.workspace?.cwd
				? [{ cwd: store.workspace.cwd, name: store.workspace.name || "工作区", isDefault: true, exists: true }]
				: [];
		const items = workspaces.map((ws) => ({
			label: ws.name,
			icon: "folder",
			description: ws.cwd,
			hint: pathKey(ws.cwd) === pathKey(store.workspace.cwd) ? "当前" : ws.isDefault ? "默认" : "",
			disabled: !ws.exists,
			onClick: () => void this.newSessionInWorkspace(ws.cwd),
		}));
		if (items.length) items.push("separator");
		items.push({ label: "添加工作区…", icon: "plus", onClick: () => openAddWorkspaceDialog() });
		if (target) openMenu(target, items, { width: 320 });
	},

	async newSessionInWorkspace(workspaceCwd) {
		if (!workspaceCwd) return;
		store.ui.sessionTree.collapsed.delete(pathKey(workspaceCwd));
		try {
			const result = await api.newSession(workspaceCwd);
			if (!applyServerSnapshot(result)) return;
			clearDraft();
			const ws = store.workspaces.find((item) => pathKey(item.cwd) === pathKey(workspaceCwd));
			toast(`已在「${ws?.name ?? workspaceCwd}」创建新会话`, "success");
			this.focusComposer();
		} catch (error) {
			toastError(error);
		}
	},

	async addWorkspace(path) {
		const known = new Set((store.workspaces ?? []).map((ws) => pathKey(ws.cwd)));
		const result = await api.addWorkspace(path);
		const added = (result.workspaces ?? []).find((ws) => !known.has(pathKey(ws.cwd)));
		if (!applyServerSnapshot(result)) return result;
		if (added && !store.workspace.cwd) await this.newSessionInWorkspace(added.cwd);
		toast(added ? `已添加工作区「${added.name}」` : "已添加工作区", "success");
		return result;
	},

	async removeWorkspace(ws) {
		if (!ws?.cwd) return;
		const ok = await confirmDialog({
			title: "移除工作区",
			message: `从左侧移除工作区「${ws.name}」？不会删除该文件夹及其会话文件。`,
			confirmLabel: "移除",
			danger: true,
		});
		if (!ok) return;
		try {
			const result = await api.removeWorkspace(ws.cwd);
			if (applyServerSnapshot(result)) toast(`已移除工作区「${ws.name}」`, "success");
		} catch (error) {
			toastError(error);
		}
	},

	async renameWorkspace(ws) {
		if (!ws?.cwd) return;
		const name = await askText({
			title: "重命名工作区",
			label: "工作区名称",
			value: ws.name ?? "",
			placeholder: "例如：metis / 前端项目",
		});
		if (!name || name.trim() === ws.name) return;
		try {
			const result = await api.renameWorkspace(ws.cwd, name.trim());
			if (applyServerSnapshot(result)) toast("已重命名工作区", "success");
		} catch (error) {
			toastError(error);
		}
	},

	async revealPath(path) {
		if (!path) return;
		try {
			await api.revealPath(path);
		} catch (error) {
			toastError(error);
		}
	},

	async deleteSession(session) {
		return this.changeHistory([resolveSession(session)], false);
	},

	async changeHistory(items, restore, clear = false) {
		const paths = items.map(item => item.path);
		if (!paths.length || paths.some(path => !path)) return false;
		if (!restore) {
			const subject = items.length === 1 ? "「" + items[0].title + "」" : items.length + " 条会话";
			const active = items.some(item => item.id === store.state.sessionId);
			const ok = await confirmDialog({
				title: clear ? "清空历史" : "移入回收站",
				message: (clear ? "将所有已添加工作区中的 " : "将") + subject + "移入回收站？可随时恢复。" +
					(active ? " 当前会话会关闭，未发送的草稿将丢失。" : ""),
				confirmLabel: "移入回收站", danger: true,
			});
			if (!ok) return false;
		}
		try {
			const result = await api.changeHistory(paths, restore);
			applyServerSnapshot(result);
			if (result.active) this.focusComposer();
			if (restore) toast("已恢复 " + paths.length + " 条会话", "success");
			else toast("已移入回收站 · " + paths.length + " 条", "success", 8000,
				() => this.changeHistory(result.moved.map(path => ({ path })), true));
			return true;
		} catch (error) {
			toastError(error);
			return false;
		}
	},

	togglePinSession(session) {
		const target = resolveSession(session);
		if (!target.id) return;
		const pinned = sessionFlags.toggle("pinned", target.id);
		ctx.render.sidebar();
		toast(pinned ? "已置顶会话" : "已取消置顶", "success", 1600);
	},

	toggleUnreadSession(session) {
		const target = resolveSession(session);
		if (!target.id) return;
		const unread = sessionFlags.toggle("unread", target.id);
		ctx.render.sidebar();
		toast(unread ? "已标为未读" : "已标为已读", "success", 1600);
	},

	toggleArchiveSession(session) {
		const target = resolveSession(session);
		if (!target.id) return;
		const archived = sessionFlags.toggle("archived", target.id);
		if (archived) sessionFlags.set("unread", target.id, false);
		ctx.render.sidebar();
		toast(
			archived
				? store.ui.sessionTree.showArchived
					? "已归档会话"
					: "已归档会话，可在筛选菜单中显示已归档"
				: "已取消归档",
			"success",
			2000,
		);
	},

	async switchSession(path) {
		const target = store.sessions.find((item) => pathKey(item.path) === pathKey(path));
		if (target?.id) sessionFlags.set("unread", target.id, false);
		try {
			const result = await api.switchSession(path);
			if (!applyServerSnapshot(result)) return;
			clearDraft();
			this.focusComposer();
			toast("已切换会话", "success");
		} catch (error) {
			toastError(error);
		}
	},

	async renameSession(session) {
		const target = resolveSession(session);
		const active = !target.id || target.id === store.state.sessionId;
		if (!active && store.mode === "demo") {
			toast("演示模式只能重命名当前会话；连接真实 pi 后可重命名历史会话。", "info");
			return;
		}
		if (!active) {
			// set_session_name only applies to the current session, so pi has to switch to it first.
			const ok = await confirmDialog({
				title: "重命名会话",
				message: `「${target.title || target.id}」不是当前会话，重命名前需要先切换到它。继续？`,
				confirmLabel: "切换并重命名",
			});
			if (!ok) return;
		}
		const name = await askText({
			title: "重命名会话",
			label: "会话名称",
			value: active ? store.state.sessionName ?? "" : target.title ?? "",
			placeholder: "例如：SSE 改造 / 额度表索引",
		});
		if (!name) return;
		try {
			if (!active) {
				const switched = await api.switchSession(target.path);
				if (!applyServerSnapshot(switched)) return;
				clearDraft();
			}
			await api.renameSession(name);
			store.state = { ...store.state, sessionName: name };
			ctx.render.header();
			ctx.render.sidebar();
			toast("已重命名", "success");
		} catch (error) {
			toastError(error);
		}
	},

	async forkSession(session) {
		const target = resolveSession(session);
		if (store.mode === "demo") {
			toast("演示模式不支持分叉会话；连接真实 pi 后可用。", "info");
			return;
		}
		const active = !target.id || target.id === store.state.sessionId;
		if (!active) {
			// Forking another session means switching to it first; the fork then becomes the active session.
			const ok = await confirmDialog({
				title: "分叉会话",
				message: `分叉「${target.title || target.id}」前需要先切换到它，分叉出的新会话会成为当前会话。继续？`,
				confirmLabel: "切换并分叉",
			});
			if (!ok) return;
		}
		try {
			if (!active) {
				const switched = await api.switchSession(target.path);
				if (!applyServerSnapshot(switched)) return;
				clearDraft();
			}
			const result = await api.forkSession();
			if (!applyServerSnapshot(result)) return;
			clearDraft();
			ctx.render.trace?.();
			toast("已分叉出新会话", "success");
			this.focusComposer();
		} catch (error) {
			toastError(error);
		}
	},

	async exportHtml() {
		try {
			const result = await api.exportHtml();
			if (result.path) {
				openModal({
					title: "会话已导出",
					subtitle: "HTML 文件由 pi 生成，已保存到会话目录的 exports 文件夹。",
					width: 620,
					content: el("pre", { class: "file-preview", text: result.path }),
					footer: [
						el("button", { class: "btn", type: "button", text: "复制路径", onclick: () => copyWithToast(result.path) }),
						result.file
							? el("a", {
									class: "btn primary",
									href: `/api/export/download?file=${encodeURIComponent(result.file)}`,
									text: "下载 HTML",
								})
							: null,
					],
				});
			} else {
				toast("导出完成", "success");
			}
		} catch (error) {
			toastError(error);
		}
	},

	async compact() {
		const ok = await confirmDialog({
			title: "压缩上下文",
			message: "pi 会把较早的对话总结成摘要并保留最近的消息，压缩后模型将只看到摘要。继续吗？",
			confirmLabel: "开始压缩",
		});
		if (!ok) return;
		toast("正在压缩上下文…", "info");
		try {
			await api.compact();
			toast("压缩完成", "success");
		} catch (error) {
			toastError(error);
		}
	},

	async clearQueue() {
		try {
			await api.clearQueue();
			store.queue = { steering: [], followUp: [] };
			ctx.render.composer();
			ctx.render.header();
			toast("已清空排队消息", "info");
		} catch (error) {
			toastError(error);
		}
	},

	async setModel(provider, modelId) {
		try {
			await api.setModel(provider, modelId);
			toast("模型已切换", "success", 1600);
		} catch (error) {
			toastError(error);
		}
	},

	async setThinking(level) {
		try {
			await api.setThinking(level);
			store.state = { ...store.state, thinkingLevel: level };
			ctx.render.composer();
			ctx.render.header();
		} catch (error) {
			toastError(error);
		}
	},

	async applyPolicy(policy) {
		const cwd = store.workspace.cwd;
		try {
			await api.setPolicy(policy, cwd);
			if (store.workspace.cwd !== cwd) return;
			setPolicy(policy);
		} catch (error) { return toastError(error); }
		ctx.render.header();
		ctx.render.composer();
		ctx.render.sidebar();
		ctx.render.rail?.();
		const description =
			policy === "readonly"
				? "只读：要求模型不写入、不执行，终端已锁定"
				: policy === "plan"
					? "计划模式：要求模型先给方案再动手"
					: "完全权限：可直接读写与执行";
		toast(description, "info", 2000);
	},

	// ---------------------------------------------------------------- menus

	openModelMenu(anchor) {
		const groups = new Map();
		for (const model of store.models) {
			const provider = model.provider ?? "其他";
			if (!groups.has(provider)) groups.set(provider, []);
			groups.get(provider).push(model);
		}
		const current = store.state.model;
		const items = [];
		for (const [provider, models] of groups) {
			items.push({ label: provider, icon: "cpu", disabled: true });
			for (const model of models) {
				items.push({
					label: model.name ?? model.id,
					description: `${formatNumber(model.contextWindow ?? 0)} 上下文${model.reasoning ? " · 支持思考" : ""}`,
					checked: current?.id === model.id && current?.provider === model.provider,
					onClick: () => void this.setModel(model.provider, model.id),
				});
			}
		}
		items.push("separator", { label: "思考等级", icon: "cpu", disabled: true });
		const levels = availableLevels(current);
		for (const level of levels) {
			items.push({
				label: THINKING_LABELS[level] ?? level,
				checked: store.state.thinkingLevel === level,
				onClick: () => void this.setThinking(level),
			});
		}
		openMenu(anchor, items, { up: true, align: "right", width: 300 });
	},

	openPolicyMenu(anchor) {
		const options = [
			{ value: "full", label: "完全权限", description: "直接读写文件、执行命令", icon: "lock" },
			{ value: "plan", label: "计划模式", description: "先给方案，确认后再执行", icon: "list" },
			{ value: "readonly", label: "只读模式", description: "只分析，不写入、不执行", icon: "eye" },
		];
		openMenu(
			anchor,
			options.map((option) => ({
				label: option.label,
				description: option.description,
				icon: option.icon,
				checked: store.policy === option.value,
				onClick: () => void this.applyPolicy(option.value),
			})),
			{ up: true, width: 260 },
		);
	},

	openPlusMenu(anchor) {
		openMenu(
			anchor,
			[
				{ label: "新建会话", icon: "plus", onClick: () => void this.newSession() },
				{
					label: "附加图片",
					icon: "image",
					onClick: () => {
						const input = document.querySelector(".composer input[type=file]");
						input?.click();
					},
				},
				"separator",
				{ label: "文件浏览", icon: "folder", hint: "Ctrl+Shift+F", onClick: () => void this.openWorkspaceFiles() },
				{ label: "终端", icon: "terminal", hint: "Ctrl+`", onClick: () => openRailTab("terminal") },
				"separator",
				{ label: "压缩上下文", icon: "layers", onClick: () => void this.compact() },
				{ label: "清空队列", icon: "trash", onClick: () => void this.clearQueue() },
			],
			{ up: true, width: 250 },
		);
	},

	openChatMenu(anchor) {
		openMenu(
			anchor,
			[
				{ label: "搜索当前会话", icon: "search", onClick: () => this.openSearch() },
				{ label: "移入回收站", icon: "trash", danger: true, disabled: Boolean(workerId) || store.running ||
					!store.sessions.some(item => item.id === store.state.sessionId), onClick: () => this.deleteSession() },
				{ label: "重命名会话", icon: "pencil", onClick: () => void this.renameSession() },
				{ label: "导出为 HTML", icon: "download", onClick: () => void this.exportHtml() },
				"separator",
				{ label: "压缩上下文", icon: "layers", onClick: () => void this.compact() },
				{ label: "清空排队消息", icon: "trash", onClick: () => void this.clearQueue() },
				"separator",
				{ label: "切换主题", icon: store.ui.theme === "dark" ? "sun" : "moon", onClick: () => this.toggleTheme() },
				{ label: "会话信息", icon: "info", onClick: () => this.openConnectionInfo() },
			],
			{ align: "right", width: 250 },
		);
	},

	openWorkers() {
		const list = el("div", { class: "history-list" });
		let busy = false;
		const update = async body => {
			if (busy) return;
			busy = true;
			try {
				const { workers, limit, lowMemory } = await api.workers(body);
				const reason = !limit ? "当前配置已关闭并行会话" : lowMemory ? "内存不足，暂时无法新建并行会话" :
					workers.length >= limit ? "并行会话已达上限" : "";
				create.disabled = !!reason || !store.workspace.cwd;
				create.title = reason;
				list.replaceChildren(...workers.map((w, i) => {
					const status = w.recovery || (w.pending ? "等待确认" : w.running ? "运行中" : w.cwd ? "空闲" : "正在启动");
					return el("div", { class: "history-item" }, [
						el("span", {}, [
							el("strong", { text: w.name || "并行会话 " + (i + 1) }),
							el("small", { text: status + " · " + w.cwd }),
						]),
						el("a", { class: "btn", text: "打开", target: "_blank", rel: "noopener", href: "/?worker=" + w.id }),
						el("button", { class: "btn", text: w.running ? "停止" : "关闭", disabled: !w.cwd,
							onclick: () => update({ id: w.id, action: w.running ? "abort" : "close" }) }),
					]);
				}));
				if (reason) list.append(el("p", { text: reason }));
				else if (!workers.length) list.append(el("p", { text: "暂无并行会话。新建后点击“打开”，在独立标签中发送任务。" }));
			} catch (error) { toastError(error); }
			finally { busy = false; }
		};
		const create = el("button", { class: "btn primary", text: "在当前工作区新建", disabled: true,
			onclick: () => update({ action: "start", cwd: store.workspace.cwd }) });
		openModal({
			title: "并行会话",
			subtitle: "关闭标签后任务继续运行。断开连接的空闲会话会自动回收。",
			content: list,
			footer: [
				el("button", { class: "btn", text: "刷新", onclick: () => update() }),
				create,
			],
		});
		void update();
	},

	openMoreMenu(anchor) {
		openMenu(
			anchor,
			[
				...(workerId ? [] : [
					{ label: "并行会话", icon: "layers", onClick: () => this.openWorkers() },
					{ label: "会话管理", icon: "clock", onClick: () => this.openHistory("all") },
					{ label: "已归档", icon: "archive", onClick: () => this.openHistory("archive") },
					{ label: "回收站", icon: "trash", onClick: () => this.openHistory("trash") },
					"separator",
				]),
				{ label: "文件浏览", icon: "folder", hint: "Ctrl+Shift+F", onClick: () => void this.openWorkspaceFiles() },
				{ label: "终端", icon: "terminal", hint: "Ctrl+`", onClick: () => openRailTab("terminal") },
				"separator",
				{ label: "技能与指令", icon: "book", onClick: () => this.openCommands() },
				{ label: "插件与能力", icon: "puzzle", onClick: () => this.openPlugins() },
				{ label: "设置", icon: "settings", onClick: () => this.openSettings() },
				"separator",
				{ label: "切换主题", icon: store.ui.theme === "dark" ? "sun" : "moon", onClick: () => this.toggleTheme() },
				{ label: "关于 pi web", icon: "info", onClick: () => this.openAbout() },
			],
			{ width: 250 },
		);
	},

	// ---------------------------------------------------------------- dialogs

	openCommands() {
		const commands = store.commands ?? [];
		const content = el("div", { class: "palette-list", style: { maxHeight: "50vh" } });
		const items = commands.length
			? commands.map((command) =>
					el(
						"button",
						{
							class: "palette-item",
							type: "button",
							onclick: () => {
								modal.close();
								this.insertText(`/${command.name} `);
							},
						},
						[
							el("span", { html: icon(command.source === "skill" ? "book" : command.source === "extension" ? "puzzle" : "zap", 14) }),
							el("span", { class: "path", text: `/${command.name}`, style: { direction: "ltr" } }),
							el("span", { class: "hint", text: command.source ?? "" }),
						],
					),
				)
			: [el("div", { class: "palette-empty", text: "当前没有可用的技能或指令" })];
		content.append(...items);
		const modal = openModal({
			title: "技能与指令",
			subtitle: "选择后会插入到输入框，可继续补充参数",
			width: 620,
			content,
		});
	},

	openPlugins() {
		const tools = Array.isArray(store.state.tools) ? store.state.tools : [];
		const content = el("div", {}, [
			el("div", { class: "rail-section-head", text: "已加载工具" }),
			el(
				"div",
				{ class: "file-list" },
				tools.length
					? tools.map((tool) => {
							const name = typeof tool === "string" ? tool : tool.name;
							const description = typeof tool === "string" ? "" : tool.description ?? "";
							return el("div", { class: "file-row" }, [
								el("span", { html: icon("wrench", 14) }),
								el("span", { class: "name", text: name ?? "tool" }),
								el("span", { class: "size", text: String(description).slice(0, 40) }),
							]);
						})
					: [el("div", { class: "rail-empty", text: "pi 未在状态里暴露工具列表；技能与指令可在「技能」中查看。" })],
			),
			el("div", { class: "rail-section-head", style: { marginTop: "16px" }, text: "模型" }),
			el(
				"div",
				{ class: "file-list" },
				(store.models ?? []).map((model) =>
					el("div", { class: "file-row" }, [
						el("span", { html: icon("cpu", 14) }),
						el("span", { class: "name", text: `${model.provider}/${model.name ?? model.id}` }),
						el("span", { class: "size", text: model.reasoning ? "思考" : "文本" }),
					]),
				),
			),
			el("div", { class: "rail-section-head", style: { marginTop: "16px" }, text: "指令与技能" }),
			el(
				"div",
				{ class: "file-list" },
				(store.commands ?? []).map((command) =>
					el("div", { class: "file-row" }, [
						el("span", { html: icon("book", 14) }),
						el("span", { class: "name", text: `/${command.name}` }),
						el("span", { class: "size", text: command.source ?? "" }),
					]),
				),
			),
		]);
		openModal({ title: "插件与能力", subtitle: "来自当前 pi 会话的运行时清单", width: 720, content });
	},

	openSettings() {
		// Update the chip highlight in place so switching theme/font/policy does not flicker the modal.
		const syncSettingsChips = () => {
			const panel = modal?.panel;
			if (!panel) return;
			for (const chip of panel.querySelectorAll(".thinking-chip")) {
				const text = chip.textContent.trim();
				const percent = /^(\d+)%$/.exec(text);
				const active = percent
					? Math.round(store.ui.fontScale * 100) === Number(percent[1])
					: text === "浅色"
						? store.ui.theme === "light"
						: text === "深色"
							? store.ui.theme === "dark"
							: policyLabel(store.policy) === text;
				chip.classList.toggle("active", active);
			}
		};
		const body = el("div", { class: "settings-options" }, [
			el("div", { class: "rail-section-head", text: "启动时" }),
			el("div", { class: "thinking-row" }, [["blank", "空白会话"], ["resume", "恢复上次会话"], ["choose", "选择工作区"]].map(([value, label]) =>
				el("button", { class: "btn" + (store.startup === value ? " primary" : ""), type: "button", text: label,
					onclick: async (event) => {
						const button = event.currentTarget;
						if (await this.preferences({ startup: value })) {
							for (const item of button.parentNode?.children ?? []) item.classList.toggle("primary", item === button);
						}
					},
				}))),
			el("div", { class: "rail-section-head", text: "外观" }),
			el("div", { class: "thinking-row" }, [
				el("button", {
					class: `thinking-chip${store.ui.theme === "light" ? " active" : ""}`,
					type: "button",
					text: "浅色",
					onclick: () => {
						ctx.actions.setTheme("light");
						syncSettingsChips();
					},
				}),
				el("button", {
					class: `thinking-chip${store.ui.theme === "dark" ? " active" : ""}`,
					type: "button",
					text: "深色",
					onclick: () => {
						ctx.actions.setTheme("dark");
						syncSettingsChips();
					},
				}),
			]),
			el("div", { class: "rail-section-head", text: "界面字号（默认 100%）" }),
			el(
				"div",
				{ class: "thinking-row font-sizes" },
				FONT_SCALES.map((size) =>
					el("button", {
						class: `thinking-chip${store.ui.fontScale === size ? " active" : ""}`,
						type: "button",
						text: `${Math.round(size * 100)}%`,
						onclick: () => {
							applyFontScale(size);
							syncSettingsChips();
						},
					}),
				),
			),
			el("div", { class: "rail-section-head", text: "当前工作区的运行策略" }),
			el("div", { class: "thinking-row" },
				["full", "plan", "readonly"].map((value) =>
					el("button", {
						class: `thinking-chip${store.policy === value ? " active" : ""}`,
						type: "button",
						text: policyLabel(value),
						onclick: () => {
							void this.applyPolicy(value).then(syncSettingsChips);
						},
					}),
				),
			),
			el("div", { class: "rail-section-head", text: "诊断" }),
			el("div", { class: "info-card" }, [
				el("div", { class: "info-row" }, [el("span", { class: "k", text: "可执行" }), el("span", { class: "v", text: store.binary || "演示模式" })]),
				el("div", { class: "info-row" }, [el("span", { class: "k", text: "工作区" }), el("span", { class: "v", text: store.workspace.cwd })]),
				el("div", { class: "info-row" }, [el("span", { class: "k", text: "会话目录" }), el("span", { class: "v", text: store.sessionDir })]),
			]),
		]);
		const modal = openModal({
			title: "设置",
			width: 640,
			content: body,
			footer: [
				el("button", {
					class: "btn",
					type: "button",
					text: "复制诊断信息",
					onclick: () =>
						copyWithToast(
							JSON.stringify(
								{
									mode: store.mode,
									binary: store.binary,
									workspace: store.workspace,
									sessionDir: store.sessionDir,
									sessionId: store.state.sessionId,
									model: store.state.model,
									policy: store.policy,
								},
								null,
								2,
							),
							"诊断信息已复制",
						),
				}),
			],
		});
	},

	openMoreTools() {
		const tools = [
			{ icon: "download", label: "导出会话 HTML", onClick: () => void this.exportHtml() },
			{ icon: "layers", label: "压缩上下文", onClick: () => void this.compact() },
			{ icon: "book", label: "技能与指令", onClick: () => this.openCommands() },
			{ icon: "puzzle", label: "插件与能力", onClick: () => this.openPlugins() },
			{ icon: "chart", label: "会话统计", onClick: () => openRailTab("info") },
			{ icon: "settings", label: "设置", onClick: () => this.openSettings() },
			{ icon: "folder", label: "文件浏览", onClick: () => void this.openWorkspaceFiles() },
			{ icon: "terminal", label: "终端", onClick: () => openRailTab("terminal") },
		];
		const modal = openModal({
			title: "更多工具",
			subtitle: "常用操作与诊断入口",
			width: 640,
			content: el(
				"div",
				{ class: "quick-list", style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" } },
				tools.map((tool) =>
					el("button", {
						class: "quick-card",
						type: "button",
						onclick: () => {
							modal.close();
							tool.onClick();
						},
					}, [
						el("span", { class: "quick-tile tools", html: icon(tool.icon, 15) }),
						el("span", { class: "quick-text" }, [el("b", { text: tool.label })]),
					]),
				),
			),
		});
	},

	openAbout() {
		openModal({
			title: "pi web",
			subtitle: "为 pi coding agent 打造的本地工作台",
			width: 560,
			content: el("div", { class: "info-card" }, [
				infoLine("界面", "sessions · transcript · trajectory · tools"),
				infoLine("协议", "pi --mode rpc（JSONL over stdio）"),
				infoLine("服务", "Node 22 原生 HTTP + SSE，零运行时依赖"),
				infoLine("模式", store.mode === "demo" ? "演示模式（未连接 pi）" : "已连接真实 pi"),
			]),
		});
	},

	async toggleTheme() {
		this.setTheme(store.ui.theme === "dark" ? "light" : "dark");
	},

	setTheme(theme) {
		applyTheme(theme);
		ctx.render.chrome?.();
	},

	setFontScale(scale) {
		applyFontScale(scale);
		ctx.render.chrome?.();
		toast(`界面字号已调整为 ${Math.round(store.ui.fontScale * 100)}%`, "success", 1600);
	},
};

function resolveSession(session) {
	if (session?.id) return session;
	const found = store.sessions.find((item) => item.id === store.state.sessionId);
	if (found) return found;
	return {
		id: String(store.state.sessionId ?? ""),
		path: String(store.state.sessionFile ?? ""),
		cwd: store.workspace.cwd,
		title: store.state.sessionName ?? "",
	};
}

function availableLevels(model) {
	const map = model?.thinkingLevelMap;
	if (map && typeof map === "object") {
		const levels = Object.keys(map).filter((level) => map[level] !== null);
		if (levels.length) return levels;
	}
	return ["off", "low", "medium", "high"];
}

function infoLine(key, value) {
	return el("div", { class: "info-row" }, [el("span", { class: "k", text: key }), el("span", { class: "v", text: value, style: { fontFamily: "var(--font)" } })]);
}
