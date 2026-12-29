// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// `gbot attach`: a terminal client for a running gbot server. It shows the agent's conversation as it happens (the
// answer as it streams, each tool call and its result, requests waiting for approval) and lets you steer it: a message
// sent while the agent works joins the running turn, Esc interrupts it, and one key answers a request waiting for
// approval: y approves, n denies, t allows its tool for this task, a always allows it, Y approves every request
// waiting. A spinner on the status line turns while the agent works. Tool calls and their results show with
// `activity` on (`--activity`, or /activity while attached). /new starts a chat of its own beside the main one, and
// /chats lists the chats to switch between them; /delete deletes the one followed. /mcp lists the agent's MCP servers,
// and reloads, switches off or on again one of them.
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
import { AttachClient, type AttachOptions, type ChatInfo, type McpServerInfo } from "./attach-client.ts";
import { AttachView, colors, SPINNER_MS } from "./attach-view.ts";

const SELECT_THEME: SelectListTheme = {
	selectedPrefix: colors.cyan,
	selectedText: colors.bold,
	description: colors.gray,
	scrollInfo: colors.gray,
	noMatch: colors.gray,
};
const EDITOR_THEME: EditorTheme = { borderColor: colors.gray, selectList: SELECT_THEME };
const MAIN: ChatInfo = { id: "main", title: "Main", main: true };

export const ATTACH_HELP = `Enter sends a message; while the agent works it joins the running turn.
Alt+Enter starts a new line. Esc interrupts the agent's current run.
With requests waiting for approval and nothing typed, one key answers the first (oldest) request:
  y  approve        n  deny
  t  allow its tool for this task (later calls run without asking until your next message)
  a  always allow its tool (later calls run without asking until you revoke it)
  Y  approve every request waiting
/approve <code>, /deny <code>, /task <code>, /always <code>   answer a request by its code
/approvals                      list the requests waiting
/activity [on|off]              show or hide tool calls, their results and other background activity
/new [title]                    start a new chat, with its own history; memory and skills are shared
/chats [number]                 list the chats, or switch to one by its number in the list
/rename <title>                 rename this chat (not the main one)
/delete                         delete this chat and its history (asks again first); back to the main chat
/mcp                            list the MCP servers, their state and tools
/mcp reload [name]              connect to one server again, or to all; the tools change at once
/mcp disable <name>             switch a server off: its tools go, its settings and sign-in stay
/mcp enable <name>              switch it on again
/quit (or Ctrl+D on an empty line)   leave; the agent keeps running`;

export interface AttachAppOptions extends AttachOptions {
	/** Stored lines to show first. Default 40. */
	readonly history?: number;
	/** Default: this process's terminal. */
	readonly terminal?: Terminal;
	/** Show tool calls, their results and other background activity. Default false; /activity toggles it. */
	readonly activity?: boolean;
	/** The command printed on leaving, to attach again. Default `gbot attach` (with `--agent` when given). */
	readonly again?: string;
}

