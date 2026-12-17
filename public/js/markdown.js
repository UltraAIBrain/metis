// Small, dependency-free Markdown renderer tuned for chat transcripts.
import { escapeHtml } from "./util.js";

const CODE_TOKEN = "\u0000CODE";

export function renderMarkdown(source) {
	const blocks = [];
	let text = String(source ?? "").replace(/\r\n/g, "\n");

	// fenced code blocks first so inline rules never touch them
	text = text.replace(/```([\w+-]*)[ \t]*\n([\s\S]*?)(?:```|$)/g, (_match, lang, code) => {
		const index = blocks.push({ lang: lang || "", code: code.replace(/\n$/, "") }) - 1;
		return `\n\n${CODE_TOKEN}${index}\u0000\n\n`;
	});

	const lines = text.split("\n");
	const html = [];
	let index = 0;

	while (index < lines.length) {
		const line = lines[index];
		const trimmed = line.trim();

		if (!trimmed) {
			index += 1;
			continue;
		}

		const codeMatch = trimmed.match(new RegExp(`${CODE_TOKEN}(\\d+)\\u0000`));
		if (codeMatch) {
			const block = blocks[Number(codeMatch[1])];
			html.push(renderCodeBlock(block));
			index += 1;
			continue;
		}

		if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
			html.push("<hr/>");
			index += 1;
			continue;
		}

		const heading = trimmed.match(/^(#{1,6})\s+(.*)$/);
		if (heading) {
			const level = Math.min(6, heading[1].length + 2);
			html.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
			index += 1;
			continue;
		}

		if (trimmed.startsWith(">")) {
			const quote = [];
			while (index < lines.length && lines[index].trim().startsWith(">")) {
				quote.push(lines[index].trim().replace(/^>\s?/, ""));
				index += 1;
			}
			html.push(`<blockquote>${renderMarkdown(quote.join("\n"))}</blockquote>`);
			continue;
		}

		if (isTableRow(trimmed) && index + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[index + 1])) {
			const header = splitRow(trimmed);
			const rows = [];
			index += 2;
			while (index < lines.length && isTableRow(lines[index].trim())) {
				rows.push(splitRow(lines[index].trim()));
				index += 1;
			}
			const thead = `<thead><tr>${header.map((cell) => `<th>${renderInline(cell)}</th>`).join("")}</tr></thead>`;
			const tbody = `<tbody>${rows
				.map((row) => `<tr>${row.map((cell) => `<td>${renderInline(cell)}</td>`).join("")}</tr>`)
				.join("")}</tbody>`;
			html.push(`<div class="table-wrap"><table>${thead}${tbody}</table></div>`);
			continue;
		}

		if (isListLine(line)) {
			const [listHtml, next] = renderList(lines, index);
			html.push(listHtml);
			index = next;
			continue;
		}

		const paragraph = [];
		while (index < lines.length) {
			const current = lines[index];
			if (!current.trim()) break;
			if (isListLine(current) || current.trim().startsWith(">") || /^#{1,6}\s/.test(current.trim())) break;
			if (isTableRow(current.trim())) break;
			if (current.trim().startsWith(CODE_TOKEN)) break;
			paragraph.push(current);
			index += 1;
		}
		if (paragraph.length) {
			html.push(`<p>${paragraph.map((row) => renderInline(row)).join("<br/>")}</p>`);
		} else {
			index += 1;
		}
	}

	return html.join("\n");
}

function isTableRow(line) {
	return line.includes("|") && line.split("|").length >= 3;
}

function splitRow(line) {
	return line
		.replace(/^\|/, "")
		.replace(/\|$/, "")
		.split("|")
		.map((cell) => cell.trim());
}

function isListLine(line) {
	return /^\s*(?:[-*+]|\d+[.)])\s+/.test(line);
}

