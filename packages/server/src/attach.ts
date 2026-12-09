// Copyright (c) 2026 Graziano Labs Corp. All rights reserved.
//
// `gbot attach`: a terminal client for a running gbot server. It shows the agent's conversation as it happens (the
// answer as it streams, each tool call and its result, requests waiting for approval) and lets you steer it: a message
// sent while the agent works joins the running turn, Esc interrupts it, and /approve and /deny answer its requests.
// Closing it changes nothing on the server: the agent keeps running. See "Attaching to a running agent" in
// docs/PROGRAMMERS_MANUAL.md.
import {
	Editor,
	type EditorTheme,
	Key,
	matchesKey,
	ProcessTerminal,
	type SelectListTheme,
	type Terminal,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { AttachClient, type AttachOptions } from "./attach-client.ts";
import { AttachView, colors } from "./attach-view.ts";

const SELECT_THEME: SelectListTheme = {
	selectedPrefix: colors.cyan,
	selectedText: colors.bold,
	description: colors.gray,
	scrollInfo: colors.gray,
	noMatch: colors.gray,
};
const EDITOR_THEME: EditorTheme = { borderColor: colors.gray, selectList: SELECT_THEME };

export const ATTACH_HELP = `Enter sends a message; while the agent works it joins the running turn.
Alt+Enter starts a new line. Esc interrupts the agent's current run.
/approve <code>, /deny <code>   answer a request waiting for approval
/approvals                      list the requests waiting
/quit (or Ctrl+D on an empty line)   leave; the agent keeps running`;

export interface AttachAppOptions extends AttachOptions {
	/** Stored lines to show first. Default 40. */
	readonly history?: number;
	/** Default: this process's terminal. */
	readonly terminal?: Terminal;
}

/** Run the attach client until the user leaves. Resolves with the exit code. */
export async function runAttach(options: AttachAppOptions): Promise<number> {
	const client = new AttachClient(options);
	const view = new AttachView(`gbot attach · ${client.options.url}${options.agent ? ` · ${options.agent}` : ""}`);
	// Built now, started once connected: events render as they arrive.
	const tui = new TuiMainScreen(options.terminal ?? new ProcessTerminal());
	const editor = new Editor(tui, EDITOR_THEME, { paddingX: 1 });
	tui.addChild(view.root);
	tui.addChild(editor);
	tui.setFocus(editor);
	const unsubscribe = client.on((event) => {
		view.apply(event);
		tui.requestRender();
	});

	let agent: string;
	try {
		agent = await client.connect();
		view.history(await client.transcript(options.history ?? 40));
		for (const request of await client.approvals().catch(() => [])) view.apply({ type: "approval", request });
	} catch (error) {
		unsubscribe();
		client.close();
		console.error(`gbot attach: ${(error as Error).message}`);
		return 1;
	}
	view.note(colors.gray(`attached to ${agent}. /help for keys and commands.`));

	let done: (code: number) => void = () => {};
	const finished = new Promise<number>((resolve) => {
		done = resolve;
	});
	let left = false;
	const leave = (code = 0) => {
		if (left) return;
		left = true;
		tui.stop();
		unsubscribe();
		client.close();
		console.log(
			`gbot: left ${agent}; it keeps running. Attach again with: gbot attach${options.agent ? ` --agent ${options.agent}` : ""}`,
		);
		done(code);
	};

	editor.onSubmit = (raw) => {
		const text = raw.trim();
		if (text === "") return;
		editor.setText("");
		void command(text).catch((error: unknown) => view.note(colors.red((error as Error).message)));
		tui.requestRender();
	};

	async function command(text: string): Promise<void> {
		const [name, arg] = text.split(/\s+/, 2);
		switch (name) {
			case "/quit":
			case "/exit":
				return leave();
			case "/help":
				return view.note(colors.gray(ATTACH_HELP));
			case "/approve":
			case "/deny": {
				if (arg === undefined) return view.note(colors.red(`${name} needs a request code`));
				const request = await client.decide(arg.toUpperCase(), name === "/approve" ? "approve" : "deny");
				view.apply({ type: "approval", request });
				tui.requestRender();
				return;
			}
			case "/approvals": {
				const waiting = await client.approvals();
				if (waiting.length === 0) view.note(colors.gray("no requests waiting"));
				for (const request of waiting) view.apply({ type: "approval", request });
				tui.requestRender();
				return;
			}
			default:
				client.send(text);
		}
	}

	tui.addInputListener((data) => {
		if (matchesKey(data, Key.escape) && view.busy) {
			client.interrupt();
			view.note(colors.yellow("interrupted"));
			tui.requestRender();
			return { consume: true };
		}
		if (matchesKey(data, Key.ctrl("d")) && editor.getText() === "") {
			leave();
			return { consume: true };
		}
		if (matchesKey(data, Key.ctrl("c"))) {
			if (editor.getText() === "") leave();
			else editor.setText("");
			tui.requestRender();
			return { consume: true };
		}
		return undefined;
	});
	client.on((event) => {
		if (event.type === "closed") leave(1);
	});

	tui.start();
	return await finished;
}
