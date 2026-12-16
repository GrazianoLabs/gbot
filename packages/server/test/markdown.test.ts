// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

// The dashboard's markdown renderer is a plain browser script: run it in a context with a tiny DOM and read back
// what it built as HTML, escaping text the way a browser would serialize it.
const source = readFileSync(new URL("../static/markdown.js", import.meta.url), "utf8");

class FakeNode {
	readonly children: FakeNode[] = [];
	readonly attributes = new Map<string, string>();
	readonly style: { textAlign?: string } = {};
	className = "";
	text = "";
	readonly tag: string;
	constructor(tag: string) {
		this.tag = tag;
	}
	append(...nodes: FakeNode[]) {
		this.children.push(...nodes);
	}
	setAttribute(name: string, value: string) {
		this.attributes.set(name, value);
	}
	set textContent(value: string) {
		this.children.length = 0;
		this.children.push(Object.assign(new FakeNode("#text"), { text: value }));
	}
	get html(): string {
		if (this.tag === "#text") return escapeHtml(this.text);
		const inner = this.children.map((child) => child.html).join("");
		if (this.tag === "#fragment") return inner;
		const attrs = [...this.attributes].map(([k, v]) => ` ${k}="${escapeHtml(v)}"`).join("");
		const cls = this.className ? ` class="${this.className}"` : "";
		const style = this.style.textAlign ? ` style="text-align:${this.style.textAlign}"` : "";
		return this.tag === "br" || this.tag === "hr"
			? `<${this.tag}>`
			: `<${this.tag}${cls}${attrs}${style}>${inner}</${this.tag}>`;
	}
}
const escapeHtml = (text: string) =>
	text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const doc = {
	createElement: (tag: string) => new FakeNode(tag),
	createTextNode: (text: string) => Object.assign(new FakeNode("#text"), { text }),
	createDocumentFragment: () => new FakeNode("#fragment"),
};
const context: { gbotMarkdown?: { parse(text: string): unknown; render(tree: unknown, doc: unknown): FakeNode } } = {};
runInNewContext(source, context);
const md = (text: string) => context.gbotMarkdown!.render(context.gbotMarkdown!.parse(text), doc).html;

describe("dashboard markdown", () => {
	it("renders the answer Ergo gave in the demo", () => {
		const answer = [
			"Yes, several European locations are affected.",
			"- **Partially re-routed:** Dublin (DUB), Kyiv (KBP). **Re-routed:** Saint Petersburg (LED).",
			"- Traffic is served by other Cloudflare sites.",
			"",
			"The Europe list shows Saint Petersburg and Tirana.\\",
			"###\\",
		].join("\n");
		expect(md(answer)).toBe(
			"<p>Yes, several European locations are affected.</p>" +
				"<ul><li><strong>Partially re-routed:</strong> Dublin (DUB), Kyiv (KBP). <strong>Re-routed:</strong> Saint Petersburg (LED).</li>" +
				"<li>Traffic is served by other Cloudflare sites.</li></ul>" +
				"<p>The Europe list shows Saint Petersburg and Tirana.</p>",
		);
	});

	it("drops a bare heading mark and keeps a real heading", () => {
		expect(md("###\n## Status\ntext")).toBe("<h2>Status</h2><p>text</p>");
	});

	it("renders headings, emphasis, code, quotes, rules and line breaks", () => {
		expect(md("# Title\nOne *two* __three__ ~~four~~ `five`\nsix")).toBe(
			"<h1>Title</h1><p>One <em>two</em> <strong>three</strong> <del>four</del> <code>five</code><br>six</p>",
		);
		expect(md("> quoted\n\n---\n\n```sh\nls -l <dir>\n```")).toBe(
			"<blockquote><p>quoted</p></blockquote><hr><pre><code>ls -l &lt;dir&gt;</code></pre>",
		);
		expect(md("2 * 3 * 4 and snake_case_name")).toBe("<p>2 * 3 * 4 and snake_case_name</p>");
	});

	it("renders ordered and nested lists", () => {
		expect(md("3. three\n4. four\n   - inner")).toBe(
			'<ol start="3"><li>three</li><li><p>four</p><ul><li>inner</li></ul></li></ol>',
		);
		expect(md("- a\n\n- b\n\nafter")).toBe("<ul><li>a</li><li>b</li></ul><p>after</p>");
	});

	it("renders tables", () => {
		expect(md("| Site | Status |\n| --- | ---: |\n| DUB | **partial** |")).toBe(
			'<div class="scroll"><table><thead><tr><th>Site</th><th style="text-align:right">Status</th></tr></thead>' +
				'<tbody><tr><td>DUB</td><td style="text-align:right"><strong>partial</strong></td></tr></tbody></table></div>',
		);
	});

	it("links only http, https and mailto addresses, and opens them in a new tab", () => {
		expect(md("[status](https://www.cloudflarestatus.com/) and https://example.com/a.")).toBe(
			'<p><a href="https://www.cloudflarestatus.com/" target="_blank" rel="noopener noreferrer">status</a> and ' +
				'<a href="https://example.com/a" target="_blank" rel="noopener noreferrer">https://example.com/a</a>.</p>',
		);
		expect(md("[click](javascript:alert(1))")).toBe("<p>click</p>");
		expect(md("[x](data:text/html,hi)")).toBe("<p>x</p>");
	});

	it("never turns model output into HTML", () => {
		const html = md('<img src=x onerror="alert(1)"> **<script>alert(2)</script>**\n\n<b>bold</b>');
		expect(html).toBe(
			"<p>&lt;img src=x onerror=&quot;alert(1)&quot;&gt; <strong>&lt;script&gt;alert(2)&lt;/script&gt;</strong></p>" +
				"<p>&lt;b&gt;bold&lt;/b&gt;</p>",
		);
	});

	it("keeps escaped characters literal", () => {
		expect(md("\\*not em\\* and 5\\_000")).toBe("<p>*not em* and 5_000</p>");
	});
});
