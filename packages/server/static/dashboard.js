// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The gbot dashboard: one page over the server's HTTP and WebSocket API. It keeps the token in this tab (or, when
// asked, in localStorage), and every number on it comes from a `/v1/agents/<name>/...` route. Text from the agent and
// its users is only ever set with textContent; the agent's chat messages go through markdown.js, which builds its
// elements the same way. See "The dashboard" in docs/PROGRAMMERS_MANUAL.md.
"use strict";

const KEY = "gbot.dashboard.token";
const TABS = [
	["chat", "Chat"],
	["approvals", "Approvals"],
	["routines", "Routines"],
	["skills", "Skills"],
	["mcp", "MCP"],
	["memory", "Memory"],
	["usage", "Usage"],
];

const state = { token: "", agent: "", agents: [], product: undefined, tab: "chat", socket: undefined, pending: 0, chat: [], retry: 0, chatId: "main", chats: [] };

/** Make an element: `el("td", { class: "muted" }, "text", child)`. Strings become text nodes, never HTML. */
function el(tag, attrs, ...children) {
	const node = document.createElement(tag);
	for (const [name, value] of Object.entries(attrs ?? {})) {
		if (value === undefined || value === false) continue;
		if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
		else node.setAttribute(name, value === true ? "" : String(value));
	}
	for (const child of children.flat(Infinity)) {
		if (child === undefined || child === null || child === false) continue;
		node.append(child instanceof Node ? child : document.createTextNode(String(child)));
	}
	return node;
}
const $ = (id) => document.getElementById(id);

function readToken() {
	try {
		return sessionStorage.getItem(KEY) || localStorage.getItem(KEY) || "";
	} catch {
		return "";
	}
}
function saveToken(token, remember) {
	try {
		sessionStorage.setItem(KEY, token);
		if (remember) localStorage.setItem(KEY, token);
	} catch {
		// Storage is blocked: the token lasts as long as the page.
	}
}
function forgetToken() {
	try {
		sessionStorage.removeItem(KEY);
		localStorage.removeItem(KEY);
	} catch {}
}

class ApiError extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

/** Call the API for the chosen agent: `api("/routines")` is `/v1/agents/<agent>/routines`. */
async function api(path, init = {}) {
	const base = path.startsWith("/v1/") ? "" : `/v1/agents/${encodeURIComponent(state.agent)}`;
	const response = await fetch(base + path, {
		...init,
		headers: {
			authorization: `Bearer ${state.token}`,
			...(init.body === undefined ? {} : { "content-type": "application/json" }),
		},
	});
	const type = response.headers.get("content-type") || "";
	const body = type.includes("json") ? await response.json() : await response.text();
	if (!response.ok) throw new ApiError(response.status, typeof body === "object" ? body.error : String(body));
	return body;
}

/** A section whose body fills in once `load` returns; a route the agent does not serve says so instead of failing. */
function card(title, load) {
	const body = el("div", {}, el("p", { class: "muted" }, "Loading..."));
	const section = el("section", { class: "card" }, el("h2", {}, title), body);
	const refresh = async () => {
		try {
			const content = await load(refresh);
			body.replaceChildren(...[content].flat(Infinity).filter((node) => node !== undefined && node !== false));
		} catch (error) {
			const off = error instanceof ApiError && error.status === 404 && /no route/.test(error.message);
			body.replaceChildren(
				el("p", { class: off ? "muted" : "error" }, off ? "Not enabled for this agent." : error.message),
			);
		}
	};
	void refresh();
	return section;
}

const when = (iso) => (iso ? new Date(iso).toLocaleString() : "");
const table = (head, rows) =>
	el(
		"div",
		{ class: "scroll" },
		el(
			"table",
			{},
			el("thead", {}, el("tr", {}, head.map((h) => el("th", {}, h)))),
			el("tbody", {}, rows),
		),
	);

// ---- Chat

/** A chat message. The agent's are markdown (see markdown.js); the user's stay as typed. */
function bubble(role, text, label) {
	if (role === "user" || globalThis.gbotMarkdown === undefined) {
		return el("div", { class: `bubble ${role}` }, el("small", {}, label), text);
	}
	const node = el("div", { class: `bubble ${role} md` }, el("small", {}, label));
	node.append(gbotMarkdown.render(gbotMarkdown.parse(text)));
	return node;
}

/** The last image a tool returned before the agent spoke, such as the screenshot its answer describes. */
function imageBubble(item) {
	const { mimeType, data, count } = item.image;
	const what = /computer|screen|browser/.test(item.text) ? "screenshot" : `image from ${item.text}`;
	const label = count > 1 ? `${what}, the last of ${count}` : what;
	const node = el("div", { class: "bubble image" }, el("small", {}, label));
	const img = el("img", { src: `data:${mimeType};base64,${data}`, alt: label, title: "Click to enlarge" });
	img.addEventListener("click", () => {
		img.classList.toggle("zoom");
		node.classList.toggle("zoom");
	});
	node.append(img);
	return node;
}

/** The `chat` query parameter for the chat shown: none for the main one. */
const chatQuery = (sep) => (state.chatId === "main" ? "" : `${sep}chat=${encodeURIComponent(state.chatId)}`);

/** Show another chat: follow its events and read its transcript. */
function openChat(id) {
	state.chatId = id;
	connect();
	show("chat");
}

