// Interactive local terminal: persistent shell session, inline prompt, ANSI output and readline-style keys.
import { api, scoped, runTerminal } from "./api.js";
import { icon } from "./icons.js";
import { store } from "./store.js";
import { el, isNearBottom } from "./util.js";

const HISTORY_KEY = "pi-web-term-history";
const MAX_HISTORY = 500;
const MAX_ENTRIES = 400;
const MAX_OUTPUT_LINES = 4000;
const MAX_COMPLETIONS = 200;

const ANSI_BASIC = [
	"var(--ansi-black)",
	"var(--ansi-red)",
	"var(--ansi-green)",
	"var(--ansi-yellow)",
	"var(--ansi-blue)",
	"var(--ansi-magenta)",
	"var(--ansi-cyan)",
	"var(--ansi-white)",
];
const ANSI_BRIGHT = [
	"var(--ansi-bright-black)",
	"var(--ansi-bright-red)",
	"var(--ansi-bright-green)",
	"var(--ansi-bright-yellow)",
	"var(--ansi-bright-blue)",
	"var(--ansi-bright-magenta)",
	"var(--ansi-bright-cyan)",
	"var(--ansi-bright-white)",
];

function hexColor(r, g, b) {
	const part = (value) => Math.max(0, Math.min(255, Math.round(Number(value) || 0))).toString(16).padStart(2, "0");
	return `#${part(r)}${part(g)}${part(b)}`;
}

function paletteColor(index) {
	const n = Math.max(0, Math.min(255, Math.trunc(index)));
	if (n < 8) return ANSI_BASIC[n];
	if (n < 16) return ANSI_BRIGHT[n - 8];
	if (n < 232) {
		const steps = [0, 95, 135, 175, 215, 255];
		const i = n - 16;
		return hexColor(steps[Math.floor(i / 36)], steps[Math.floor(i / 6) % 6], steps[i % 6]);
	}
	const gray = 8 + (n - 232) * 10;
	return hexColor(gray, gray, gray);
}

function blankCell() {
	return { ch: " ", cls: "", fg: null, bg: null };
}

function readExtendedColor(codes, index) {
	const mode = codes[index + 1];
	if (mode === 5) {
		const value = Number(codes[index + 2]);
		if (!Number.isFinite(value)) return null;
		return { color: paletteColor(value), next: index + 2 };
	}
	if (mode === 2) {
		const r = Number(codes[index + 2]);
		const g = Number(codes[index + 3]);
		const b = Number(codes[index + 4]);
		if (![r, g, b].every((v) => Number.isFinite(v))) return null;
		return { color: hexColor(r, g, b), next: index + 4 };
	}
	return null;
}

function renderCellsInto(node, cells) {
	const fragment = document.createDocumentFragment();
	let i = 0;
	while (i < cells.length) {
		const cell = cells[i];
		if (!cell) {
			i += 1;
			continue;
		}
		let text = cell.ch;
		let j = i + 1;
		while (j < cells.length) {
			const next = cells[j];
			if (!next || next.cls !== cell.cls || next.fg !== cell.fg || next.bg !== cell.bg) break;
			text += next.ch;
			j += 1;
		}
		if (cell.cls || cell.fg || cell.bg) {
			const span = document.createElement("span");
			if (cell.cls) span.className = cell.cls;
			if (cell.fg) span.style.color = cell.fg;
			if (cell.bg) span.style.backgroundColor = cell.bg;
			span.textContent = text;
			fragment.append(span);
		} else {
			fragment.append(document.createTextNode(text));
		}
		i = j;
	}
	node.replaceChildren(fragment);
}

/** Line/cell terminal writer: handles carriage returns, backspaces, tabs and SGR/CSI escape sequences. */
class TermWriter {
	constructor(container, { onUpdate, onClear } = {}) {
		this.container = container;
		this.onUpdate = onUpdate;
		this.onClear = onClear;
		this.cells = [];
		this.col = 0;
		this.committed = [];
		this.liveNode = null;
		this.frame = 0;
		this.esc = 0;
		this.escBuf = "";
		this.sgr = null;
		this.pen = null;
		this.disposed = false;
		this.resetSgr();
	}

	resetSgr() {
		this.sgr = { bold: false, dim: false, italic: false, underline: false, inverse: false, fg: null, bg: null };
		this.pen = { cls: "", fg: null, bg: null };
	}

