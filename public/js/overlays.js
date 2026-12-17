// Floating UI: toasts, modal dialogs, anchored menus, inline prompts.
import { icon } from "./icons.js";
import { $, copyText, el } from "./util.js";

let toastHost = null;
let modalHost = null;

export function initOverlays() {
	toastHost = $("#toasts");
	modalHost = $("#overlays");
	document.addEventListener("keydown", (event) => {
		if (event.key !== "Escape" || event.isComposing || !hasOverlay()) return;
		event.preventDefault();
		event.stopPropagation();
		if (currentMenu) closeTopMenu(true);
		else closeTopModal();
	}, true);
}

export function hasOverlay() {
	return Boolean(currentMenu || modalStack.length);
}

export function toast(message, level = "info", timeout = 3200, action) {
	if (!toastHost) return;
	const node = el("div", { class: `toast ${level}` }, [
		el("span", { class: "toast-icon", html: icon(level === "error" ? "alert" : level === "warn" ? "alert" : "check-circle", 15) }),
		el("span", { class: "toast-text", text: message }),
	]);
	if (action) node.append(el("button", { class: "undo-action", type: "button", text: "撤销", onclick: action }));
	toastHost.append(node);
	requestAnimationFrame(() => node.classList.add("in"));
	const timer = setTimeout(() => {
		node.classList.remove("in");
		setTimeout(() => node.remove(), 220);
	}, timeout);
	node.addEventListener("click", () => {
		clearTimeout(timer);
		node.remove();
	});
}

// ------------------------------------------------------------------ menus

let currentMenu = null;

export function closeTopMenu(restoreFocus = false) {
	if (!currentMenu) return;
	const { anchor } = currentMenu;
	if (anchor instanceof Element && !currentMenu.point) anchor.setAttribute("aria-expanded", "false");
	for (const node of currentMenu.nodes) node.remove();
	document.removeEventListener("mousedown", currentMenu.onOutside, true);
	currentMenu = null;
	if (restoreFocus && anchor?.isConnected) anchor.focus({ preventScroll: true });
}