/** The chats: a menu to switch between them, New chat, and Rename and Delete for a chat other than the main one. */
function chatBar() {
	const menu = el("select", { "aria-label": "Chat" });
	const rename = el("button", { type: "button", class: "act hidden" }, "Rename");
	const remove = el("button", { type: "button", class: "act danger hidden" }, "Delete");
	const fresh = el("button", { type: "button", class: "act" }, "New chat");
	const bar = el("div", { class: "row chats" }, el("div", { class: "grow" }, menu), fresh, rename, remove);
	const fill = async () => {
		try {
			const { chats } = await api("/chats");
			state.chats = chats;
		} catch {
			// A server without chats: only the main one.
			state.chats = [{ id: "main", title: "Main", main: true }];
			fresh.classList.add("hidden");
		}
		if (!state.chats.some((chat) => chat.id === state.chatId)) state.chatId = "main";
		menu.replaceChildren(
			...state.chats.map((chat) =>
				el("option", { value: chat.id, selected: chat.id === state.chatId }, chat.main ? "Main chat" : chat.title),
			),
		);
		rename.classList.toggle("hidden", state.chatId === "main");
		remove.classList.toggle("hidden", state.chatId === "main");
	};
	menu.addEventListener("change", () => openChat(menu.value));
	fresh.addEventListener("click", async () => {
		try {
			const chat = await api("/chats", { method: "POST", body: "{}" });
			openChat(chat.id);
		} catch (error) {
			alertLine(error.message);
		}
	});
	rename.addEventListener("click", async () => {
		const current = state.chats.find((chat) => chat.id === state.chatId);
		const title = prompt("Name this chat", current?.title ?? "");
		if (title === null || title.trim() === "") return;
		try {
			await api(`/chats/${encodeURIComponent(state.chatId)}`, { method: "PATCH", body: JSON.stringify({ title }) });
			await fill();
		} catch (error) {
			alertLine(error.message);
		}
	});
	remove.addEventListener("click", async () => {
		const id = state.chatId;
		const current = state.chats.find((chat) => chat.id === id);
		if (!confirm(`Delete "${current?.title ?? id}" and its history for good? What the agent saved to its memory stays.`))
			return;
		try {
			// Off the chat first, so the end of its events is not news.
			openChat("main");
			await api(`/chats/${encodeURIComponent(id)}`, { method: "DELETE" });
			await state.refreshChats?.();
		} catch (error) {
			alertLine(error.message);
		}
	});
	void fill();
	state.refreshChats = fill;
	return bar;
}

function chatView() {
	const list = el("div", { class: "chat", id: "chat" });
	const input = el("textarea", { placeholder: "Message the agent", rows: 2 });
	const status = el("span", { class: "muted" });
	const send = (event) => {
		event.preventDefault();
		const text = input.value.trim();
		if (text === "") return;
		if (state.socket?.readyState !== WebSocket.OPEN) {
			status.textContent = "Not connected; try again in a moment.";
			return;
		}
		state.socket.send(JSON.stringify({ type: "message", text }));
		list.querySelector("p.muted")?.remove();
		list.append(bubble("user", text, "you"));
		// A new chat takes its first message as its title.
		if (state.chatId !== "main" && state.chats.find((chat) => chat.id === state.chatId)?.title === "New chat") {
			setTimeout(() => void state.refreshChats?.(), 500);
		}
		list.scrollTop = list.scrollHeight;
		input.value = "";
		status.textContent = "Sent; waiting for the answer...";
	};
	input.addEventListener("keydown", (event) => {
		if (event.key === "Enter" && !event.shiftKey) send(event);
	});
	const form = el(
		"form",
		{ class: "row", onsubmit: send },
		el("div", { class: "grow" }, input),
		el("input", { type: "submit", value: "Send" }),
	);
	const section = card("Conversation", async (refresh) => {
		state.chatRefresh = refresh;
		const { items } = await api(`/transcript?images=1${chatQuery("&")}`);
		const labels = { user: "input", assistant: "agent", send_to_user: "agent said" };
		if (items.length === 0 && state.chatId !== "main") {
			list.replaceChildren(el("p", { class: "muted" }, "A new chat: it has its own history, and shares the agent's memory and skills."));
			return [list];
		}
		list.replaceChildren(
			...items
				.slice(-200)
				.map((item) => (item.role === "image" ? imageBubble(item) : bubble(item.role, item.text, labels[item.role]))),
		);
		setTimeout(() => {
			list.scrollTop = list.scrollHeight;
		});
		// Requests waiting for approval sit at the end of the conversation, with their buttons.
		state.chatCards = new Map();
		try {
			const { approvals } = await api("/approvals");
			for (const a of approvals.filter((r) => r.status === "pending").reverse()) chatApproval(list, a);
		} catch {}
		return [list];
	});
	state.chatStatus = status;
	state.approveAll = el("div", { class: "row approve-all hidden" });
	return [chatBar(), section, el("section", { class: "card" }, state.approveAll, form, status)];
}

/** Show a request in the chat: a new one is added, a decided one replaces its card. */
function chatApproval(list, request) {
	const cards = state.chatCards ?? new Map();
	state.chatCards = cards;
	const old = cards.get(request.code);
	if (old === undefined && request.status !== "pending") {
		renderApproveAll();
		return;
	}
	const node = approvalCard(request, { chat: true });
	if (old) old.replaceWith(node);
	else list.append(node);
	cards.set(request.code, node);
	renderApproveAll();
	if (old === undefined) list.scrollTop = list.scrollHeight;
}

/** With two or more requests waiting in the chat, one button approves them all. */
function renderApproveAll() {
	const bar = state.approveAll;
	if (!bar) return;
	const waiting = [...(state.chatCards ?? new Map()).entries()].filter(([, node]) => node.dataset.status === "pending").map(([code]) => code);
	bar.classList.toggle("hidden", waiting.length < 2);
	bar.replaceChildren(
		el("span", { class: "grow muted" }, `${waiting.length} requests waiting for your approval`),
		el("button", { class: "act primary", onclick: () => approveAll(waiting) }, `Approve all ${waiting.length}`),
	);
}

async function approveAll(codes) {
	for (const code of codes) await decideRequest(code, "approve");
}