	syncPen() {
		const sgr = this.sgr;
		const cls = [
			sgr.bold ? "ansi-bold" : "",
			sgr.dim ? "ansi-dim" : "",
			sgr.italic ? "ansi-italic" : "",
			sgr.underline ? "ansi-underline" : "",
		]
			.filter(Boolean)
			.join(" ");
		const fg = sgr.inverse ? (sgr.bg ?? "var(--bg-code)") : sgr.fg;
		const bg = sgr.inverse ? (sgr.fg ?? "var(--text)") : sgr.bg;
		this.pen = { cls, fg, bg };
	}

	applySgr(params) {
		const codes = params === "" ? [0] : params.split(";").map((part) => (part === "" ? 0 : Number(part)));
		const sgr = this.sgr;
		for (let i = 0; i < codes.length; i++) {
			const code = codes[i];
			if (!Number.isFinite(code)) continue;
			if (code === 0) {
				sgr.bold = false;
				sgr.dim = false;
				sgr.italic = false;
				sgr.underline = false;
				sgr.inverse = false;
				sgr.fg = null;
				sgr.bg = null;
			} else if (code === 1) sgr.bold = true;
			else if (code === 2) sgr.dim = true;
			else if (code === 3) sgr.italic = true;
			else if (code === 4) sgr.underline = true;
			else if (code === 7) sgr.inverse = true;
			else if (code === 22) {
				sgr.bold = false;
				sgr.dim = false;
			} else if (code === 23) sgr.italic = false;
			else if (code === 24) sgr.underline = false;
			else if (code === 27) sgr.inverse = false;
			else if (code >= 30 && code <= 37) sgr.fg = ANSI_BASIC[code - 30];
			else if (code === 38) {
				const ext = readExtendedColor(codes, i);
				if (ext) {
					sgr.fg = ext.color;
					i = ext.next;
				}
			} else if (code === 39) sgr.fg = null;
			else if (code >= 40 && code <= 47) sgr.bg = ANSI_BASIC[code - 40];
			else if (code === 48) {
				const ext = readExtendedColor(codes, i);
				if (ext) {
					sgr.bg = ext.color;
					i = ext.next;
				}
			} else if (code === 49) sgr.bg = null;
			else if (code >= 90 && code <= 97) sgr.fg = ANSI_BRIGHT[code - 90];
			else if (code >= 100 && code <= 107) sgr.bg = ANSI_BRIGHT[code - 100];
		}
		this.syncPen();
	}

	consumeEscape(ch) {
		if (this.esc === 1) {
			if (ch === "[") {
				this.esc = 2;
				this.escBuf = "";
			} else if (ch === "]") {
				this.esc = 3;
				this.escBuf = "";
			} else if (ch === "(" || ch === ")" || ch === "*" || ch === "+") {
				this.esc = 4;
			} else {
				this.esc = 0;
			}
			return;
		}
		if (this.esc === 2) {
			const code = ch.charCodeAt(0);
			if (code >= 0x40 && code <= 0x7e) {
				const params = this.escBuf;
				this.esc = 0;
				this.escBuf = "";
				this.handleCsi(params, ch);
			} else {
				this.escBuf += ch;
				if (this.escBuf.length > 64) {
					this.esc = 0;
					this.escBuf = "";
				}
			}
			return;
		}
		if (this.esc === 3) {
			if (ch === "\x07") {
				this.esc = 0;
				this.escBuf = "";
			} else if (ch === "\x1b") {
				this.esc = 5;
			}
			return;
		}
		if (this.esc === 4) {
			this.esc = 0;
			return;
		}
		if (this.esc === 5) {
			if (ch === "\\") {
				this.esc = 0;
				this.escBuf = "";
			} else if (ch !== "\x1b") {
				this.esc = 3;
			}
		}
	}

	handleCsi(params, final) {
		if (final === "m") {
			this.applySgr(params);
			return;
		}
		const first = Number(params.split(";")[0] || 0) || 0;
		if (final === "K") {
			if (first === 0) this.cells.length = Math.min(this.cells.length, this.col);
			else if (first === 1) {
				while (this.cells.length < this.col) this.cells.push(blankCell());
				for (let i = 0; i < this.col; i++) this.cells[i] = blankCell();
			} else if (first === 2) {
				this.cells = [];
				this.col = 0;
			}
		} else if (final === "J") {
			if (first === 2 || first === 3) this.clearScreen();
			else if (first === 0) this.cells.length = Math.min(this.cells.length, this.col);
		} else if (final === "C") {
			this.col += Math.max(1, first);
		} else if (final === "D") {
			this.col = Math.max(0, this.col - Math.max(1, first));
		}
	}

