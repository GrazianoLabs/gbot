// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Chats: more conversations with the agent beside its main one, each with its own history and context, as a chat app
// has them. The main chat is the agent's root conversation: channels (email, Telegram) and routines use it, and it
// cannot be renamed. A new chat is a conversation of its own with the same tools; what the agent knows (memory,
// skills, MCP servers, its computer) is shared by every chat. Chats are kept in the storage, so they survive restarts.
// They belong to the agent's owner: with `users`, to the first owner. See "Chats" in docs/PROGRAMMERS_MANUAL.md.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Storage } from "@earendil-works/pi-durable";
import { type Conversation, type ConversationId, defineDoc } from "@earendil-works/pi-durable";
import { agentChoices } from "@gbot/sdk";
import type { AgentHost } from "./agent-host.ts";
import { erasable } from "./database.ts";
import { removeConversations } from "./erasure.ts";
import { Router } from "./router.ts";

/** The main chat's ID: the agent's root conversation. */
export const MAIN_CHAT = "main";

/** The longest chat title kept; a longer one is cut. */
export const TITLE_MAX = 80;

/** A chat as `GET /v1/chats` lists it. */
export interface Chat {
	/** `main`, or the chat's own ID. */
	readonly id: string;
	/** Its title: given when it was made or renamed, else the start of its first message. */
	readonly title: string;
	/** True for the main chat. */
	readonly main: boolean;
	/** When it was made (ISO). The main chat has none. */
	readonly createdAt?: string;
	/** When its last message arrived through the API (ISO), when one has. */
	readonly lastMessageAt?: string;
}

// A type, not an interface: stored documents must be JSON objects, which an interface is not to TypeScript.
type StoredChat = {
	/** The conversation's ID. */
	readonly conversation: number;
	title?: string;
	readonly createdAt: string;
	lastMessageAt?: string;
};

/**
 * The chats beside the main one, by ID, on the agent's root conversation. `erasing` holds the conversations of deleted
 * chats until their rows are gone, so that a delete a crash cut off is finished when the chats open again.
 */
