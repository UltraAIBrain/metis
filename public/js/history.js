import { api } from "./api.js";
import { ctx } from "./context.js";
import { openModal, toast } from "./overlays.js";
import { sessionFlags, store } from "./store.js";
import { el, formatStamp, pathKey } from "./util.js";

export async function openHistory(view) {
	const trash = view === "trash";
	const archive = view === "archive";
	const demo = store.mode === "demo";
	let items;
	try {
		items = (await api.history(trash)).sessions;
	} catch (error) {
		toast(error.message, "error");
		return;
	}
	if (archive) items = items.filter(item => sessionFlags.has("archived", item.id));
	const selected = new Set();
	const list = el("div", { class: "history-list" });
	const toggle = el("input", { type: "checkbox" });
	const count = el("span");
	const button = (text, onclick, style = "") => el("button", { type: "button", class: "btn " + style, text, onclick });
	const chosen = () => items.filter(item => selected.has(item.path));
	const changeArchive = button(archive ? "取消归档" : "归档", () => {
		for (const item of chosen()) {
			sessionFlags.set("archived", item.id, !archive);
			if (!archive) sessionFlags.set("unread", item.id, false);
		}
		ctx.render.sidebar();
		modal.close();
		toast(archive ? "已取消归档" : "已归档", "success");
	});
	async function move(clear) {
		const targets = clear ? items : chosen();
		if (await ctx.actions.changeHistory(targets, trash, clear)) modal.close();
	}
	const moveButton = button(trash ? "恢复" : "移入回收站", () => move(false), trash ? "primary" : "danger");
	function sync() {
		toggle.checked = items.length > 0 && selected.size === items.length;
		toggle.indeterminate = selected.size > 0 && selected.size < items.length;
		count.textContent = "已选 " + selected.size + " / " + items.length;
		moveButton.disabled = changeArchive.disabled = selected.size === 0;
	}
	toggle.onchange = () => {
		for (const input of list.querySelectorAll("input")) {
			input.checked = toggle.checked;
			if (toggle.checked) selected.add(input.value);
			else selected.delete(input.value);
		}
		sync();
	};
	for (const item of items) {
		const ws = store.workspaces.find(ws => pathKey(ws.cwd) === pathKey(item.cwd));
		const input = el("input", { type: "checkbox", value: item.path, onchange: () => {
			if (input.checked) selected.add(item.path);
			else selected.delete(item.path);
			sync();
		} });
		const flags = [item.id === store.state.sessionId && "当前", sessionFlags.has("archived", item.id) && "已归档"].filter(Boolean);
		list.append(el("label", { class: "history-item", title: item.cwd }, [
			input, el("span", {}, [
				el("strong", { text: item.title }),
				el("small", { text: [ws?.name ?? item.cwd, formatStamp(item.updatedAt), ...flags].join(" · ") }),
			]),
		]));
	}
	sync();
	const modal = openModal({
		title: trash ? "回收站" : archive ? "已归档" : "会话管理",
		subtitle: demo ? "演示记录仅保存在内存中" : trash ? "恢复到原工作区，保留原有归档状态" : "所有已添加的工作区",
		content: items.length ? [
			el("label", { class: "history-item" }, [toggle, "全选", count]), list,
		] : el("p", { text: trash ? "回收站为空" : "暂无会话" }),
		footer: items.length ? [
			!trash && !archive ? button("清空历史", () => move(true), "ghost") : null,
			!trash ? changeArchive : null, moveButton,
		] : null,
	});
}