	put(ch) {
		const cell = { ch, cls: this.pen.cls, fg: this.pen.fg, bg: this.pen.bg };
		if (this.col < this.cells.length) {
			this.cells[this.col] = cell;
		} else {
			while (this.cells.length < this.col) this.cells.push(blankCell());
			this.cells.push(cell);
		}
		this.col += 1;
	}

	feed(text) {
		if (!text || this.disposed) return;
		for (let i = 0; i < text.length; i++) {
			const ch = text[i];
			if (this.esc) {
				this.consumeEscape(ch);
				continue;
			}
			if (ch === "\x1b") {
				this.esc = 1;
				this.escBuf = "";
			} else if (ch === "\n") {
				this.commitLine();
			} else if (ch === "\r") {
				this.col = 0;
			} else if (ch === "\b") {
				if (this.col > 0) this.col -= 1;
			} else if (ch === "\t") {
				this.col = (Math.floor(this.col / 8) + 1) * 8;
			} else if (ch === "\f") {
				this.clearScreen();
			} else if (ch < " ") {
				// bell and other C0 controls are ignored
			} else {
				this.put(ch);
			}
		}
		this.schedule();
	}

	clearScreen() {
		this.onClear?.();
		this.resetOutput();
	}

	commitLine() {
		if (!this.liveNode) {
			this.liveNode = document.createElement("div");
			this.liveNode.className = "term-line";
			this.container.append(this.liveNode);
		}
		renderCellsInto(this.liveNode, this.cells);
		this.committed.push(this.liveNode);
		this.liveNode = null;
		this.cells = [];
		this.col = 0;
		this.trim();
	}

	trim() {
		while (this.committed.length > MAX_OUTPUT_LINES) {
			const oldest = this.committed.shift();
			oldest?.remove();
		}
	}

	renderLive() {
		if (!this.cells.length) {
			if (this.liveNode) {
				this.liveNode.remove();
				this.liveNode = null;
			}
			return;
		}
		if (!this.liveNode) {
			this.liveNode = document.createElement("div");
			this.liveNode.className = "term-line";
			this.container.append(this.liveNode);
		}
		renderCellsInto(this.liveNode, this.cells);
	}

	schedule() {
		if (this.frame || this.disposed) return;
		this.frame = requestAnimationFrame(() => {
			this.frame = 0;
			if (this.disposed) return;
			this.renderLive();
			this.onUpdate?.();
		});
	}

	renderNow() {
		if (this.frame) {
			cancelAnimationFrame(this.frame);
			this.frame = 0;
		}
		if (this.disposed) return;
		this.renderLive();
		this.onUpdate?.();
	}

	flush() {
		this.renderNow();
	}

	system(text, cls = "term-system") {
		if (this.disposed) return;
		this.renderNow();
		if (this.cells.length) this.commitLine();
		const node = document.createElement("div");
		node.className = cls ? `term-line ${cls}` : "term-line";
		node.textContent = text;
		this.container.append(node);
		this.committed.push(node);
		this.trim();
		this.onUpdate?.();
	}

	resetOutput() {
		if (this.frame) {
			cancelAnimationFrame(this.frame);
			this.frame = 0;
		}
		for (const node of this.committed) node.remove();
		this.committed = [];
		if (this.liveNode) {
			this.liveNode.remove();
			this.liveNode = null;
		}
		this.cells = [];
		this.col = 0;
		this.esc = 0;
		this.escBuf = "";
		this.resetSgr();
		this.onUpdate?.();
	}

	dispose() {
		this.disposed = true;
		if (this.frame) {
			cancelAnimationFrame(this.frame);
			this.frame = 0;
		}
		this.committed = [];
		this.liveNode = null;
		this.cells = [];
	}
}

// ---------------------------------------------------------------- terminal state