/** An event from the WebSocket, shown in the chat when it is open. */
function onChatEvent(event) {
	const list = $("chat");
	if (list === null) return;
	if (event.type === "answer") {
		list.append(bubble(event.status === "done" ? "assistant" : "send_to_user", event.text, event.status === "done" ? "agent" : "unanswered"));
		if (state.chatStatus) state.chatStatus.textContent = "";
		// The answer is stored by now: read the transcript again for the screenshots the agent took on the way.
		if (event.status === "done") state.chatRefresh?.();
	} else if (event.type === "message") {
		list.append(bubble("send_to_user", event.text, event.user ? `agent said to ${event.user}` : "agent said"));
	} else return;
	list.scrollTop = list.scrollHeight;
}

// ---- Approvals

/** Answer a request. The server announces the decision on the socket, which updates every view of it. */
async function decideRequest(code, decision) {
	try {
		return await api(`/approvals/${encodeURIComponent(code)}`, { method: "POST", body: JSON.stringify({ decision }) });
	} catch (error) {
		alertLine(error.message);
	}
}

/** One request: its tool, reason and arguments, and while it waits, Approve, Deny and Always allow. */
function approvalCard(a, { chat = false, after } = {}) {
	const decide = (decision) => async (event) => {
		for (const button of event.target.parentElement.querySelectorAll("button")) button.disabled = true;
		await decideRequest(a.code, decision);
		await after?.();
	};
	const auto = { always: "ran without asking (always allowed)", task: "ran without asking (allowed for this task)" };
	const outcome = auto[a.decidedBy] ?? `${a.always ? "always allowed, " : a.task ? "allowed for this task, " : ""}${a.decidedBy ?? ""} ${when(a.decidedAt)}`;
	return el(
		"div",
		{ class: `item${chat ? " approval" : ""}`, "data-code": a.code, "data-status": a.status },
		el(
			"div",
			{ class: "row" },
			el(
				"div",
				{ class: "grow" },
				chat ? el("small", { class: "muted" }, "approval needed ") : undefined,
				el("b", {}, a.tool),
				" ",
				el("span", { class: `pill ${a.status}` }, a.status),
				" ",
				el("span", { class: "muted" }, a.code),
			),
			a.status === "pending"
				? el(
						"span",
						{ class: "buttons" },
						el("button", { class: "act primary", onclick: decide("approve") }, "Approve"),
						el("button", { class: "act danger", onclick: decide("deny") }, "Deny"),
						a.alwaysAsk || !a.turn
							? undefined
							: el("button", { class: "act", onclick: decide("task"), title: `Approve, and run later calls of ${a.tool} without asking until your next message.` }, "For this task"),
						a.alwaysAsk
							? undefined
							: el(
									"button",
									{ class: "act", onclick: decide("always"), title: `Approve, and run later calls of ${a.tool} without asking. Undo it on the Approvals page.` },
									"Always allow",
								),
					)
				: el("span", { class: "muted" }, outcome),
		),
		a.reason ? el("p", {}, a.reason) : undefined,
		el("details", {}, el("summary", { class: "muted" }, `Arguments${a.user ? `, from ${a.user}` : ""}, asked ${when(a.createdAt)}`), el("pre", {}, JSON.stringify(a.args, null, 2))),
	);
}

function approvalsView() {
	return [
		card("Approval requests", async (refresh) => {
			state.refreshApprovals = refresh;
			const { approvals, alwaysAllowed } = await api("/approvals");
			state.pending = approvals.filter((a) => a.status === "pending").length;
			state.alwaysAllowed = alwaysAllowed;
			renderTabs();
			state.refreshAlways?.();
			if (approvals.length === 0) return el("p", { class: "muted" }, "No requests yet.");
			const waiting = approvals.filter((a) => a.status === "pending").map((a) => a.code);
			return [
				waiting.length > 1
					? el(
							"div",
							{ class: "row approve-all" },
							el("span", { class: "grow muted" }, `${waiting.length} requests waiting`),
							el("button", { class: "act primary", onclick: async () => { await approveAll(waiting); await refresh(); } }, `Approve all ${waiting.length}`),
						)
					: undefined,
				approvals.map((a) => approvalCard(a, { after: refresh })),
			];
		}),
		card("Always allowed", async (refresh) => {
			state.refreshAlways = refresh;
			const rules = state.alwaysAllowed ?? (await api("/approvals")).alwaysAllowed;
			state.alwaysAllowed = undefined;
			if (rules === undefined) return el("p", { class: "muted" }, "Only an owner sees these.");
			if (rules.length === 0) {
				return el("p", { class: "muted" }, 'No tools yet. "Always allow" on a request lets the later calls of its tool run without asking.');
			}
			return [
				el("p", { class: "muted" }, "Calls of these tools run without asking. Revoke one to be asked again."),
				rules.map((rule) => alwaysRow(rule, refresh)),
			];
		}),
	];
}

/** A tool the owner always allows, with a Revoke button. */
function alwaysRow(rule, refresh) {
	const revoke = async () => {
		try {
			await api(`/approvals/always/${encodeURIComponent(rule.tool)}`, { method: "DELETE" });
		} catch (error) {
			alertLine(error.message);
		}
		await refresh();
	};
	return el(
		"div",
		{ class: "row item" },
		el("div", { class: "grow" }, el("b", {}, rule.tool), el("br"), el("span", { class: "muted" }, `since ${when(rule.since)}, from ${rule.by}${rule.code ? ` (request ${rule.code})` : ""}`)),
		el("button", { class: "act danger", onclick: revoke }, "Revoke"),
	);
}

// ---- Routines

