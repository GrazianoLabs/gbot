// Copyright (c) 2026 Graziano Labs Corp. All rights reserved.
//
// What `gbot attach` shows, as pi-tui components: the transcript so far, what the agent is doing now, and requests
// waiting for the owner. It holds no terminal and no connection, so it renders the same in tests at any width.
import {
	type Component,
	Container,
	Markdown,
	type MarkdownTheme,
	Spacer,
	Text,
	TruncatedText,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import type { AttachEvent, TranscriptLine } from "./attach-client.ts";
import type { ActivityItem, LiveFrame } from "./live.ts";

const style = (open: number, close: number) => (text: string) => `\x1b[${open}m${text}\x1b[${close}m`;
export const colors = {
	bold: style(1, 22),
	dim: style(2, 22),
	italic: style(3, 23),
	underline: style(4, 24),
	strike: style(9, 29),
	red: style(31, 39),
	green: style(32, 39),
	yellow: style(33, 39),
	blue: style(34, 39),
	magenta: style(35, 39),
	cyan: style(36, 39),
	gray: style(90, 39),
};

export const MARKDOWN_THEME: MarkdownTheme = {
	heading: (text) => colors.bold(colors.cyan(text)),
	link: colors.underline,
	linkUrl: colors.gray,
	code: colors.yellow,
	codeBlock: (text) => text,
	codeBlockBorder: colors.gray,
	quote: colors.italic,
	quoteBorder: colors.gray,
	hr: colors.gray,
	listBullet: colors.cyan,
	bold: colors.bold,
	italic: colors.italic,
	strikethrough: colors.strike,
	underline: colors.underline,
};

const STATUS: Record<string, string> = {
	pending: "…",
	running: "▶",
	sleeping: "⏸",
	waiting: "⏸",
	done: "✓",
};

/** The attach screen above the editor. */
export class AttachView {
	/** Everything stored: history first, then what happens while attached. */
	readonly transcript = new Container();
	/** What the agent is doing now: the streaming answer and the running tool calls. */
	readonly live = new Container();
	/** Requests waiting for the owner, and other notices. */
	readonly notices = new Container();
	readonly status = new StatusLine();
	readonly root = new Container();
	#frame: LiveFrame = { type: "live", busy: false, turns: 0, tools: [], compacting: false };
	readonly #pending = new Map<string, string>();

	readonly header: string;

	constructor(header: string) {
		this.header = header;
		this.root.addChild(new TruncatedText(colors.bold(header), 0, 0));
		this.root.addChild(this.transcript);
		this.root.addChild(this.live);
		this.root.addChild(this.notices);
		this.root.addChild(new Spacer(1));
		this.root.addChild(this.status);
		this.#renderStatus();
	}

	/** The stored conversation before attaching. */
	history(lines: readonly TranscriptLine[]): void {
		for (const line of lines) {
			if (line.role === "user") this.#add(userLine(line.text));
			else if (line.role === "send_to_user") this.#add(new Text(colors.magenta(`agent → you: ${line.text}`), 0, 0));
			else this.#assistant(line.text);
		}
		if (lines.length > 0) this.#add(new Text(colors.gray("── attached ──"), 0, 0));
	}

	/** Show one event from the server. */
	apply(event: AttachEvent): void {
		switch (event.type) {
			case "live":
				this.#frame = event;
				this.#renderLive();
				this.#renderStatus();
				return;
			case "activity":
				for (const item of event.items) this.#activity(item);
				return;
			case "answer":
				// A done answer is in the activity already, as the assistant's text.
				if (event.status !== "done") this.#add(new Text(colors.red(`no answer: ${event.text}`), 0, 0));
				return;
			case "message":
				this.#add(new Text(colors.magenta(`agent → you: ${event.text}`), 0, 0));
				return;
			case "approval": {
				const request = event.request;
				if (request.status === "pending") {
					this.#pending.set(
						request.code,
						`${colors.yellow(`approval ${request.code}`)} ${request.tool} ${colors.gray(clip(JSON.stringify(request.args), 120))}\n` +
							`  ${request.reason}\n  ${colors.gray(`/approve ${request.code}  or  /deny ${request.code}`)}`,
					);
				} else {
					this.#pending.delete(request.code);
					this.#add(new Text(colors.gray(`approval ${request.code}: ${request.status}`), 0, 0));
				}
				this.#renderNotices();
				this.#renderStatus();
				return;
			}
			case "error":
				this.note(colors.red(event.error));
				return;
			case "closed":
				this.note(colors.red(`disconnected (${event.code}${event.reason ? `: ${event.reason}` : ""})`));
				return;
			default:
				return;
		}
	}

	/** A line from the client itself, such as a command's result. */
	note(text: string): void {
		this.#add(new Text(text, 0, 0));
	}

	/** The agent is working: a run is under way. */
	get busy(): boolean {
		return this.#frame.busy;
	}

	render(width: number): readonly string[] {
		return this.root.render(width);
	}

	#activity(item: ActivityItem): void {
		switch (item.kind) {
			case "user":
				this.#add(userLine(item.text));
				return;
			case "assistant":
				this.#assistant(item.text);
				return;
			case "tool_call":
				this.#add(new Text(`${colors.cyan("●")} ${colors.bold(item.name)} ${colors.gray(item.args)}`, 0, 0));
				return;
			case "tool_result": {
				const lines = item.text.trimEnd().split("\n");
				const shown = lines.slice(0, 6).join("\n") + (lines.length > 6 ? `\n… ${lines.length - 6} more lines` : "");
				const color = item.isError ? colors.red : colors.gray;
				this.#add(new Text(color(indent(shown || "(no output)")), 0, 0));
				return;
			}
			case "summary":
				this.#add(new Text(colors.gray(`── ${item.text} ──`), 0, 0));
				return;
		}
	}

	#assistant(text: string): void {
		this.#add(new Markdown(text, 0, 0, MARKDOWN_THEME));
	}

	#add(component: Component): void {
		this.transcript.addChild(new Spacer(1));
		this.transcript.addChild(component);
	}

	#renderLive(): void {
		this.live.clear();
		const frame = this.#frame;
		if (frame.text !== undefined) {
			this.live.addChild(new Spacer(1));
			this.live.addChild(new Markdown(frame.text, 0, 0, MARKDOWN_THEME, { color: colors.dim }));
		}
		for (const tool of frame.tools) {
			if (tool.status === "done") continue;
			this.live.addChild(
				new Text(`${colors.cyan(STATUS[tool.status] ?? "?")} ${tool.name} ${colors.gray(tool.status)}`, 0, 0),
			);
			if (tool.output !== undefined) this.live.addChild(new Text(colors.gray(indent(tool.output)), 0, 0));
		}
	}

	#renderNotices(): void {
		this.notices.clear();
		for (const text of this.#pending.values()) {
			this.notices.addChild(new Spacer(1));
			this.notices.addChild(new Text(text, 0, 0));
		}
	}

	#renderStatus(): void {
		const frame = this.#frame;
		const parts: string[] = [];
		if (frame.busy) {
			parts.push(
				colors.yellow(
					frame.thinking ? "thinking" : frame.tools.some((t) => t.status !== "done") ? "running tools" : "working",
				),
			);
			if (frame.turns > 0) parts.push(`${frame.turns} tool round${frame.turns === 1 ? "" : "s"}`);
		} else {
			parts.push(colors.green("idle"));
		}
		if (frame.compacting) parts.push("compacting");
		if (frame.retry !== undefined) parts.push(colors.red(`retrying: ${frame.retry.error}`));
		if (frame.failure !== undefined && !frame.busy) {
			parts.push(
				colors.red(
					`last run ended: ${frame.failure.reason}${frame.failure.detail ? ` (${frame.failure.detail})` : ""}`,
				),
			);
		}
		if (this.#pending.size > 0) parts.push(colors.yellow(`${this.#pending.size} waiting for you`));
		parts.push(colors.gray("Enter send · Esc interrupt · /help"));
		this.status.setText(parts.join(colors.gray(" · ")));
	}
}

/** One line, cut to the terminal's width. */
class StatusLine implements Component {
	#text = "";
	setText(text: string): void {
		this.#text = text;
	}
	render(width: number): string[] {
		return [truncateToWidth(this.#text, width)];
	}
	invalidate(): void {}
}

function userLine(text: string): Component {
	return new Text(`${colors.blue("you ›")} ${text}`, 0, 0);
}

function indent(text: string): string {
	return text
		.split("\n")
		.map((line) => `  ${line}`)
		.join("\n");
}

function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)}...` : text;
}