export const ChatsDoc = defineDoc<{ chats: { [id: string]: StoredChat }; erasing?: number[] }>({
	kind: "gbot.chats",
	version: 1,
	scope: "session",
	initial: () => ({ chats: {} }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

/** What each chat's router is made with: the agent's router settings, outbox and refusals. */
export type ChatRouterSettings = ConstructorParameters<typeof Router>[1];

export interface ChatsOptions {
	/** The main chat's router: the agent's own. */
	readonly main: Router;
	/** The settings each new chat's router gets, such as the agent's outbox. */
	readonly router?: ChatRouterSettings;
	/**
	 * Called for each chat's conversation as it opens or is made, before it takes a message: with `users`, it counts
	 * the conversation as the first owner's, for their tools and spending.
	 */
	readonly adopt?: (conversation: Conversation, context: Context) => Promise<void>;
	/**
	 * The storage the host was opened on: a deleted chat's conversation is removed from it, when gbot opened it (SQLite
	 * or Postgres). Without it, or on another storage, a deleted chat leaves the list and its rows stay.
	 */
	readonly storage?: Storage;
	/** Where offloaded tool output is kept, when the agent offloads: a deleted chat's goes too. */
	readonly outputs?: string;
	readonly now?: () => number;
	readonly onLog?: (line: string) => void;
}

/** What a chat's delete removed, in numbers. */
export interface ChatDeleted {
	readonly id: string;
	/** False when the storage cannot be erased from: the chat left the list, and its rows stay. */
	readonly erased: boolean;
	readonly conversations?: number;
	readonly entries?: number;
	readonly files?: number;
}

/** The chats of one agent. `open()` it once the host is open, before any message arrives. */
export class Chats {
	readonly host: AgentHost;
	private readonly options: ChatsOptions;
	private readonly routers = new Map<string, Router>();
	private readonly stored = new Map<string, StoredChat>();
	private readonly now: () => number;
	private readonly deleted = new Set<(id: string) => void>();
	/** One delete at a time. */
	private queue: Promise<unknown> = Promise.resolve();

	private constructor(host: AgentHost, options: ChatsOptions) {
		this.host = host;
		this.options = options;
		this.now = options.now ?? Date.now;
		this.routers.set(MAIN_CHAT, options.main);
	}

	/** Open the chats kept in the storage: each conversation joins the agent's own, with its own router. */
	static async open(host: AgentHost, options: ChatsOptions, context: Context = BACKGROUND_CONTEXT): Promise<Chats> {
		const chats = new Chats(host, options);
		const doc = await host.harness.snapshot(ChatsDoc, context);
		// A delete the last process was cut off in is finished before anything else reads the storage.
		const pending = doc?.erasing ?? [];
		if (pending.length > 0 && options.storage !== undefined && erasable(options.storage))
			await chats.erase([...pending], context);
		for (const [id, chat] of Object.entries(doc?.chats ?? {})) {
			const conversation = await host.harness.conversation(chat.conversation as unknown as ConversationId, context);
			if (conversation === undefined) continue;
			await chats.join(id, { ...chat }, conversation, context);
		}
		return chats;
	}

	/** Every chat, the main one first, then the most recently used. */
	list(): Chat[] {
		const others = [...this.stored.entries()]
			.map(([id, chat]) => this.shown(id, chat))
			.sort((a, b) => (b.lastMessageAt ?? b.createdAt ?? "").localeCompare(a.lastMessageAt ?? a.createdAt ?? ""));
		return [{ id: MAIN_CHAT, title: "Main", main: true }, ...others];
	}

	/** One chat, or `undefined` for an unknown ID. */
	get(id: string): Chat | undefined {
		if (id === MAIN_CHAT) return this.list()[0];
		const chat = this.stored.get(id);
		return chat === undefined ? undefined : this.shown(id, chat);
	}

	/** A chat's router, or `undefined` for an unknown ID. */
	router(id: string = MAIN_CHAT): Router | undefined {
		return this.routers.get(id);
	}

	/** A chat's conversation, or `undefined` for an unknown ID. */
	conversation(id: string = MAIN_CHAT): Conversation | undefined {
		return this.routers.get(id)?.conversation;
	}

	/** The chat whose router took in a message, by the message's ID: `undefined` when none did. */
	of(messageId: string): string | undefined {
		for (const [id, router] of this.routers) if (router.status(messageId) !== undefined) return id;
		return undefined;
	}

	/** The chat a conversation is, such as the one a rollout came from: `undefined` for the main chat or a helper's. */
	chatOf(conversationId: unknown): string | undefined {
		for (const [id, chat] of this.stored) if (chat.conversation === Number(conversationId)) return id;
		return undefined;
	}

	/** The chats beside the main one with their conversations, for exports. */
	conversations(): { chat: string; conversation: Conversation }[] {
		return [...this.stored.keys()].flatMap((id) => {
			const conversation = this.routers.get(id)?.conversation;
			return conversation === undefined ? [] : [{ chat: id, conversation }];
		});
	}

	/** Make a new, empty chat. Its title is `title`, else the start of its first message. */
	async create(title?: string, context: Context = BACKGROUND_CONTEXT): Promise<Chat> {
		const clean = cleanTitle(title);
		const host = this.host;
		const conversation = await host.harness.createConversation(
			{ ownership: { kind: "ownerless" }, agent: agentChoices(host.agent) },
			context,
		);
		const id = String(conversation.id);
		const chat: StoredChat = {
			conversation: conversation.id as unknown as number,
			...(clean === undefined ? {} : { title: clean }),
			createdAt: new Date(this.now()).toISOString(),
		};
		await host.root.commit(async (tx) => {
			(await tx.doc(ChatsDoc)).chats[id] = chat;
		}, context);
		await this.join(id, chat, conversation, context);
		return this.shown(id, chat);
	}

	/** Rename a chat. The main chat keeps its name. */
	async rename(id: string, title: string, context: Context = BACKGROUND_CONTEXT): Promise<Chat> {
		const chat = this.stored.get(id);
		if (chat === undefined)
			throw new ChatError(id === MAIN_CHAT ? "the main chat cannot be renamed" : `no chat ${id}`);
		const clean = cleanTitle(title);
		if (clean === undefined) throw new ChatError("`title` must be a non-empty string");
		await this.host.root.commit(async (tx) => {
			const stored = (await tx.doc(ChatsDoc)).chats[id];
			if (stored !== undefined) stored.title = clean;
		}, context);
		chat.title = clean;
		return this.shown(id, chat);
	}

	/**
	 * Delete a chat: stop it, take it off the list, and remove its conversation from the storage, with what gbot
	 * recorded about it (logged messages, approval requests, feedback, offloaded tool output). What the agent saved to
	 * its memory or skills, or left on its computer, stays. The main chat cannot be deleted.
	 */
	delete(id: string, context: Context = BACKGROUND_CONTEXT): Promise<ChatDeleted> {
		const next = this.queue.then(() => this.deleteNow(id, context));
		this.queue = next.catch(() => undefined);
		return next;
	}

	/** Hear about each chat that is deleted, as it leaves the list. Returns a function that stops listening. */
	onDelete(listener: (id: string) => void): () => void {
		this.deleted.add(listener);
		return () => this.deleted.delete(listener);
	}

	/**
	 * Note that a message arrived in a chat: it moves to the top of the list, and an untitled chat takes the start of
	 * its first message as its title. Nothing is written for the main chat.
	 */
	async touch(id: string, text: string, context: Context = BACKGROUND_CONTEXT): Promise<void> {
		const chat = this.stored.get(id);
		if (chat === undefined) return;
		const at = new Date(this.now()).toISOString();
		const title = chat.title ?? cleanTitle(text);
		await this.host.root.commit(async (tx) => {
			const stored = (await tx.doc(ChatsDoc)).chats[id];
			if (stored === undefined) return;
			stored.lastMessageAt = at;
			if (stored.title === undefined && title !== undefined) stored.title = title;
		}, context);
		chat.lastMessageAt = at;
		if (title !== undefined) chat.title = title;
	}

	/** Read back the messages the chats' routers took in before a restart. The main router restores itself. */
	async restore(): Promise<void> {
		await Promise.all([...this.routers].filter(([id]) => id !== MAIN_CHAT).map(([, router]) => router.restore()));
	}

	/** Close the chats' routers. The main router is closed with the agent. */
	async close(): Promise<void> {
		await Promise.all([...this.routers].filter(([id]) => id !== MAIN_CHAT).map(([, router]) => router.close()));
	}

	private async deleteNow(id: string, context: Context): Promise<ChatDeleted> {
		const chat = this.stored.get(id);
		if (chat === undefined)
			throw new ChatError(id === MAIN_CHAT ? "the main chat cannot be deleted" : `no chat ${id}`);
		const router = this.routers.get(id);
		const conversation = router?.conversation;
		// No message gets in from here: what the router holds goes to the conversation, then the conversation stops.
		this.routers.delete(id);
		this.stored.delete(id);
		for (const listener of this.deleted) listener(id);
		await router?.close();
		await conversation?.abort(context, { background: true }).catch(() => undefined);
		const erasing = this.options.storage !== undefined && erasable(this.options.storage);
		// Off the list, and recorded as being erased, in one commit: a crash from here on still finishes the delete.
		await this.host.root.commit(async (tx) => {
			const doc = await tx.doc(ChatsDoc);
			delete doc.chats[id];
			if (erasing) doc.erasing = [...(doc.erasing ?? []), chat.conversation];
		}, context);
		if (conversation !== undefined) this.host.removeMain(conversation.id);
		if (!erasing) {
			this.options.onLog?.(`chats: deleted chat ${id}; this storage cannot be erased from, so its rows stay`);
			return { id, erased: false };
		}
		const erased = await this.erase([chat.conversation], context);
		return { id, erased: true, conversations: erased.conversations, entries: erased.entries, files: erased.files };
	}

	/** Remove deleted chats' conversations from the storage, and their record as being erased. */
	private async erase(roots: number[], context: Context) {
		const storage = this.options.storage;
		if (storage === undefined || !erasable(storage)) throw new ChatError("this storage cannot be erased from");
		const erased = await removeConversations(
			this.host,
			storage,
			roots,
			{
				...(this.options.outputs === undefined ? {} : { outputs: this.options.outputs }),
				...(this.options.onLog === undefined ? {} : { onLog: this.options.onLog }),
			},
			context,
		);
		await this.host.root.commit(async (tx) => {
			const doc = await tx.doc(ChatsDoc);
			const left = (doc.erasing ?? []).filter((each) => !roots.includes(each));
			if (left.length === 0) delete doc.erasing;
			else doc.erasing = left;
		}, context);
		this.options.onLog?.(
			`chats: erased ${roots.length} chat conversation(s): ${erased.entries} entries, ${erased.tasks} tasks, ` +
				`${erased.records} record(s), ${erased.files} file(s)`,
		);
		return erased;
	}

	private async join(id: string, chat: StoredChat, conversation: Conversation, context: Context): Promise<void> {
		// Start from all of the agent's tools, so a chat made before a tool was added gets it.
		await conversation.configure({ ...agentChoices(this.host.agent), tools: null }, context);
		await this.options.adopt?.(conversation, context);
		this.host.addMain(conversation);
		await this.host.trackSampling(conversation, context);
		this.stored.set(id, chat);
		this.routers.set(id, new Router(this.host, { ...this.options.router, conversation }));
	}

	private shown(id: string, chat: StoredChat): Chat {
		return {
			id,
			title: chat.title ?? "New chat",
			main: false,
			createdAt: chat.createdAt,
			...(chat.lastMessageAt === undefined ? {} : { lastMessageAt: chat.lastMessageAt }),
		};
	}
}

/** A request about chats that cannot be done, such as an unknown chat: the API answers it with its message. */
export class ChatError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ChatError";
	}
}

/** A title on one line, cut to `TITLE_MAX` characters; `undefined` when nothing is left. */
export function cleanTitle(title: unknown): string | undefined {
	if (typeof title !== "string") return undefined;
	const line = title.replace(/\s+/g, " ").trim();
	if (line === "") return undefined;
	return line.length <= TITLE_MAX ? line : `${line.slice(0, TITLE_MAX - 1).trimEnd()}…`;
}