export function openMenu(anchor, items, options = {}) {
	const toggle = anchor instanceof Element && currentMenu?.anchor === anchor && !options.point;
	closeTopMenu();
	if (toggle) return null;
	const preferredWidth = options.width ?? 248;
	const point = options.point && Number.isFinite(options.point.x) && Number.isFinite(options.point.y) ? options.point : null;
	const anchorRect = anchor instanceof Element ? anchor.getBoundingClientRect() : null;
	const nodes = [];
	let submenu = null;
	let parentRow = null;

	const closeSubmenu = () => {
		if (!submenu) return;
		parentRow.setAttribute("aria-expanded", "false");
		const index = nodes.indexOf(submenu);
		if (index >= 0) nodes.splice(index, 1);
		submenu.remove();
		submenu = null;
	};

	const openSubmenu = (row, subItems) => {
		if (submenu && row === parentRow) return;
		closeSubmenu();
		parentRow = row;
		row.setAttribute("aria-expanded", "true");
		const rect = row.getBoundingClientRect();
		const subNode = buildMenu(subItems, { depth: 1 });
		document.body.append(subNode);
		const subRect = subNode.getBoundingClientRect();
		let left = rect.right + 6;
		if (left + subRect.width > window.innerWidth - 8) left = rect.left - subRect.width - 6;
		let top = rect.top - 6;
		if (top + subRect.height > window.innerHeight - 8) top = window.innerHeight - subRect.height - 8;
		subNode.style.left = `${Math.max(8, left)}px`;
		subNode.style.top = `${Math.max(8, top)}px`;
		subNode.classList.add("in");
		submenu = subNode;
		nodes.push(subNode);
	};

	function buildMenu(list, { depth }) {
		const node = el("div", { class: "menu", role: "menu" });
		node.style.setProperty("--menu-width", `${preferredWidth}px`);
		node.addEventListener("keydown", (event) => {
			if (event.isComposing) return;
			const { key } = event;
			if (key === "Tab") {
				closeTopMenu(true);
				return;
			}
			if (key === "ArrowLeft" && depth) {
				event.preventDefault();
				closeSubmenu();
				parentRow.focus();
				return;
			}
			if (key === "ArrowRight" && event.target.matches(".has-submenu")) {
				event.preventDefault();
				event.target.click();
				return;
			}
			if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(key)) return;
			event.preventDefault();
			const rows = Array.from(node.querySelectorAll("button:enabled"));
			const index = rows.indexOf(event.target);
			const next = key === "Home" ? 0 : key === "End" ? rows.length - 1 : index + (key === "ArrowDown" ? 1 : -1);
			if (!depth) closeSubmenu();
			rows[(next + rows.length) % rows.length]?.focus();
		});
		for (const item of list) {
			if (item === "separator") {
				node.append(el("div", { class: "menu-sep" }));
				continue;
			}
			const hasSubmenu = Array.isArray(item.submenu) && item.submenu.length > 0;
			const row = el(
				"button",
				{
					class: `menu-item${item.danger ? " danger" : ""}${item.checked ? " checked" : ""}${hasSubmenu ? " has-submenu" : ""}`,
					type: "button",
					role: "menuitem",
					"aria-haspopup": hasSubmenu ? "menu" : null,
					"aria-expanded": hasSubmenu ? "false" : null,
					disabled: item.disabled || false,
					title: item.title ?? [item.label, item.description, item.hint].filter(Boolean).join(" · "),
					onclick: () => {
						if (item.disabled) return;
						if (hasSubmenu) {
							openSubmenu(row, item.submenu);
							submenu.querySelector("button:enabled")?.focus();
							return;
						}
						closeTopMenu(true);
						item.onClick?.();
					},
					onmouseenter: () => {
						if (item.disabled) return;
						if (hasSubmenu) openSubmenu(row, item.submenu);
						else if (depth === 0) closeSubmenu();
					},
				},
				[
					el("span", { class: "menu-icon", html: item.icon ? icon(item.icon, 16) : item.checked ? icon("check", 16) : "" }),
					el("span", { class: "menu-label" }, [el("span", { text: item.label }), item.description ? el("small", { text: item.description }) : null]),
					item.hint ? el(item.hint.startsWith("Ctrl+") ? "kbd" : "span", { class: "menu-hint", text: item.hint }) : null,
					hasSubmenu ? el("span", { class: "menu-chevron", html: icon("chevron-right", 14) }) : null,
				],
			);
			node.append(row);
		}
		return node;
	}

	const root = buildMenu(items, { depth: 0 });
	document.body.append(root);
	nodes.push(root);
	const menuRect = root.getBoundingClientRect();
	let left;
	let top;
	if (point) {
		// Right-click menus open at the cursor and flip back inside the viewport near an edge.
		left = point.x;
		top = point.y;
		if (left + menuRect.width > window.innerWidth - 8) left = point.x - menuRect.width;
		if (top + menuRect.height > window.innerHeight - 8) top = point.y - menuRect.height;
	} else {
		left = options.align === "right" ? anchorRect.right - menuRect.width : anchorRect.left;
		top = options.up ? anchorRect.top - menuRect.height - 8 : anchorRect.bottom + 8;
		if (top + menuRect.height > window.innerHeight - 8) top = anchorRect.top - menuRect.height - 8;
	}
	left = Math.max(8, Math.min(left, window.innerWidth - menuRect.width - 8));
	top = Math.max(8, Math.min(top, window.innerHeight - menuRect.height - 8));
	root.style.left = `${left}px`;
	root.style.top = `${top}px`;
	root.classList.add("in");

	const onOutside = (event) => {
		if (anchor instanceof Element && anchor.contains(event.target)) return;
		if (nodes.some((node) => node.contains(event.target))) return;
		closeTopMenu();
	};
	document.addEventListener("mousedown", onOutside, true);
	currentMenu = { nodes, onOutside, anchor, point };
	if (anchor instanceof Element && !point) anchor.setAttribute("aria-expanded", "true");
	root.querySelector("button:enabled")?.focus({ preventScroll: true });
	return root;
}

