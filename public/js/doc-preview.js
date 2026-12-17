// Rendered document previews for the file tab: Markdown, HTML, JSON, CSV/TSV and SVG.
import { icon } from "./icons.js";
import { renderMarkdown } from "./markdown.js";
import { basename, copyText, el, escapeHtml, extension } from "./util.js";

const docModes = new Map();

const FORMATS = {
	md: "markdown",
	markdown: "markdown",
	mdx: "markdown",
	mdown: "markdown",
	html: "html",
	htm: "html",
	json: "json",
	jsonc: "json",
	csv: "csv",
	tsv: "tsv",
	svg: "svg",
};

/** Format id for a path (`text` when only the code panel applies). */
export function docFormatOf(path) {
	return FORMATS[extension(path)] ?? "text";
}

/** Whether the file has a rendered view (and therefore a 源码/预览 toggle). */
export function supportsDocRender(path) {
	return docFormatOf(path) !== "text";
}

export function docPreviewMode(path) {
	return docModes.get(path) === "source" ? "source" : "rendered";
}

export function toggleDocPreviewMode(path) {
	docModes.set(path, docPreviewMode(path) === "source" ? "rendered" : "source");
}

export function resetDocPreviewModes() {
	docModes.clear();
}

function copyButton(getText) {
	const button = el("button", { class: "code-copy", type: "button", text: "复制" });
	button.addEventListener("click", async () => {
		const ok = await copyText(getText());
		button.textContent = ok ? "已复制" : "失败";
		setTimeout(() => (button.textContent = "复制"), 1200);
	});
	return button;
}

function codePanel(text, lang, highlighted = null) {
	const code = el("pre", { class: "doc-code" });
	if (highlighted === null) code.textContent = text;
	else code.innerHTML = highlighted;
	return el("div", { class: "doc-code-panel" }, [
		el("div", { class: "doc-code-head" }, [el("span", { class: "doc-code-lang", text: lang }), copyButton(() => text)]),
		code,
	]);
}

function languageLabel(path) {
	const ext = extension(path);
	return (ext || "text").toUpperCase();
}

function highlightJson(source) {
	const token = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false)\b|\b(null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
	let out = "";
	let last = 0;
	let match;
	while ((match = token.exec(source))) {
		out += escapeHtml(source.slice(last, match.index));
		if (match[1]) {
			out += `<span class="${match[2] ? "tok-key" : "tok-str"}">${escapeHtml(match[1])}</span>`;
			if (match[2]) out += escapeHtml(match[2]);
		} else if (match[3]) {
			out += `<span class="tok-bool">${match[3]}</span>`;
		} else if (match[4]) {
			out += `<span class="tok-null">${match[4]}</span>`;
		} else {
			out += `<span class="tok-num">${escapeHtml(match[5])}</span>`;
		}
		last = token.lastIndex;
	}
	return out + escapeHtml(source.slice(last));
}

function bindCodeCopy(root) {
	root.addEventListener("click", async (event) => {
		const button = event.target instanceof Element ? event.target.closest("[data-copy-code]") : null;
		if (!button) return;
		const code = button.closest(".code-block")?.querySelector("code")?.textContent ?? "";
		const ok = await copyText(code);
		button.textContent = ok ? "已复制" : "失败";
		setTimeout(() => (button.textContent = "复制"), 1200);
	});
}

function renderMarkdownDoc(text) {
	const article = el("article", { class: "doc-preview md-doc assistant-body" });
	article.innerHTML = renderMarkdown(text);
	bindCodeCopy(article);
	return article;
}

function renderHtmlDoc(path, text) {
	const frame = el("iframe", {
		class: "doc-frame",
		title: `${basename(path)} 预览`,
		sandbox: "",
		referrerpolicy: "no-referrer",
	});
	frame.setAttribute("sandbox", "");
	frame.setAttribute("srcdoc", text);
	return el("div", { class: "doc-preview doc-html" }, [
		el("div", { class: "doc-frame-note" }, [
			el("span", { html: icon("eye", 11) }),
			el("span", { text: "沙箱预览 · 脚本已禁用" }),
		]),
		frame,
	]);
}