function routinesView() {
	const list = card("Routines", async (refresh) => {
		const { routines } = await api("/routines");
		state.refreshRoutines = refresh;
		if (routines.length === 0) return el("p", { class: "muted" }, "No routines.");
		const remove = (name) => async () => {
			if (!confirm(`Delete routine ${name}?`)) return;
			try {
				await api(`/routines/${encodeURIComponent(name)}`, { method: "DELETE" });
			} catch (error) {
				alertLine(error.message);
			}
			await refresh();
		};
		return routines.map((r) =>
			el(
				"div",
				{ class: "item" },
				el(
					"div",
					{ class: "row" },
					el(
						"div",
						{ class: "grow" },
						el("b", {}, r.name),
						" ",
						el("span", { class: "pill", title: r.source === "config" ? "Defined in the config file" : "Made by the agent or here" }, r.source),
						el("br"),
						el(
							"span",
							{ class: "muted" },
							r.everyTurns
								? `every ${r.everyTurns} messages · next after ${r.turnsLeft} more`
								: [r.cron ? `${r.cron} (${r.timezone})` : `once, ${when(r.at)}`, " · next ", r.next ? when(r.next) : "running now"],
						),
					),
					r.source === "agent" ? el("button", { class: "act danger", onclick: remove(r.name) }, "Delete") : undefined,
				),
				r.prompt.length > 160
					? el("details", {}, el("summary", { class: "muted" }, `${r.prompt.slice(0, 120)}...`), el("p", {}, r.prompt))
					: el("p", {}, r.prompt),
			),
		);
	});
	const message = el("p", { class: "muted" }, "Runs reach the agent as a message from the routine; it tells you what matters.");
	const form = el(
		"form",
		{
			class: "grid",
			onsubmit: async (event) => {
				event.preventDefault();
				const data = Object.fromEntries(new FormData(event.target).entries());
				const spec = { name: data.name, prompt: data.prompt, catchUp: data.catchUp };
				if (data.when === "cron") spec.cron = data.schedule;
				else spec.at = new Date(data.schedule).toISOString();
				if (data.timezone) spec.timezone = data.timezone;
				try {
					await api("/routines", { method: "POST", body: JSON.stringify(spec) });
					event.target.reset();
					message.textContent = `Created ${spec.name}.`;
					message.className = "muted";
					await state.refreshRoutines?.();
				} catch (error) {
					message.textContent = error.message;
					message.className = "error";
				}
			},
		},
		el("label", {}, "Name", el("input", { type: "text", name: "name", required: true, pattern: "[a-z0-9][a-z0-9-]*", placeholder: "morning-briefing" })),
		el("label", {}, "Kind", el("select", { name: "when" }, el("option", { value: "cron" }, "Repeating (cron)"), el("option", { value: "at" }, "Once (date and time)"))),
		el("label", {}, "Schedule", el("input", { type: "text", name: "schedule", required: true, placeholder: "0 8 * * 1-5  or  2026-12-24 09:00" })),
		el("label", {}, "Time zone", el("input", { type: "text", name: "timezone", value: Intl.DateTimeFormat().resolvedOptions().timeZone })),
		el("label", {}, "Missed runs", el("select", { name: "catchUp" }, el("option", { value: "latest" }, "Run the latest"), el("option", { value: "skip" }, "Skip"), el("option", { value: "all" }, "Run all"))),
		el("label", { class: "wide" }, "Prompt", el("textarea", { name: "prompt", required: true, placeholder: "Give me a short briefing: today's calendar, open approvals, anything I asked you to watch." })),
		el("div", {}, el("input", { type: "submit", value: "Add routine" })),
	);
	return [list, el("section", { class: "card" }, el("h2", {}, "New routine"), form, message)];
}

// ---- Skills

function skillsView() {
	const detail = el("div");
	const list = card("Skills", async (refresh) => {
		const { skills, deletedSkills = [], skillUse = {} } = await api("/memory");
		const pin = (name, pinned) => async () => {
			try {
				await api(`/memory/skills/${encodeURIComponent(name)}/pin`, { method: "PUT", body: JSON.stringify({ pinned }) });
				await refresh();
			} catch (error) {
				alertLine(error.message);
			}
		};
		const used = (name) => {
			const use = skillUse[name];
			if (use === undefined) return "";
			return use.uses === 0 ? `not loaded yet (since ${when(use.lastUsed)})` : `${use.uses}×, last ${when(use.lastUsed)}`;
		};
		const show = (skill, history) => {
			const restore = (version) => async () => {
				if (!confirm(`Make the version of ${when(version.at)} the current ${skill.name}?`)) return;
				try {
					await api(`/memory/skills/${encodeURIComponent(skill.name)}/restore`, {
						method: "POST",
						body: JSON.stringify({ version: version.id }),
					});
					await refresh();
					await open(skill.name)();
				} catch (error) {
					alertLine(error.message);
				}
			};
			detail.replaceChildren(
				el(
					"section",
					{ class: "card" },
					el("h2", {}, skill.name, skill.deleted ? (skillUse[skill.name]?.archivedAt ? " (archived)" : " (deleted)") : ""),
					el("p", { class: "muted" }, skill.description),
					skill.files?.length > 0 ? el("p", { class: "muted" }, `Files: ${skill.files.join(", ")}`) : undefined,
					el("pre", {}, skill.body),
					skill.source === "agent" && !skill.deleted
						? el(
								"button",
								{
									class: "act danger",
									onclick: async () => {
										if (!confirm(`Delete skill ${skill.name}? Its versions are kept and you can restore it.`)) return;
										try {
											await api(`/memory/skills/${encodeURIComponent(skill.name)}`, { method: "DELETE" });
											detail.replaceChildren();
											await refresh();
										} catch (error) {
											alertLine(error.message);
										}
									},
								},
								"Delete this skill",
							)
						: undefined,
					history.length === 0
						? undefined
						: [
								el("h2", { style: "margin-top:14px" }, "Earlier versions"),
								history.map((version) =>
									el(
										"details",
										{ class: "item" },
										el("summary", {}, `Replaced ${when(version.at)}`),
										el("p", { class: "muted" }, version.description),
										el("pre", {}, version.body),
										el("button", { class: "act", onclick: restore(version) }, "Restore this version"),
									),
								),
							],
				),
			);
			detail.scrollIntoView({ behavior: "smooth" });
		};
		const open = (name, deleted = false) => async () => {
			try {
				const { versions } = await api(`/memory/skills/${encodeURIComponent(name)}/history`);
				if (deleted) {
					const latest = versions[0];
					show({ name, description: latest?.description ?? "", body: latest?.body ?? "", source: "agent", deleted: true }, versions);
				} else show(await api(`/memory/skills/${encodeURIComponent(name)}`), versions);
			} catch (error) {
				alertLine(error.message);
			}
		};
		if (skills.length === 0 && deletedSkills.length === 0) return el("p", { class: "muted" }, "No skills yet.");
		return [
			table(
				["Skill", "Source", "Used", "When to use it", ""],
				skills.map((s) => {
					const pinned = skillUse[s.name]?.pinned === true;
					return el(
						"tr",
						{},
						el("td", {}, el("button", { class: "act", onclick: open(s.name) }, s.name)),
						el("td", {}, el("span", { class: "pill" }, s.source === "agent" ? "written by the agent" : "config")),
						el("td", { class: "muted" }, used(s.name)),
						el("td", {}, s.description),
						el(
							"td",
							{},
							s.source !== "agent" ? undefined : el(
								"button",
								{ class: pinned ? "act primary" : "act", title: "A pinned skill is never archived, and the agent cannot delete it", onclick: pin(s.name, !pinned) },
								pinned ? "Pinned" : "Pin",
							),
						),
					);
				}),
			),
			deletedSkills.length === 0
				? undefined
				: el(
						"p",
						{ class: "muted" },
						"Deleted or archived, with versions to restore: ",
						deletedSkills.map((name) => [
							el(
								"button",
								{ class: "act", onclick: open(name, true) },
								skillUse[name]?.archivedAt ? `${name} (archived ${when(skillUse[name].archivedAt)})` : name,
							),
							" ",
						]),
					),
		];
	});
	return [list, detail];
}