/** A line that opens a block of its own (heading, quote, rule, table, code) and cannot continue a list item. */
function startsBlock(line) {
	const trimmed = line.trim();
	return /^(?:#{1,6}\s|>)/.test(trimmed) || /^(-{3,}|\*{3,}|_{3,})$/.test(trimmed) || isTableRow(trimmed) || trimmed.startsWith(CODE_TOKEN);
}

function renderList(lines, start) {
	const baseIndent = lines[start].search(/\S/);
	const ordered = /^\s*\d+[.)]\s+/.test(lines[start]);
	const items = [];
	let index = start;

	while (index < lines.length) {
		const line = lines[index];
		if (!line.trim()) {
			break;
		}
		const match = line.match(/^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/);
		if (!match) break;
		const indent = match[1].length;
		if (indent < baseIndent) break;
		if (indent > baseIndent) {
			// nested list belongs to the previous item
			const [nested, next] = renderList(lines, index);
			if (items.length) items[items.length - 1].nested = nested;
			index = next;
			continue;
		}
		let content = match[2];
		let task = null;
		const taskMatch = content.match(/^\[([ xX])\]\s+(.*)$/);
		if (taskMatch) {
			task = taskMatch[1].toLowerCase() === "x";
			content = taskMatch[2];
		}
		items.push({ content, task, nested: "" });
		index += 1;
		// Lazy continuation lines: stop at anything that opens a block of its own.
		while (index < lines.length && lines[index].trim() && !isListLine(lines[index]) && !startsBlock(lines[index])) {
			items[items.length - 1].content += ` ${lines[index].trim()}`;
			index += 1;
		}
	}

	const tag = ordered ? "ol" : "ul";
	const body = items
		.map((item) => {
			const marker =
				item.task === null
					? ""
					: `<span class="task-box${item.task ? " done" : ""}">${item.task ? "✓" : ""}</span>`;
			return `<li${item.task !== null ? ' class="task-item"' : ""}>${marker}${renderInline(item.content)}${item.nested}</li>`;
		})
		.join("");
	return [`<${tag}>${body}</${tag}>`, index];
}

function renderCodeBlock(block) {
	const lang = block.lang || "text";
	return `<div class="code-block" data-lang="${escapeHtml(lang)}">
		<div class="code-head"><span class="code-lang">${escapeHtml(lang)}</span><button class="code-copy" type="button" data-copy-code>复制</button></div>
		<pre><code>${escapeHtml(block.code)}</code></pre>
	</div>`;
}

export function renderInline(input) {
	let text = escapeHtml(input);
	const stash = [];

	text = text.replace(/`([^`]+)`/g, (_match, code) => {
		const index = stash.push(`<code>${code}</code>`) - 1;
		return `\u0001I${index}\u0001`;
	});

	text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_match, alt, src) => {
		// Allow relative URLs plus http(s) / data:image; drop other schemes instead of rendering them.
		const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(src);
		if (hasScheme && !/^(https?:|data:image\/)/i.test(src)) return alt;
		const index = stash.push(`<img src="${src}" alt="${alt}" loading="lazy"/>`) - 1;
		return `\u0001I${index}\u0001`;
	});

	text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label, href) => {
		const safe = /^(https?:|mailto:|#|\/)/i.test(href) ? href : "#";
		const index = stash.push(
			`<a href="${safe}" target="_blank" rel="noopener noreferrer">${label}<span class="ext">↗</span></a>`,
		) - 1;
		return `\u0001I${index}\u0001`;
	});

	text = text.replace(/(^|[\s(])((?:https?:\/\/)[^\s<)]+)/g, (_match, prefix, url) => {
		const index = stash.push(`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`) - 1;
		return `${prefix}\u0001I${index}\u0001`;
	});

	text = text
		.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
		.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
		.replace(/~~([^~]+)~~/g, "<del>$1</del>");

	return text.replace(/\u0001I(\d+)\u0001/g, (_match, index) => stash[Number(index)]);
}