/** Run the attach client until the user leaves. Resolves with the exit code. */
export async function runAttach(options: AttachAppOptions): Promise<number> {
	const client = new AttachClient(options);
	const base = `gbot attach · ${client.options.url}${options.agent ? ` · ${options.agent}` : ""}`;
	const view = new AttachView(base, { activity: options.activity ?? false });
	/** The header names the chat, unless it is the main one. */
	const title = (chat: { main: boolean; title: string } | undefined) =>
		view.setHeader(chat === undefined || chat.main ? base : `${base} · ${chat.title}`);
	/** The chats as /chats listed them last, so a number picks one. */
	let listed: ChatInfo[] = [];
	/** The chat a first /delete asked about: a second /delete, next, deletes it. */
	let deleting: string | undefined;
	// Built now, started once connected: events render as they arrive.
	const tui = new TuiMainScreen(options.terminal ?? new ProcessTerminal());
	const editor = new Editor(tui, EDITOR_THEME, { paddingX: 1 });
	tui.addChild(view.root);
	tui.addChild(editor);
	tui.setFocus(editor);
	// The spinner turns only while the agent works and waits for no one, so an idle screen stays still.
	let spinner: ReturnType<typeof setInterval> | undefined;
	const animate = () => {
		if (view.spinning && spinner === undefined) {
			spinner = setInterval(() => {
				view.spin();
				tui.requestRender();
			}, SPINNER_MS);
		} else if (!view.spinning && spinner !== undefined) {
			clearInterval(spinner);
			spinner = undefined;
		}
	};
	const unsubscribe = client.on((event) => {
		view.apply(event);
		animate();
		tui.requestRender();
	});

	let agent: string;
	try {
		agent = await client.connect();
		if (client.chat !== "main") title((await client.chats()).find((chat) => chat.id === client.chat));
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
		clearInterval(spinner);
		tui.stop();
		unsubscribe();
		client.close();
		const again = options.again ?? `gbot attach${options.agent ? ` --agent ${options.agent}` : ""}`;
		console.log(`Left ${agent}; it keeps running. Attach again with: ${again}`);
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
		const confirming = deleting;
		deleting = undefined;
		switch (name) {
			case "/quit":
			case "/exit":
				return leave();
			case "/help":
				return view.note(colors.gray(ATTACH_HELP));
			case "/approve":
			case "/deny":
			case "/task":
			case "/always": {
				if (arg === undefined) return view.note(colors.red(`${name} needs a request code`));
				return await decide(arg.toUpperCase(), name.slice(1) as "approve" | "deny" | "task" | "always");
			}
			case "/activity": {
				view.activity = arg === undefined ? !view.activity : arg !== "off";
				view.note(colors.gray(`activity ${view.activity ? "shown" : "hidden"}`));
				tui.requestRender();
				return;
			}
			case "/new": {
				const rest = text.slice(name.length).trim();
				const chat = await client.createChat(rest === "" ? undefined : rest);
				await follow(chat);
				view.note(colors.gray("new chat: its own history; memory and skills are shared. /chats lists the chats."));
				tui.requestRender();
				return;
			}
			case "/chats": {
				if (arg !== undefined) {
					const chat = /^\d+$/.test(arg) ? listed[Number(arg) - 1] : listed.find((one) => one.id === arg);
					if (chat === undefined) return view.note(colors.red(`no chat ${arg}: /chats lists them`));
					await follow(chat);
					tui.requestRender();
					return;
				}
				listed = await client.chats();
				const lines = listed.map((chat, index) => {
					const here = chat.id === client.chat ? colors.cyan(" ← here") : "";
					const id = chat.main ? "" : colors.gray(`  (id ${chat.id})`);
					return `${String(index + 1).padStart(3)}  ${chat.title}${id}${here}`;
				});
				view.note(colors.gray(`chats (/chats <number> switches):\n${lines.join("\n")}`));
				tui.requestRender();
				return;
			}
			case "/rename": {
				const rest = text.slice(name.length).trim();
				if (rest === "") return view.note(colors.red("/rename needs a title"));
				if (client.chat === "main")
					return view.note(colors.red("the main chat keeps its name; /new starts another"));
				const chat = await client.renameChat(client.chat, rest);
				title(chat);
				view.note(colors.gray(`renamed: ${chat.title}`));
				tui.requestRender();
				return;
			}
			case "/delete": {
				if (client.chat === "main") return view.note(colors.red("the main chat cannot be deleted"));
				if (confirming !== client.chat) {
					deleting = client.chat;
					const chat = (await client.chats()).find((one) => one.id === client.chat);
					view.note(
						colors.yellow(
							`delete "${chat?.title ?? client.chat}" and its history for good? /delete again to confirm`,
						),
					);
					tui.requestRender();
					return;
				}
				// Off the chat first, so its socket's end is not news here.
				const gone = client.chat;
				await follow(MAIN);
				await client.deleteChat(gone);
				view.note(colors.gray("chat deleted; what the agent saved to its memory stays"));
				tui.requestRender();
				return;
			}
			case "/mcp": {
				const [action, server] = text.split(/\s+/).slice(1);
				if (action === undefined || action === "list") {
					showMcp((await client.mcp()).servers);
					return;
				}
				if (action !== "reload" && action !== "disable" && action !== "enable") {
					return view.note(colors.red("use /mcp, /mcp reload [name], /mcp disable <name> or /mcp enable <name>"));
				}
				if (action !== "reload" && server === undefined)
					return view.note(colors.red(`/mcp ${action} needs a name`));
				view.note(
					colors.gray(action === "reload" ? `reloading ${server ?? "every server"}…` : `${action} ${server}…`),
				);
				tui.requestRender();
				showMcp(await client.mcpAction(action, server));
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
				// Shown now, not when the server has stored it.
				client.send(text);
				view.echo(text);
				tui.requestRender();
		}
	}

	/** MCP servers, one line each: name, state, tools, and what is wrong. */
	function showMcp(servers: readonly McpServerInfo[]): void {
		if (servers.length === 0) {
			view.note(colors.gray("no MCP servers"));
		} else {
			const width = Math.max(...servers.map((server) => server.name.length));
			const lines = servers.map((server) => {
				const state = mcpState(server);
				const tools = server.state === "disabled" ? "" : colors.gray(`  ${server.tools.length} tools`);
				const where = colors.gray(`  ${server.kind}${server.source === "config" ? ", config" : ""}`);
				const error = server.error === undefined ? "" : colors.yellow(`\n${" ".repeat(width + 4)}${server.error}`);
				return `  ${server.name.padEnd(width)}  ${state}${tools}${where}${error}`;
			});
			view.note(`MCP servers:\n${lines.join("\n")}`);
		}
		tui.requestRender();
	}

	/** Show another chat: its stored lines, and from now on what happens in it. */
	async function follow(chat: ChatInfo): Promise<void> {
		await client.switchChat(chat.id);
		view.reset();
		title(chat);
		view.history(await client.transcript(options.history ?? 40));
		view.note(colors.gray(chat.main ? "main chat" : `chat: ${chat.title}`));
		animate();
	}

	/** Answer one request, and show the others an `always` approved with it. */
	async function decide(code: string, decision: "approve" | "deny" | "task" | "always"): Promise<void> {
		const request = await client.decide(code, decision);
		view.apply({ type: "approval", request });
		animate();
		if (request.also !== undefined && request.also.length > 0) {
			const mark = request.always === true ? { always: true as const } : { task: true as const };
			for (const other of view.waiting.filter((waiting) => request.also?.includes(waiting.code))) {
				view.apply({ type: "approval", request: { ...other, status: "approved", decidedBy: "api", ...mark } });
			}
		}
		tui.requestRender();
	}

	/** y, n, t, a or Y on an empty editor answers the first request waiting; Y approves them all. */
	async function key(data: string): Promise<void> {
		const waiting = view.waiting;
		const first = waiting[0];
		if (first === undefined) return;
		if (data === "Y") {
			for (const request of waiting) await decide(request.code, "approve");
			return;
		}
		if ((data === "a" || data === "t") && first.alwaysAsk === true) {
			view.note(colors.yellow(`${first.tool} asks before every call: press y or n`));
			tui.requestRender();
			return;
		}
		const decisions = { y: "approve", n: "deny", t: "task", a: "always" } as const;
		await decide(first.code, decisions[data as keyof typeof decisions]);
	}

	tui.addInputListener((data) => {
		if (["y", "n", "t", "a", "Y"].includes(data) && editor.getText() === "" && view.waiting.length > 0) {
			void key(data).catch((error: unknown) => {
				view.note(colors.red((error as Error).message));
				tui.requestRender();
			});
			return { consume: true };
		}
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
		// Deleted elsewhere, such as in the dashboard: back to the main chat.
		if (event.type === "chat_deleted") {
			void follow(MAIN)
				.then(() => {
					view.note(colors.yellow("this chat was deleted; back to the main chat"));
					tui.requestRender();
				})
				.catch((error: unknown) => view.note(colors.red((error as Error).message)));
		}
	});

	tui.start();
	return await finished;
}

/** A server's state as a word, colored by whether it needs you. */
export function mcpState(server: Pick<McpServerInfo, "state">): string {
	switch (server.state) {
		case "connected":
			return colors.green("connected");
		case "cached":
			return colors.yellow("not answering, last tools offered");
		case "sign-in":
			return colors.yellow("needs a sign-in");
		case "unreachable":
			return colors.red("unreachable");
		case "error":
			return colors.red("not started");
		case "disabled":
			return colors.gray("disabled");
		default:
			return colors.gray("pending");
	}
}