let history = loadHistory();
let historyPos = history.length;
let draft = "";
let sessionId = null;
let sessionPromise = null;
let generation = 0;
let shell = "";
let cwd = "";
let busy = false;
let queue = [];
let entries = [];
let activeEntry = null;
let rootEl = null;
let terms = null;
let stickBottom = true;
let runSeq = 0;
let completeState = null;
let completeSeq = 0;

function loadHistory() {
	try {
		const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
		if (!Array.isArray(raw)) return [];
		return raw.filter((item) => typeof item === "string").slice(-MAX_HISTORY);
	} catch {
		return [];
	}
}

function saveHistory() {
	try {
		localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(-MAX_HISTORY)));
	} catch {
		// storage may be unavailable (private mode / quota)
	}
}

function basenamePath(path) {
	const parts = String(path ?? "").split(/[\\/]/).filter(Boolean);
	return parts.at(-1) ?? String(path ?? "");
}

function shellLabel() {
	if (shell) return basenamePath(shell) || shell;
	return typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent) ? "cmd.exe" : "bash";
}

export function terminalLabel() {
	return `终端 (${shellLabel()})`;
}

export function isTerminalBusy() {
	return busy;
}

/** True once the shell ran a command in this tab; an untouched tab may follow a workspace switch. */
export function terminalHasHistory() {
	return entries.length > 0 || busy;
}

// ---------------------------------------------------------------- prompt / status

function renderCwdInto(node, path) {
	node.replaceChildren();
	const raw = String(path || "").trim() || ".";
	node.title = raw;
	let trimmed = raw;
	while (trimmed.length > 1 && (trimmed.endsWith("/") || trimmed.endsWith("\\"))) {
		if (/^[a-zA-Z]:[\\/]?$/.test(trimmed)) break;
		trimmed = trimmed.slice(0, -1);
	}
	const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	const dir = index >= 0 ? trimmed.slice(0, index + 1) : "";
	const base = index >= 0 ? trimmed.slice(index + 1) : trimmed;
	if (dir) node.append(el("span", { class: "term-cwd-dir", text: dir }));
	if (base) node.append(el("span", { class: "term-cwd-base", text: base }));
}

function cwdSpan(path) {
	const node = el("span", { class: "term-ps1" });
	renderCwdInto(node, path);
	return node;
}

function updatePrompt() {
	if (!terms) return;
	renderCwdInto(terms.ps1El, cwd || store.workspace.cwd || ".");
}

function updateShellLabel() {
	if (!terms) return;
	terms.shellEl.textContent = shellLabel();
	updateTabIndicator();
}

function updateStatus() {
	if (!terms) return;
	const parts = [];
	if (busy) parts.push("运行中");
	if (queue.length) parts.push(`队列 ${queue.length}`);
	if (store.policy === "readonly") parts.push("只读");
	terms.statusEl.textContent = parts.join(" · ");
	terms.statusEl.classList.toggle("active", busy);
	updateTabIndicator();
}

function updateTabIndicator() {
	if (typeof document === "undefined") return;
	const tab = document.querySelector('.rail-tab[data-tab="terminal"]');
	if (!tab) return;
	tab.classList.toggle("running", busy);
	const label = tab.querySelector(".rail-tab-label");
	if (label) label.textContent = terminalLabel();
}

function scrollToBottom() {
	if (!terms) return;
	terms.termEl.scrollTop = terms.termEl.scrollHeight;
	stickBottom = true;
}

function afterOutput() {
	if (!terms || !stickBottom) return;
	terms.termEl.scrollTop = terms.termEl.scrollHeight;
}

// ---------------------------------------------------------------- scrollback blocks

function appendSystemLine(text, cls = "term-system") {
	if (!terms) return;
	const node = el("div", { class: `term-line ${cls}`, text });
	terms.termEl.insertBefore(node, terms.liveEl);
	afterOutput();
}

function appendCancelEcho(line) {
	if (!terms) return;
	const node = el("div", { class: "term-entry term-aborted" }, [
		el("div", { class: "term-cmdline" }, [
			cwdSpan(cwd),
			el("span", { class: "term-sigil", text: "❯" }),
			el("span", { class: "term-cmdtext", text: line }),
			el("span", { class: "term-cancel", text: "^C" }),
		]),
	]);
	terms.termEl.insertBefore(node, terms.liveEl);
}