// ---- Memory

function memoryView() {
	const note = el("div");
	const hits = el("div");
	const search = el(
		"form",
		{
			class: "row",
			onsubmit: async (event) => {
				event.preventDefault();
				const q = new FormData(event.target).get("q");
				try {
					const result = await api(`/memory/search?q=${encodeURIComponent(q)}`);
					hits.replaceChildren(
						result.hits.length === 0
							? el("p", { class: "muted" }, "Nothing found.")
							: table(["", "Title", "Snippet"], result.hits.map((h) => el("tr", {}, el("td", {}, h.kind), el("td", {}, h.title), el("td", {}, h.snippet)))),
					);
				} catch (error) {
					hits.replaceChildren(el("p", { class: "error" }, error.message));
				}
			},
		},
		el("div", { class: "grow" }, el("input", { type: "text", name: "q", placeholder: "Search notes and logs" })),
		el("input", { type: "submit", value: "Search" }),
	);
	const core = card("Memory", async () => {
		const memory = await api("/memory");
		const profile = el("textarea", {}, memory.profile);
		const saved = el("span", { class: "muted" });
		const days = Object.keys(memory.logs).sort().reverse().slice(0, 7);
		const scratch = Object.entries(memory.scratchpad);
		return [
			el("h2", {}, "Core profile"),
			profile,
			el(
				"p",
				{ class: "row" },
				el(
					"button",
					{
						class: "act primary",
						onclick: async () => {
							try {
								await api("/memory/profile", { method: "PUT", body: JSON.stringify({ text: profile.value }) });
								saved.textContent = "Saved.";
							} catch (error) {
								saved.textContent = error.message;
							}
						},
					},
					"Save profile",
				),
				saved,
			),
			el("h2", {}, "Scratchpad"),
			scratch.length === 0
				? el("p", { class: "muted" }, "Empty.")
				: table(["Key", "Note", "Expires"], scratch.map(([key, s]) => el("tr", {}, el("td", {}, key), el("td", {}, s.text), el("td", {}, when(s.expiresAt))))),
			el("h2", {}, "Recent logs"),
			days.length === 0
				? el("p", { class: "muted" }, "No logs yet.")
				: days.map((day) =>
						el(
							"details",
							{ open: day === days[0] },
							el("summary", {}, day),
							el("ul", {}, Object.values(memory.logs[day]).sort((a, b) => a.at.localeCompare(b.at)).map((line) => el("li", {}, line.text))),
						),
					),
			el("h2", {}, "Notes"),
			memory.notes.length === 0
				? el("p", { class: "muted" }, "No notes yet.")
				: table(
						["Title", "Updated"],
						memory.notes.map((n) =>
							el(
								"tr",
								{},
								el(
									"td",
									{},
									el(
										"button",
										{
											class: "act",
											onclick: async () => {
												const found = await api(`/memory/notes/${encodeURIComponent(n.id)}`);
												note.replaceChildren(el("section", { class: "card" }, el("h2", {}, found.title), el("pre", {}, found.text)));
												note.scrollIntoView({ behavior: "smooth" });
											},
										},
										n.title,
									),
								),
								el("td", {}, when(n.updatedAt)),
							),
						),
					),
		];
	});
	return [el("section", { class: "card" }, el("h2", {}, "Search"), search, hits), core, note];
}

// ---- Usage

