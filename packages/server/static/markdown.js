// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Markdown for the dashboard's chat: the subset models write (headings, paragraphs, bold, italic, strikethrough,
// inline code, code blocks, lists, quotes, rules, tables and links). `parse` turns text into a small tree and `render`
// builds DOM nodes from it with createElement and textContent only, so nothing in a message is ever read as HTML.
// A link keeps its address only when it is http, https or mailto. Tested in packages/server/test/markdown.test.ts.
"use strict";

(() => {
	const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+-]*)/;
	// A trailing backslash (a hard break) after a heading is ignored: models write `###\` as a separator.
	const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*\\?$/;
	const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
	const QUOTE = /^ {0,3}> ?(.*)$/;
	const ITEM = /^( *)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
	const DIVIDER = /^ *\|? *:?-+:? *(\| *:?-+:? *)*\|? *$/;

	const indentOf = (line) => /^ */.exec(line.replace(/\t/g, "    "))[0].length;
	const isTableStart = (lines, i) => lines[i].includes("|") && i + 1 < lines.length && DIVIDER.test(lines[i + 1]) && lines[i + 1].includes("-");
	const startsBlock = (lines, i) => {
		const line = lines[i];
		return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line) || isTableStart(lines, i);
	};
	const cells = (line) => {
		let row = line.trim();
		if (row.startsWith("|")) row = row.slice(1);
		if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
		return row.split(/(?<!\\)\|/).map((cell) => inline(cell.trim().replace(/\\\|/g, "|")));
	};

	/** Blocks of `text`: `{ type: "p" | "h" | "code" | "ul" | "ol" | "quote" | "hr" | "table", ... }`. */
	function parse(text) {
		return blocks(String(text ?? "").replace(/\r\n?/g, "\n").split("\n"));
	}

	function blocks(lines) {
		const out = [];
		let i = 0;
		while (i < lines.length) {
			const line = lines[i];
			if (line.trim() === "") {
				i++;
				continue;
			}
			const fence = FENCE.exec(line);
			if (fence) {
				const body = [];
				i++;
				while (i < lines.length && !lines[i].trimStart().startsWith(fence[1])) body.push(lines[i++]);
				i++;
				out.push({ type: "code", lang: fence[2], text: body.join("\n") });
				continue;
			}
			const heading = HEADING.exec(line);
			if (heading) {
				i++;
				// A bare `###` says nothing: models leave them as separators. Drop it.
				if (heading[2]?.trim()) out.push({ type: "h", level: heading[1].length, children: inline(heading[2].trim()) });
				continue;
			}
			if (RULE.test(line)) {
				out.push({ type: "hr" });
				i++;
				continue;
			}
			if (QUOTE.test(line)) {
				const body = [];
				while (i < lines.length && lines[i].trim() !== "" && QUOTE.test(lines[i])) body.push(QUOTE.exec(lines[i++])[1]);
				out.push({ type: "quote", children: blocks(body) });
				continue;
			}
			if (ITEM.test(line)) {
				i = list(lines, i, out);
				continue;
			}
			if (isTableStart(lines, i)) {
				const head = cells(line);
				const align = lines[i + 1]
					.trim()
					.replace(/^\||\|$/g, "")
					.split("|")
					.map((cell) => {
						const c = cell.trim();
						return c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : "";
					});
				i += 2;
				const rows = [];
				while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) rows.push(cells(lines[i++]));
				out.push({ type: "table", head, align, rows });
				continue;
			}
			const body = [line];
			i++;
			while (i < lines.length && lines[i].trim() !== "" && !startsBlock(lines, i)) body.push(lines[i++]);
			out.push({ type: "p", children: inline(body.map((l) => l.trim()).join("\n")) });
		}
		return out;
	}

	/** A list from `lines[i]`, into `out`; returns the line after it. Deeper lines belong to the item above them. */
	function list(lines, i, out) {
		const first = ITEM.exec(lines[i]);
		const base = indentOf(lines[i]);
		const ordered = /\d/.test(first[2]);
		const node = { type: ordered ? "ol" : "ul", start: ordered ? Number.parseInt(first[2], 10) : 1, items: [] };
		while (i < lines.length) {
			const item = ITEM.exec(lines[i]);
			if (!item || indentOf(lines[i]) > base + 1 || /\d/.test(item[2]) !== ordered) break;
			const body = [item[3]];
			const inner = indentOf(lines[i]) + item[2].length + 1;
			i++;
			while (i < lines.length) {
				const line = lines[i];
				if (line.trim() === "") {
					// A blank line ends the list unless the list or this item goes on after it.
					let next = i + 1;
					while (next < lines.length && lines[next].trim() === "") next++;
					if (next < lines.length && (indentOf(lines[next]) > base || (ITEM.test(lines[next]) && indentOf(lines[next]) <= base + 1))) {
						if (indentOf(lines[next]) > base) body.push("");
						i = next;
						continue;
					}
					break;
				}
				const indent = indentOf(line);
				if (indent > base) body.push(line.replace(/\t/g, "    ").slice(Math.min(indent, inner)));
				else if (!startsBlock(lines, i)) body.push(line.trim());
				else break;
				i++;
			}
			const children = blocks(body);
			node.items.push(children.length === 1 && children[0].type === "p" ? children[0].children : children);
			if (i < lines.length && lines[i].trim() === "") break;
		}
		out.push(node);
		return i;
	}

	const SAFE = /^(https?:|mailto:)/i;
	const URL_AT = /^(?:https?:\/\/|www\.)[^\s<]*[^\s<.,:;"')\]*_!?]/;

	/** Spans of a paragraph: `{ type: "text" | "strong" | "em" | "del" | "code" | "link" | "br", ... }`. */
	function inline(text) {
		const out = [];
		let plain = "";
		const push = (node) => {
			if (plain !== "") out.push({ type: "text", text: plain });
			plain = "";
			out.push(node);
		};
		let i = 0;
		while (i < text.length) {
			const c = text[i];
			const rest = text.slice(i);
			if (c === "\\" && text[i + 1] === "\n") {
				push({ type: "br" });
				i += 2;
				continue;
			}
			if (c === "\\" && i + 1 < text.length && /[!-/:-@[-`{-~]/.test(text[i + 1])) {
				plain += text[i + 1];
				i += 2;
				continue;
			}
			if (c === "\\" && i + 1 === text.length) {
				// A backslash at the very end is a hard break with nothing after it: drop it.
				i++;
				continue;
			}
			if (c === "\n") {
				plain = plain.replace(/ +$/, "");
				push({ type: "br" });
				i++;
				continue;
			}
			if (c === "`") {
				const ticks = /^`+/.exec(rest)[0];
				const end = text.indexOf(ticks, i + ticks.length);
				if (end !== -1) {
					push({ type: "code", text: text.slice(i + ticks.length, end).replace(/\n/g, " ").trim() || text.slice(i + ticks.length, end) });
					i = end + ticks.length;
					continue;
				}
				plain += ticks;
				i += ticks.length;
				continue;
			}
			if (c === "[") {
				const link = /^\[([^\]\n]*(?:\[[^\]\n]*\][^\]\n]*)*)\]\(\s*<?([^\s()<>]*(?:\([^\s()<>]*\)[^\s()<>]*)*)>?(?:\s+"[^"]*")?\s*\)/.exec(rest);
				if (link) {
					const href = link[2];
					if (SAFE.test(href)) push({ type: "link", href, children: inline(link[1]) });
					else out.push(...flushThen(inline(link[1])));
					i += link[0].length;
					continue;
				}
			}
			if ((c === "h" || c === "w") && !/\w/.test(text[i - 1] ?? "")) {
				const url = URL_AT.exec(rest);
				if (url) {
					const href = url[0].startsWith("www.") ? `https://${url[0]}` : url[0];
					push({ type: "link", href, children: [{ type: "text", text: url[0] }] });
					i += url[0].length;
					continue;
				}
			}
			const span = emphasis(text, i);
			if (span) {
				push({ type: span.type, children: inline(span.inner) });
				i = span.end;
				continue;
			}
			plain += c;
			i++;
		}
		if (plain !== "") out.push({ type: "text", text: plain });
		return out;

		function flushThen(nodes) {
			if (plain !== "") out.push({ type: "text", text: plain });
			plain = "";
			return nodes;
		}
	}

	/** `**strong**`, `__strong__`, `*em*`, `_em_` or `~~del~~` starting at `i`, if it closes. */
	function emphasis(text, i) {
		for (const [mark, type] of [
			["**", "strong"],
			["__", "strong"],
			["~~", "del"],
			["*", "em"],
			["_", "em"],
		]) {
			if (!text.startsWith(mark, i)) continue;
			const open = i + mark.length;
			if (open >= text.length || /\s/.test(text[open])) continue;
			if (mark[0] === "_" && /\w/.test(text[i - 1] ?? "")) continue;
			let from = open + 1;
			while (true) {
				const close = text.indexOf(mark, from);
				if (close === -1) break;
				const inner = text.slice(open, close);
				const after = text[close + mark.length] ?? "";
				const ok =
					!/\s/.test(text[close - 1]) &&
					!(mark.length === 1 && after === mark) &&
					!(mark[0] === "_" && /\w/.test(after)) &&
					!inner.includes("\n\n");
				if (ok) return { type, inner, end: close + mark.length };
				from = close + 1;
			}
		}
		return undefined;
	}

	/** DOM nodes for the blocks `parse` returned. */
	function render(tree, doc = document) {
		const fragment = doc.createDocumentFragment();
		const make = (tag, children) => {
			const node = doc.createElement(tag);
			for (const child of children ?? []) node.append(child);
			return node;
		};
		const spans = (nodes) =>
			nodes.map((n) => {
				switch (n.type) {
					case "text":
						return doc.createTextNode(n.text);
					case "br":
						return doc.createElement("br");
					case "code": {
						const code = doc.createElement("code");
						code.textContent = n.text;
						return code;
					}
					case "link": {
						const a = make("a", spans(n.children));
						if (SAFE.test(n.href)) a.setAttribute("href", n.href);
						a.setAttribute("target", "_blank");
						a.setAttribute("rel", "noopener noreferrer");
						return a;
					}
					default:
						return make(n.type === "strong" ? "strong" : n.type === "em" ? "em" : "del", spans(n.children));
				}
			});
		const block = (n) => {
			switch (n.type) {
				case "p":
					return make("p", spans(n.children));
				case "h":
					return make(`h${Math.min(6, Math.max(1, n.level))}`, spans(n.children));
				case "hr":
					return doc.createElement("hr");
				case "quote":
					return make("blockquote", n.children.map(block));
				case "code": {
					const pre = doc.createElement("pre");
					const code = doc.createElement("code");
					code.textContent = n.text;
					pre.append(code);
					return pre;
				}
				case "ul":
				case "ol": {
					const items = n.items.map((item) =>
						make("li", item.length > 0 && item[0].type in BLOCK ? item.map(block) : spans(item)),
					);
					const node = make(n.type, items);
					if (n.type === "ol" && n.start !== 1) node.setAttribute("start", String(n.start));
					return node;
				}
				case "table": {
					const cell = (tag, content, index) => {
						const node = make(tag, spans(content));
						if (n.align[index]) node.style.textAlign = n.align[index];
						return node;
					};
					const table = make("table", [
						make("thead", [make("tr", n.head.map((c, j) => cell("th", c, j)))]),
						make("tbody", n.rows.map((row) => make("tr", row.map((c, j) => cell("td", c, j))))),
					]);
					const wrap = make("div", [table]);
					wrap.className = "scroll";
					return wrap;
				}
				default:
					return doc.createTextNode("");
			}
		};
		for (const n of tree) fragment.append(block(n));
		return fragment;
	}
	const BLOCK = { p: 1, h: 1, hr: 1, quote: 1, code: 1, ul: 1, ol: 1, table: 1 };

	globalThis.gbotMarkdown = { parse, render };
})();