/** Floating info card anchored to a trigger; clicking the same trigger again closes it. */
export function openPopover(anchor, content, options = {}) {
	if (currentMenu?.anchor === anchor) {
		closeTopMenu();
		return null;
	}
	closeTopMenu();
	const node = el("div", { class: `popover${options.className ? ` ${options.className}` : ""}`, role: "dialog" }, [content]);
	if (options.width) node.style.width = `${options.width}px`;
	document.body.append(node);
	const rect = anchor.getBoundingClientRect();
	const panelRect = node.getBoundingClientRect();
	let left;
	if (options.align === "right") left = rect.right - panelRect.width;
	else if (options.align === "center") left = rect.left + rect.width / 2 - panelRect.width / 2;
	else left = rect.left;
	left = Math.max(8, Math.min(left, window.innerWidth - panelRect.width - 8));
	let top = options.down ? rect.bottom + 10 : rect.top - panelRect.height - 10;
	top = Math.max(8, Math.min(top, window.innerHeight - panelRect.height - 8));
	node.style.left = `${left}px`;
	node.style.top = `${top}px`;
	node.classList.add("in");

	const onOutside = (event) => {
		if (anchor.contains(event.target)) return;
		if (node.contains(event.target)) return;
		closeTopMenu();
	};
	document.addEventListener("mousedown", onOutside, true);
	currentMenu = { nodes: [node], onOutside, anchor };
	anchor.setAttribute("aria-expanded", "true");
	return node;
}

// ------------------------------------------------------------------ modal

const modalStack = [];

export function openModal({ title, subtitle, content, footer, width = 560, onClose, className = "" }) {
	const previousFocus = document.activeElement;
	const panel = el("div", { class: `modal ${className}`.trim(), role: "dialog", "aria-modal": "true", "aria-label": title, tabindex: "-1" }, [
		el("header", { class: "modal-head" }, [
			el("div", { class: "modal-titles" }, [
				el("h2", { text: title }),
				subtitle ? el("p", { text: subtitle }) : null,
			]),
			el("button", { class: "icon-btn", type: "button", title: "关闭", html: icon("x", 16), onclick: () => close() }),
		]),
		el("div", { class: "modal-body" }, content),
		footer ? el("footer", { class: "modal-foot" }, footer) : null,
	]);
	panel.style.width = `${width}px`;

	const backdrop = el("div", { class: "modal-backdrop" }, [panel]);
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		const index = modalStack.indexOf(entry);
		if (index >= 0) modalStack.splice(index, 1);
		backdrop.remove();
		if (index === modalStack.length) {
			const parent = modalStack.at(-1)?.backdrop ?? document.querySelector(".app");
			parent.inert = false;
			if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
		}
		onClose?.();
	};
	const entry = { backdrop, close };
	backdrop.addEventListener("mousedown", (event) => {
		if (event.target === backdrop) close();
	});
	const parent = modalStack.at(-1)?.backdrop ?? document.querySelector(".app");
	parent.inert = true;
	modalHost.append(backdrop);
	modalStack.push(entry);
	panel.focus({ preventScroll: true });
	requestAnimationFrame(() => backdrop.classList.add("in"));
	return { close, panel, body: panel.querySelector(".modal-body") };
}

export function closeTopModal() {
	const top = modalStack.at(-1);
	if (!top) return false;
	top.close();
	return true;
}

export function confirmDialog({ title, message, confirmLabel = "确定", danger = false }) {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			resolve(value);
		};
		const { close } = openModal({
			title,
			content: el("p", { class: "confirm-text", text: message }),
			width: 420,
			footer: [
				el("button", {
					class: "btn ghost",
					type: "button",
					text: "取消",
					onclick: () => {
						finish(false);
						close();
					},
				}),
				el("button", {
					class: `btn ${danger ? "danger" : "primary"}`,
					type: "button",
					text: confirmLabel,
					onclick: () => {
						finish(true);
						close();
					},
				}),
			],
			onClose: () => finish(false),
		});
	});
}

export function askText({ title, label, value = "", placeholder = "", confirmLabel = "保存" }) {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (next) => {
			if (settled) return;
			settled = true;
			resolve(next);
		};
		const input = el("input", { class: "text-input", type: "text", value, placeholder });
		const submit = () => {
			const next = input.value.trim();
			finish(next || null);
			close();
		};
		const { close } = openModal({
			title,
			content: el("label", { class: "field" }, [label ? el("span", { text: label }) : null, input]),
			width: 440,
			footer: [
				el("button", {
					class: "btn ghost",
					type: "button",
					text: "取消",
					onclick: () => {
						finish(null);
						close();
					},
				}),
				el("button", { class: "btn primary", type: "button", text: confirmLabel, onclick: submit }),
			],
			onClose: () => finish(null),
		});
		setTimeout(() => {
			input.focus();
			input.select();
		}, 30);
		input.addEventListener("keydown", (event) => {
			if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) submit();
		});
	});
}

export function copyWithToast(text, label = "已复制") {
	void copyText(text).then((ok) => toast(ok ? label : "复制失败", ok ? "success" : "error"));
}