function createEntry(command, commandCwd) {
	const cmdline = el("div", { class: "term-cmdline" }, [
		cwdSpan(commandCwd),
		el("span", { class: "term-sigil", text: "❯" }),
		el("span", { class: "term-cmdtext", text: command }),
	]);
	const outputEl = el("div", { class: "term-output" });
	const node = el("div", { class: "term-entry" }, [cmdline, outputEl]);
	terms.termEl.insertBefore(node, terms.liveEl);
	const entry = { node, outputEl, command, writer: null };
	entry.writer = new TermWriter(outputEl, {
		onUpdate: afterOutput,
		onClear: clearForWriter,
	});
	entries.push(entry);
	while (entries.length > MAX_ENTRIES) {
		const dropped = entries.shift();
		dropped?.writer?.dispose();
		dropped?.node?.remove();
	}
	return entry;
}

function clearBlocks(keepEntry = null) {
	if (!terms) return;
	for (const entry of entries) {
		if (keepEntry && entry === keepEntry) continue;
		entry.writer?.dispose();
	}
	for (const child of [...terms.termEl.children]) {
		if (child === terms.liveEl || (keepEntry && child === keepEntry.node)) continue;
		child.remove();
	}
	entries = keepEntry ? [keepEntry] : [];
}

function clearForWriter() {
	clearBlocks(activeEntry);
	stickBottom = true;
}

function clearTerminal() {
	if (!terms) return;
	if (busy && activeEntry) {
		clearBlocks(activeEntry);
		activeEntry.writer?.resetOutput();
	} else {
		clearBlocks(null);
	}
	stickBottom = true;
	scrollToBottom();
}

function showCompletions(items) {
	if (!terms) return;
	const block = el("div", { class: "term-completions" });
	for (const item of items.slice(0, MAX_COMPLETIONS)) block.append(el("span", { class: "term-completion", text: item }));
	if (items.length > MAX_COMPLETIONS) {
		block.append(el("span", { class: "term-completion muted", text: `… 还有 ${items.length - MAX_COMPLETIONS} 项` }));
	}
	terms.termEl.insertBefore(block, terms.liveEl);
	stickBottom = true;
	afterOutput();
}

// ---------------------------------------------------------------- session

function ensureSession() {
	if (sessionId) return Promise.resolve(sessionId);
	if (sessionPromise) return sessionPromise;
	const gen = generation;
	const pending = api
		.terminalSession("")
		.then((result) => {
			if (!result?.id) throw new Error("终端会话创建失败");
			if (gen !== generation) {
				void api.terminalClose(result.id).catch(() => {});
				throw new Error("终端已关闭");
			}
			sessionId = result.id;
			cwd = result.cwd || cwd;
			shell = result.shell || shell;
			if (terms) {
				updatePrompt();
				updateShellLabel();
				updateStatus();
			}
			return result.id;
		})
		.finally(() => {
			if (sessionPromise === pending) sessionPromise = null;
		});
	sessionPromise = pending;
	return pending;
}

async function submitCommand(command) {
	if (!terms || busy) return;
	busy = true;
	stickBottom = true;
	updateStatus();
	let id;
	try {
		id = await ensureSession();
	} catch (error) {
		if (terms) {
			busy = false;
			appendSystemLine(`无法启动终端会话：${error.message}`, "term-error");
			updateStatus();
		}
		return;
	}
	if (!terms) {
		busy = false;
		return;
	}
	const entry = createEntry(command, cwd);
	activeEntry = entry;
	const seq = ++runSeq;
	scrollToBottom();
	try {
		await runTerminal(command, id, {
			onStart: (record) => {
				if (seq !== runSeq) return;
				if (record.sessionId && record.sessionId !== sessionId) sessionId = record.sessionId;
				if (record.shell && record.shell !== shell) {
					shell = record.shell;
					updateShellLabel();
				}
				if (record.cwd) {
					cwd = record.cwd;
					updatePrompt();
				}
			},
			onOutput: (text) => {
				if (seq !== runSeq) return;
				entry.writer.feed(text);
			},
			onExit: (info) => {
				if (seq !== runSeq) return;
				entry.writer.flush();
				if (info.cwd) cwd = info.cwd;
				if (info.signal === "SIGINT") {
					entry.writer.system("^C", "term-cancel");
				} else if (typeof info.code === "number" && info.code !== 0) {
					entry.writer.system(`[退出码 ${info.code}]`, "term-exit");
				} else if (info.signal && !["closed", "spawn-error", "write-error"].includes(info.signal)) {
					entry.writer.system(`[已终止：${info.signal}]`, "term-exit");
				}
			},
		});
	} catch (error) {
		if (seq === runSeq && terms) entry.writer.system(error?.message ?? String(error), "term-error");
	} finally {
		if (seq === runSeq && terms) {
			entry.writer.flush();
			updatePrompt();
			busy = false;
			activeEntry = null;
			if (queue.length) {
				const next = queue.shift();
				void submitCommand(next);
			} else {
				updateStatus();
				afterOutput();
			}
		}
	}
}