function usageView() {
	return [
		card("Spending", async () => {
			const { budget, days } = await api("/usage?days=14");
			const total = days.reduce((sum, d) => sum + d.usd, 0);
			const requests = days.reduce((sum, d) => sum + d.requests, 0);
			const stat = (label, value) => el("div", { class: "stat" }, el("span", { class: "muted" }, label), el("b", {}, value));
			return [
				el(
					"div",
					{ class: "stats" },
					stat("Today", `$${(days[0]?.usd ?? 0).toFixed(2)}`),
					stat("Last 14 days", `$${total.toFixed(2)}`),
					stat("Model requests", String(requests)),
					stat("Daily budget", budget ? `$${budget.dailyUsd}${budget.over ? " (used up)" : ""}` : "none"),
				),
				el("p"),
				table(
					["Day", "Cost", "Requests", "Tokens in / out", "Models"],
					days.map((d) =>
						el(
							"tr",
							{},
							el("td", {}, d.day),
							el("td", {}, `$${d.usd.toFixed(2)}`),
							el("td", {}, String(d.requests)),
							el("td", {}, `${d.tokens.input + d.tokens.cacheRead + d.tokens.cacheWrite} / ${d.tokens.output}`),
							el("td", {}, Object.keys(d.models).join(", ")),
						),
					),
				),
			];
		}),
	];
}

// ---- MCP servers

const MCP_STATES = {
	connected: ["approved", "connected"],
	cached: ["pending", "not answering; last tools offered"],
	"sign-in": ["pending", "sign in needed"],
	unreachable: ["denied", "not reachable"],
	error: ["denied", "not started"],
	disabled: ["", "disabled"],
	pending: ["pending", "not loaded yet"],
};

/** Wait for the server to come back from a restart: a start later than `before`. */
async function restartedSince(before, status) {
	for (let i = 0; i < 90; i++) {
		await new Promise((done) => setTimeout(done, 1000));
		status.textContent = `Restarting to load the change${".".repeat((i % 3) + 1)}`;
		try {
			const now = await api("/mcp");
			if (now.startedAt !== before) return now;
		} catch {}
	}
	throw new Error("The server did not come back within 90 seconds; see its log.");
}

/** Lines of `Name: value` (headers) or `NAME=value` (environment) as an object. */
function pairs(text, separator) {
	const out = {};
	for (const line of text.split("\n").map((l) => l.trim()).filter(Boolean)) {
		const at = line.indexOf(separator);
		if (at <= 0) throw new Error(`"${line}" is not ${separator === ":" ? "Name: value" : "NAME=value"}`);
		out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
	}
	return out;
}