/** Remove // and block comments outside strings so .jsonc previews can be parsed. */
function stripJsonComments(source) {
	let out = "";
	let inString = false;
	for (let i = 0; i < source.length; i += 1) {
		const ch = source[i];
		if (inString) {
			out += ch;
			if (ch === "\\") {
				out += source[i + 1] ?? "";
				i += 1;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
		} else if (ch === "/" && source[i + 1] === "/") {
			while (i < source.length && source[i] !== "\n") i += 1;
			out += "\n";
		} else if (ch === "/" && source[i + 1] === "*") {
			i += 2;
			while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
			i += 1;
		} else {
			out += ch;
		}
	}
	return out;
}

function renderJsonDoc(path, text) {
	let data;
	try {
		data = JSON.parse(text);
	} catch {
		try {
			data = JSON.parse(stripJsonComments(text));
		} catch {
			return codePanel(text, languageLabel(path));
		}
	}
	const pretty = JSON.stringify(data, null, 2);
	return el("div", { class: "doc-preview doc-fill" }, [codePanel(pretty, "JSON", highlightJson(pretty))]);
}

function parseDelimited(text, delimiter) {
	const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	const rows = [];
	let row = [];
	let field = "";
	let quoted = false;
	for (let i = 0; i < source.length; i += 1) {
		const ch = source[i];
		if (quoted) {
			if (ch === '"') {
				if (source[i + 1] === '"') {
					field += '"';
					i += 1;
				} else {
					quoted = false;
				}
			} else {
				field += ch;
			}
		} else if (ch === '"' && field === "") {
			quoted = true;
		} else if (ch === delimiter) {
			row.push(field);
			field = "";
		} else if (ch === "\n") {
			row.push(field);
			rows.push(row);
			row = [];
			field = "";
		} else if (ch !== "\r") {
			field += ch;
		}
	}
	if (field !== "" || row.length) {
		row.push(field);
		rows.push(row);
	}
	return rows.filter((cells) => cells.some((cell) => cell.trim() !== ""));
}

function renderTableDoc(path, text, delimiter) {
	const allRows = parseDelimited(text, delimiter);
	if (!allRows.length) {
		return codePanel(text, languageLabel(path));
	}
	const maxRows = 300;
	const maxCols = 40;
	const rows = allRows.slice(0, maxRows).map((row) => row.slice(0, maxCols));
	const totalCols = Math.max(...allRows.map((row) => row.length));
	const [header, ...bodyRows] = rows;
	const colCount = Math.min(totalCols, maxCols);
	const thead = el(
		"thead",
		{},
		el(
			"tr",
			{},
			Array.from({ length: colCount }, (_, index) => {
				const cell = header?.[index] ?? "";
				return el("th", { text: cell || " ", title: cell });
			}),
		),
	);
	const tbody = el(
		"tbody",
		{},
		bodyRows.map((row) =>
			el(
				"tr",
				{},
				Array.from({ length: colCount }, (_, index) => {
					const cell = row[index] ?? "";
					return el("td", { text: cell, title: cell });
				}),
			),
		),
	);
	const table = el("table", { class: "doc-table" }, [thead, tbody]);
	const children = [el("div", { class: "doc-table-wrap" }, table)];
	if (allRows.length > maxRows || totalCols > maxCols) {
		children.push(
			el("div", {
				class: "doc-note",
				text: `仅显示前 ${Math.min(allRows.length, maxRows)} 行 / ${Math.min(totalCols, maxCols)} 列（共 ${allRows.length} 行 / ${totalCols} 列）`,
			}),
		);
	}
	return el("div", { class: "doc-preview doc-fill" }, children);
}

function renderSvgDoc(path, text) {
	const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`;
	return el("div", { class: "doc-preview doc-image-wrap" }, [
		el("img", { class: "doc-image", src, alt: `${basename(path)} 预览` }),
	]);
}

/** Render a text file according to its document format and the 渲染/源码 mode. */
export function renderDocPreview(path, text, mode = "rendered") {
	const format = docFormatOf(path);
	if (mode === "source" || format === "text") {
		return codePanel(text, languageLabel(path));
	}
	if (format === "markdown") return renderMarkdownDoc(text);
	if (format === "html") return renderHtmlDoc(path, text);
	if (format === "json") return renderJsonDoc(path, text);
	if (format === "csv") return renderTableDoc(path, text, ",");
	if (format === "tsv") return renderTableDoc(path, text, "\t");
	if (format === "svg") return renderSvgDoc(path, text);
	return codePanel(text, languageLabel(path));
}