async function handleInterrupt() {
	if (!terms) return;
	const input = terms.inputEl;
	if (busy) {
		queue = [];
		input.value = "";
		completeState = null;
		historyPos = history.length;
		draft = "";
		updateStatus();
		const id = sessionId;
		if (!id) return;
		try {
			await api.terminalInterrupt(id);
		} catch (error) {
			if (terms) appendSystemLine(`中断失败：${error.message}`, "term-error");
		}
		return;
	}
	const line = input.value;
	input.value = "";
	completeState = null;
	completeSeq += 1;
	historyPos = history.length;
	draft = "";
	if (line.trim()) appendCancelEcho(line);
	else appendSystemLine("^C", "term-cancel");
	stickBottom = true;
	scrollToBottom();
}

async function restartTerminal() {
	if (!terms) return;
	const oldId = sessionId;
	generation += 1;
	runSeq += 1;
	sessionId = null;
	sessionPromise = null;
	busy = false;
	activeEntry = null;
	queue = [];
	completeState = null;
	completeSeq += 1;
	clearBlocks(null);
	terms.inputEl.value = "";
	historyPos = history.length;
	draft = "";
	cwd = "";
	shell = "";
	stickBottom = true;
	updateShellLabel();
	updateStatus();
	updatePrompt();
	scrollToBottom();
	if (oldId) {
		try {
			await api.terminalClose(oldId);
		} catch {
			// old session may already be gone
		}
	}
	if (!terms) return;
	try {
		await ensureSession();
	} catch (error) {
		if (terms) appendSystemLine(`无法启动终端会话：${error.message}`, "term-error");
	}
}

/** Close the shell session and forget the DOM so the next open starts a clean terminal. */
export function disposeTerminal() {
	const id = sessionId;
	generation += 1;
	runSeq += 1;
	completeSeq += 1;
	sessionId = null;
	sessionPromise = null;
	busy = false;
	activeEntry = null;
	queue = [];
	completeState = null;
	for (const entry of entries) entry.writer?.dispose();
	entries = [];
	if (id) void api.terminalClose(id).catch(() => {});
	rootEl = null;
	terms = null;
	shell = "";
	cwd = "";
	stickBottom = true;
}

// ---------------------------------------------------------------- history & input

function pushHistory(command) {
	if (history.at(-1) !== command) {
		history.push(command);
		if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY);
		saveHistory();
	}
	historyPos = history.length;
	draft = "";
}

function historyMove(delta) {
	if (!terms || !history.length) return;
	const input = terms.inputEl;
	if (historyPos === history.length) draft = input.value;
	let next = historyPos + delta;
	if (next < 0) next = 0;
	if (next > history.length) next = history.length;
	if (next === historyPos) return;
	historyPos = next;
	const value = historyPos === history.length ? draft : history[historyPos] ?? "";
	input.value = value;
	const end = value.length;
	input.setSelectionRange(end, end);
}

function handleEnter() {
	if (!terms) return;
	const input = terms.inputEl;
	const command = input.value.trim();
	input.value = "";
	completeState = null;
	completeSeq += 1;
	historyPos = history.length;
	draft = "";
	if (!command) return;
	if ((command === "clear" || command === "cls") && !busy) {
		pushHistory(command);
		clearTerminal();
		return;
	}
	pushHistory(command);
	if (busy) {
		queue.push(command);
		updateStatus();
		return;
	}
	void submitCommand(command);
}

function deletePrevWord(input) {
	const value = input.value;
	let start = input.selectionStart ?? value.length;
	const end = input.selectionEnd ?? start;
	if (start === end) {
		let i = start;
		while (i > 0 && /\s/.test(value[i - 1])) i -= 1;
		while (i > 0 && !/\s/.test(value[i - 1])) i -= 1;
		start = i;
	}
	input.value = value.slice(0, start) + value.slice(end);
	input.setSelectionRange(start, start);
}