function mcpView() {
	const status = el("p", { class: "muted" });
	let startedAt = "";
	let refreshList;
	const after = async (answer, done) => {
		if (!answer.restarting) {
			status.textContent = answer.reloaded === false ? `${done} It loads at the server's next start.` : done;
			return refreshList?.();
		}
		await restartedSince(startedAt, status);
		status.textContent = done;
		await refreshList?.();
	};
	const signIn = (name) => async () => {
		try {
			const result = await api(`/oauth/${encodeURIComponent(name)}/sign-in`, { method: "POST" });
			if (result.signedIn) {
				status.textContent = `You are signed in to ${name}.`;
				return;
			}
			window.open(result.link, "_blank", "noopener");
			status.textContent = `Sign in to ${name} in the new tab. The sign-in comes back to this server: open this dashboard from the machine it runs on, unless it has a public URL. Its tools are offered once you have.`;
		} catch (error) {
			alertLine(error.message);
		}
	};
	/** Reload one server (or all of them), or switch one off or on: the agent's tools change at once. */
	const act = (name, action, done) => async (event) => {
		const button = event?.currentTarget;
		if (button) button.disabled = true;
		status.className = "muted";
		status.textContent = action === "reload" ? `Reloading ${name ?? "every server"}...` : `${done}...`;
		try {
			const path = name === undefined ? "/mcp/reload" : `/mcp/servers/${encodeURIComponent(name)}/${action}`;
			const answer = await api(path, { method: "POST", body: "{}" });
			await after(answer, done);
		} catch (error) {
			alertLine(error.message);
		} finally {
			if (button) button.disabled = false;
		}
	};
	const remove = (name) => async () => {
		if (!confirm(`Remove the MCP server ${name} and its tokens?`)) return;
		try {
			await after(await api(`/mcp/servers/${encodeURIComponent(name)}`, { method: "DELETE" }), `Removed ${name}.`);
		} catch (error) {
			alertLine(error.message);
		}
	};
	const list = card("MCP servers", async (refresh) => {
		refreshList = refresh;
		const { servers, manage, alwaysAllowed = [], ...rest } = await api("/mcp");
		startedAt = rest.startedAt;
		adding.classList.toggle("hidden", !manage);
		if (servers.length === 0) return el("p", { class: "muted" }, "No MCP servers yet. Add one below: each gives the agent more tools.");
		const reloadAll = el("div", { class: "row" }, el("span", { class: "grow muted" }, `${servers.length} server${servers.length === 1 ? "" : "s"}`), el("button", { class: "act", onclick: act(undefined, "reload", "Reloaded every server.") }, "Reload all"));
		return [reloadAll, ...servers.map((s) => {
			const [pill, label] = MCP_STATES[s.state] ?? ["", s.state];
			const where = s.url ?? [s.command, ...(s.args ?? [])].join(" ");
			const notes = [
				s.source === "config" ? "from the config file" : undefined,
				s.oauth ? (s.signedIn?.length ? `OAuth, signed in: ${s.signedIn.join(", ")}` : "OAuth") : undefined,
				`approval: ${s.approval}`,
				s.only ? `only ${s.only.join(", ")}` : undefined,
			].filter(Boolean);
			return el(
				"div",
				{ class: "item" },
				el(
					"div",
					{ class: "row" },
					el(
						"div",
						{ class: "grow" },
						el("b", {}, s.name),
						" ",
						el("span", { class: `pill ${pill}` }, label),
						" ",
						el("span", { class: "pill" }, s.kind),
						el("br"),
						el("span", { class: "muted" }, where),
					),
					s.oauth && !s.disabled ? el("button", { class: `act${s.state === "sign-in" ? " primary" : ""}`, onclick: signIn(s.name) }, "Sign in") : undefined,
					s.disabled ? undefined : el("button", { class: "act", title: "Connect again and list its tools", onclick: act(s.name, "reload", `Reloaded ${s.name}.`) }, "Reload"),
					manage
						? s.disabled
							? el("button", { class: "act primary", onclick: act(s.name, "enable", `Enabled ${s.name}.`) }, "Enable")
							: el("button", { class: "act", title: "Switch it off, keeping its settings and sign-in", onclick: act(s.name, "disable", `Disabled ${s.name}.`) }, "Disable")
						: undefined,
					s.source === "added" && manage ? el("button", { class: "act danger", onclick: remove(s.name) }, "Remove") : undefined,
				),
				s.error ? el("p", { class: "error" }, s.error) : undefined,
				el("p", { class: "muted" }, notes.join(" · ")),
				s.tools.length > 0
					? el("details", {}, el("summary", { class: "muted" }, `${s.tools.length} tool${s.tools.length === 1 ? "" : "s"}`), el("p", {}, s.tools.join(", ")))
					: undefined,
				alwaysAllowed
					.filter((rule) => rule.tool.startsWith(`mcp__${s.name}__`))
					.map((rule) => alwaysRow(rule, refresh)),
			);
		})];
	});
	const kind = el("select", { name: "kind" }, el("option", { value: "remote" }, "Remote (URL)"), el("option", { value: "local" }, "Local program (command)"), el("option", { value: "json" }, "Paste a configuration (JSON)"));
	const fields = {
		remote: [
			el("label", { class: "wide" }, "URL", el("input", { type: "text", name: "url", placeholder: "https://api.githubcopilot.com/mcp/" })),
			el("label", {}, "Bearer token (kept encrypted)", el("input", { type: "password", name: "token", autocomplete: "off", placeholder: "for Authorization: Bearer ..." })),
			el("label", {}, "Sign in with OAuth", el("select", { name: "oauth" }, el("option", { value: "" }, "No"), el("option", { value: "yes" }, "Yes, in the browser"))),
			el("label", { class: "wide" }, "Other headers, one Name: value a line (kept encrypted)", el("textarea", { name: "headers", placeholder: "X-MCP-Toolsets: repos,issues" })),
		],
		local: [
			el("label", {}, "Command", el("input", { type: "text", name: "command", placeholder: "npx" })),
			el("label", { class: "wide" }, "Arguments, one a line", el("textarea", { name: "args", placeholder: "-y\n@modelcontextprotocol/server-filesystem\n/Users/you/Documents" })),
			el("label", { class: "wide" }, "Environment, one NAME=value a line (kept encrypted)", el("textarea", { name: "env", placeholder: "API_KEY=..." })),
		],
		json: [
			el("label", { class: "wide" }, "The server's entry, as its documentation gives it for Claude", el("textarea", { name: "json", placeholder: '{ "command": "npx", "args": ["-y", "some-mcp-server"], "env": { "API_KEY": "..." } }' })),
		],
	};
	const box = el("div", { class: "contents" });
	const pick = () => box.replaceChildren(...fields[kind.value]);
	kind.addEventListener("change", pick);
	pick();
	const form = el(
		"form",
		{
			class: "grid",
			onsubmit: async (event) => {
				event.preventDefault();
				const data = Object.fromEntries(new FormData(event.target).entries());
				let entry;
				try {
					if (kind.value === "json") {
						entry = JSON.parse(data.json);
						if (entry.mcpServers) entry = Object.values(entry.mcpServers)[0];
					} else if (kind.value === "remote") {
						const headers = pairs(data.headers ?? "", ":");
						if (data.token) headers.Authorization = `Bearer ${data.token}`;
						entry = { url: data.url, ...(Object.keys(headers).length ? { headers } : {}), ...(data.oauth ? { oauth: true } : {}) };
					} else {
						const env = pairs(data.env ?? "", "=");
						const args = (data.args ?? "").split("\n").map((a) => a.trim()).filter(Boolean);
						entry = { command: data.command, args, ...(Object.keys(env).length ? { env } : {}) };
					}
					if (data.tools) entry.tools = data.tools.split(",").map((t) => t.trim()).filter(Boolean);
					if (data.approval !== "writes") entry.approval = data.approval;
				} catch (error) {
					status.textContent = error.message;
					status.className = "error";
					return;
				}
				status.className = "muted";
				status.textContent = `Checking ${data.name}...`;
				try {
					const answer = await api(`/mcp/servers/${encodeURIComponent(data.name)}`, { method: "PUT", body: JSON.stringify(entry) });
					const test = answer.test;
					const checked = test?.ok
						? `Connected: ${test.tools.length} tools.`
						: test?.signIn
							? "Saved; sign in to it once it is loaded."
							: test
								? `Saved, but it did not answer: ${test.error}`
								: "Saved.";
					event.target.reset();
					pick();
					await after(answer, `${data.name}: ${checked}`);
				} catch (error) {
					status.textContent = error.message;
					status.className = "error";
				}
			},
		},
		el("label", {}, "Name", el("input", { type: "text", name: "name", required: true, pattern: "[A-Za-z0-9_\\-]+", placeholder: "github" })),
		el("label", {}, "Kind", kind),
		box,
		el("label", {}, "Only these tools (optional)", el("input", { type: "text", name: "tools", placeholder: "search_issues, get_issue" })),
		el(
			"label",
			{},
			"Ask me before",
			el("select", { name: "approval" }, el("option", { value: "writes" }, "Calls that change something"), el("option", { value: "all" }, "Every call"), el("option", { value: "none" }, "Never")),
		),
		el("div", {}, el("input", { type: "submit", value: "Add server" })),
	);
	const adding = el(
		"section",
		{ class: "card hidden" },
		el("h2", {}, "Add a server"),
		el("p", { class: "muted" }, "Tokens and environment values are kept encrypted. The agent has a new server's tools at once, without a restart."),
		form,
	);
	return [list, el("div", {}, status), adding];
}