function onInputKeydown(event) {
	if (!terms || event.isComposing || event.keyCode === 229) return;
	const input = terms.inputEl;
	const key = event.key;
	const ctrl = event.ctrlKey && !event.altKey && !event.metaKey;
	if (ctrl) {
		const lower = key.toLowerCase();
		// The terminal handles its own Ctrl keys (history, readline editing); keep them from also
		// firing the app-wide shortcuts on document (only Ctrl+` and Ctrl+/ pass through).
		if (lower !== "`" && lower !== "/") event.stopPropagation();
		if (lower === "c") {
			if (input.selectionStart !== input.selectionEnd) return; // let the browser copy the selection
			event.preventDefault();
			void handleInterrupt();
			return;
		}
		if (lower === "l") {
			event.preventDefault();
			clearTerminal();
			return;
		}
		if (lower === "a") {
			event.preventDefault();
			input.setSelectionRange(0, 0);
			return;
		}
		if (lower === "e") {
			event.preventDefault();
			const end = input.value.length;
			input.setSelectionRange(end, end);
			return;
		}
		if (lower === "u") {
			event.preventDefault();
			const caret = input.selectionStart ?? 0;
			input.value = input.value.slice(caret);
			input.setSelectionRange(0, 0);
			completeState = null;
			return;
		}
		if (lower === "k") {
			event.preventDefault();
			const caret = input.selectionStart ?? input.value.length;
			input.value = input.value.slice(0, caret);
			input.setSelectionRange(caret, caret);
			completeState = null;
			return;
		}
		if (lower === "w") {
			event.preventDefault();
			deletePrevWord(input);
			completeState = null;
			return;
		}
		if (lower === "d") {
			event.preventDefault();
			const start = input.selectionStart ?? 0;
			const end = input.selectionEnd ?? start;
			if (start !== end) {
				input.value = input.value.slice(0, start) + input.value.slice(end);
				input.setSelectionRange(start, start);
			} else if (start < input.value.length) {
				input.value = input.value.slice(0, start) + input.value.slice(start + 1);
				input.setSelectionRange(start, start);
			}
			completeState = null;
			return;
		}
		if (lower === "p") {
			event.preventDefault();
			historyMove(-1);
			return;
		}
		if (lower === "n") {
			event.preventDefault();
			historyMove(1);
			return;
		}
		return;
	}
	if (event.altKey || event.metaKey) return;
	if (key === "Enter") {
		event.preventDefault();
		handleEnter();
	} else if (key === "ArrowUp") {
		event.preventDefault();
		historyMove(-1);
	} else if (key === "ArrowDown") {
		event.preventDefault();
		historyMove(1);
	} else if (key === "Tab") {
		event.preventDefault();
		void handleTabCompletion();
	} else if (key === "Escape") {
		completeState = null;
	}
}

async function handleTabCompletion() {
	if (!terms) return;
	const input = terms.inputEl;
	if ((input.selectionStart ?? 0) !== (input.selectionEnd ?? 0)) return;
	const line = input.value;
	const cursor = input.selectionStart ?? line.length;
	if (!line || !line.slice(0, cursor).trim()) return;
	if (!sessionId) {
		try {
			await ensureSession();
		} catch {
			return;
		}
	}
	const seq = ++completeSeq;
	let result;
	try {
		result = await api.terminalComplete(sessionId ?? "", line, cursor);
	} catch {
		return;
	}
	if (!terms || seq !== completeSeq) return;
	const currentLine = input.value;
	const currentCursor = input.selectionStart ?? currentLine.length;
	if (currentLine !== line || currentCursor !== cursor) return;
	const items = Array.isArray(result.items) ? result.items : [];
	if (!items.length) return;
	const start = Number.isInteger(result.start) ? result.start : cursor;
	const end = Number.isInteger(result.end) ? result.end : cursor;
	const token = line.slice(start, end);
	const caseInsensitive = /Windows/i.test(navigator.userAgent ?? "");
	let common = items[0];
	for (const item of items) {
		while (
			common &&
			!(caseInsensitive ? item.toLowerCase().startsWith(common.toLowerCase()) : item.startsWith(common))
		) {
			common = common.slice(0, -1);
		}
	}
	if (caseInsensitive) {
		// Keep the casing the completion list uses (e.g. "README" rather than "read").
		common = items[0].slice(0, common.length);
	}
	const apply = (replacement) => {
		input.value = line.slice(0, start) + replacement + line.slice(end);
		const caret = start + replacement.length;
		input.setSelectionRange(caret, caret);
		completeState = null;
	};
	if (items.length === 1) {
		const item = items[0];
		const needsSpace = !(item.endsWith("\\") || item.endsWith("/"));
		const replacement = item + (needsSpace ? " " : "");
		if (replacement !== token) apply(replacement);
		return;
	}
	if (common.length > token.length) {
		apply(common);
		completeState = { line: input.value, cursor: input.selectionStart ?? input.value.length, items };
		return;
	}
	if (completeState && completeState.line === line && completeState.cursor === cursor && completeState.items.length === items.length) {
		showCompletions(items);
		completeState = null;
		return;
	}
	completeState = { line, cursor, items };
}

// ---------------------------------------------------------------- mount

function buildRoot() {
	const statusEl = el("span", { class: "term-status", id: "termStatus" });
	const shellEl = el("span", { class: "term-shell-name", text: shellLabel() });
	const toolbar = el("div", { class: "tab-toolbar" }, [
		el("span", { class: "tab-toolbar-title" }, [el("span", { class: "tab-toolbar-icon", html: icon("terminal", 13) }), shellEl]),
		statusEl,
		el("span", { class: "spacer" }),
		el("a", { class: "preview-btn", text: "交互终端", target: "_blank", rel: "noopener", href: scoped("/pty.html"), title: "新窗口打开 PTY 终端" }),
		el("button", {
			class: "copy-mini",
			type: "button",
			title: "清屏 (Ctrl+L)",
			"aria-label": "清屏",
			html: icon("trash", 13),
			onclick: () => clearTerminal(),
		}),
		el("button", {
			class: "copy-mini",
			type: "button",
			title: "重启终端",
			"aria-label": "重启终端",
			html: icon("rotate-cw", 13),
			onclick: () => void restartTerminal(),
		}),
	]);
	const ps1El = el("span", { class: "term-ps1" });
	const inputEl = el("input", {
		id: "termInput",
		class: "term-line-input",
		type: "text",
		autocomplete: "off",
		autocapitalize: "off",
		autocorrect: "off",
		spellcheck: "false",
		"aria-label": "终端输入",
		onkeydown: onInputKeydown,
		oninput: () => {
			completeState = null;
		},
	});
	const liveEl = el("div", { class: "term-live" }, [ps1El, el("span", { class: "term-sigil", text: "❯" }), inputEl]);
	const termEl = el("div", { class: "term", id: "termRoot" }, [liveEl]);
	termEl.addEventListener("click", (event) => {
		if (event.target === inputEl) return;
		if (window.getSelection()?.toString()) return;
		inputEl.focus();
	});
	termEl.addEventListener(
		"scroll",
		() => {
			stickBottom = isNearBottom(termEl, 28);
		},
		{ passive: true },
	);
	rootEl = el("div", { class: "rail-body rail-body-term" }, [toolbar, termEl]);
	terms = { termEl, liveEl, ps1El, inputEl, statusEl, shellEl };
	updatePrompt();
	updateStatus();
	appendSystemLine("pi web terminal · 命令在本机 shell 中执行，不进入模型上下文。");
	queueMicrotask(() => {
		if (!sessionId && !sessionPromise) void ensureSession().catch(() => {});
	});
	return rootEl;
}

/** Persistent DOM node for the rail terminal tab. */
export function mountTerminal() {
	const created = !terms || !rootEl;
	if (created) buildRoot();
	else updateStatus();
	if (created || stickBottom) {
		requestAnimationFrame(() => {
			if (terms?.termEl?.isConnected && stickBottom) scrollToBottom();
		});
	}
	return rootEl;
}

if (typeof window !== "undefined") {
	window.addEventListener("pagehide", (event) => {
		if (event.persisted) return;
		if (!sessionId) return;
		const id = sessionId;
		sessionId = null;
		generation += 1;
		try {
			fetch(scoped("/api/terminal/close"), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ sessionId: id }),
				keepalive: true,
			}).catch(() => {});
		} catch {
			// ignore
		}
	});
}