// ---- Shell

const VIEWS = { chat: chatView, approvals: approvalsView, routines: routinesView, skills: skillsView, mcp: mcpView, memory: memoryView, usage: usageView };

function alertLine(text) {
	const line = el("p", { class: "error" }, text);
	$("view").prepend(line);
	setTimeout(() => line.remove(), 6000);
}

function renderTabs() {
	$("tabs").replaceChildren(
		...TABS.map(([id, label]) =>
			el(
				"button",
				{ class: id === state.tab ? "active" : undefined, onclick: () => show(id) },
				label,
				id === "approvals" && state.pending > 0 ? el("span", { class: "badge" }, String(state.pending)) : undefined,
			),
		),
	);
}

function show(tab) {
	state.tab = tab;
	try {
		history.replaceState(null, "", `#${tab}`);
	} catch {}
	renderTabs();
	$("view").replaceChildren(...VIEWS[tab]());
}

function setLive(on, text) {
	$("live").className = `dot ${on ? "on" : "off"}`;
	$("live-text").textContent = text;
}

/** Follow the agent's events: answers and messages for the chat, approval requests for the badge. */
function connect() {
	state.socket?.close();
	const scheme = location.protocol === "https:" ? "wss" : "ws";
	const url = `${scheme}://${location.host}/v1/agents/${encodeURIComponent(state.agent)}/events?token=${encodeURIComponent(state.token)}${chatQuery("&")}`;
	const socket = new WebSocket(url);
	state.socket = socket;
	socket.addEventListener("open", () => {
		state.retry = 0;
		setLive(true, "live");
	});
	socket.addEventListener("message", (message) => {
		let event;
		try {
			event = JSON.parse(message.data);
		} catch {
			return;
		}
		if (event.type === "approval") {
			const list = $("chat");
			if (list !== null) chatApproval(list, event.request);
			if (event.request.status === "pending") {
				state.pending++;
				renderTabs();
			} else void countPending();
			if (state.tab === "approvals") state.refreshApprovals?.();
		} else if (event.type === "chat_deleted") {
			// Deleted elsewhere, such as in a terminal: back to the main chat.
			openChat("main");
		} else if (event.type === "error" && state.chatStatus) {
			state.chatStatus.textContent = event.error;
		} else onChatEvent(event);
	});
	socket.addEventListener("close", () => {
		if (state.socket !== socket) return;
		setLive(false, "reconnecting");
		const delay = Math.min(30_000, 1000 * 2 ** state.retry++);
		setTimeout(() => {
			if (state.socket === socket) connect();
		}, delay);
	});
}

async function start() {
	try {
		const health = await (await fetch("/v1/health")).json();
		brand(health);
		const { agents } = await api("/v1/agents");
		state.agents = agents;
	} catch (error) {
		forgetToken();
		return login(error instanceof ApiError && error.status === 401 ? "That token was not accepted." : error.message);
	}
	const select = $("agent");
	select.replaceChildren(...state.agents.map((name) => el("option", { value: name }, name)));
	state.agent = state.agents[0];
	// The menu switches agents, so it shows only when there are two or more. A plain gbot server names its one agent.
	select.classList.toggle("hidden", state.agents.length < 2);
	$("agent-name").textContent = state.agents.length === 1 && state.product === undefined ? state.agent : "";
	select.onchange = () => {
		state.agent = select.value;
		state.chatId = "main";
		state.pending = 0;
		connect();
		show(state.tab);
		void countPending();
	};
	$("login").classList.add("hidden");
	$("app").classList.remove("hidden");
	const hash = location.hash.slice(1);
	connect();
	show(VIEWS[hash] ? hash : "chat");
	void countPending();
}

async function countPending() {
	try {
		const { approvals } = await api("/approvals");
		state.pending = approvals.filter((a) => a.status === "pending").length;
		renderTabs();
	} catch {}
}

/**
 * Name the page after the product the server runs as (config `product`), such as "Ergo 0.6.4", else gbot and gbot's
 * version.
 */
function brand(health) {
	const product = health.product;
	state.product = product;
	const name = product?.name ?? "gbot";
	const version = product === undefined ? health.version : product.version;
	$("product").textContent = name;
	$("version").textContent = version === undefined ? "" : `v${version}`;
	$("login-title").textContent = `${name} dashboard`;
	document.title = `${name} dashboard`;
}

function login(error) {
	$("app").classList.add("hidden");
	$("login").classList.remove("hidden");
	$("login-error").textContent = error ?? "";
	$("token").focus();
}

$("login-form").addEventListener("submit", (event) => {
	event.preventDefault();
	state.token = $("token").value.trim();
	saveToken(state.token, $("remember").checked);
	void start();
});
$("logout").addEventListener("click", () => {
	forgetToken();
	state.socket?.close();
	state.socket = undefined;
	state.token = "";
	login();
});

// `gbot serve` can print a link with the token after `#token=`: a fragment never reaches the server or its logs.
const fragment = /^#token=([^&]+)/.exec(location.hash);
if (fragment) {
	saveToken(decodeURIComponent(fragment[1]), false);
	history.replaceState(null, "", location.pathname);
}
state.token = readToken();
if (state.token) void start();
else {
	login();
	fetch("/v1/health")
		.then((response) => response.json())
		.then(brand)
		.catch(() => {});
}
