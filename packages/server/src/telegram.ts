// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The Telegram channel: Telegram posts each update for the bot to a webhook, or gbot asks for them (long polling), and
// the Bot API sends the agent's answers. See "Telegram" in docs/PROGRAMMERS_MANUAL.md.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Webhook } from "./api.ts";
import { type ApprovalRequest, type Approvals, approvalAnswer } from "./approvals.ts";
import type { Delivery } from "./delivery.ts";
import { sameSecret } from "./email.ts";
import type { Feedback } from "./feedback.ts";
import type { MessageRouter, MessageStatus, Outbox, RouterEvent } from "./router.ts";
import type { UserConversations } from "./users.ts";

export interface TelegramSettings {
	/** The bot's token from @BotFather. Default: `TELEGRAM_BOT_TOKEN`. */
	readonly botToken?: string;
	/**
	 * Telegram user IDs of the owner. Messages from anyone else are dropped. With the config's `users`, leave it out:
	 * every user's `telegram` IDs are taken, and owners' IDs answer approvals.
	 */
	readonly owners?: readonly number[];
	/**
	 * The secret Telegram sends in `X-Telegram-Bot-Api-Secret-Token` with each update: 16 to 256 letters, digits, `-`
	 * or `_`. Default: `GBOT_TELEGRAM_SECRET`. Without one the bot sends messages but takes none in.
	 */
	readonly webhookSecret?: string;
	/**
	 * The public URL of the webhook, such as `https://gbot.example.com/v1/telegram/webhook`. When set, gbot registers it
	 * with Telegram (`setWebhook`, with the secret) at each start. Leave it out to register the webhook yourself.
	 */
	readonly webhookUrl?: string;
	/**
	 * Ask Telegram for updates (long polling, `getUpdates`) instead of taking them at a webhook: no public URL, tunnel
	 * or secret is needed, so it works on a laptop or behind a firewall. At start gbot removes any webhook the bot has.
	 * Only one program may poll a bot at a time. Default false. Not with `webhookUrl`.
	 */
	readonly polling?: boolean;
	/** Also send `send_to_user` messages to the user of the conversation that sent them (the first owner). Default true. */
	readonly notify?: boolean;
	/**
	 * Take messages in group chats the bot was added to: a user's message that mentions the bot (`@<bot>`) or replies
	 * to it becomes a background message from that user, which the agent answers with `send_to_user` if at all.
	 * Default false: group messages are dropped.
	 */
	readonly groups?: boolean;
	/** The bot's username, without `@`, for mentions in groups. Default: asked of Telegram (`getMe`) at start. */
	readonly botUsername?: string;
}

/** The part of a Telegram `Update` gbot reads. */
export interface TelegramUpdate {
	readonly update_id: number;
	readonly message?: {
		readonly message_id: number;
		readonly from?: { readonly id: number; readonly is_bot?: boolean };
		readonly chat: { readonly id: number; readonly type: string; readonly title?: string };
		readonly text?: string;
		readonly caption?: string;
		/** The message this one replies to. */
		readonly reply_to_message?: { readonly from?: { readonly id: number } };
	};
	/** A tap on a button: of an approval request, or a thumbs up or down under an answer. */
	readonly callback_query?: {
		readonly id: string;
		readonly from: { readonly id: number };
		readonly data?: string;
		readonly message?: {
			readonly message_id: number;
			readonly chat: { readonly id: number };
			readonly text?: string;
		};
	};
}

export interface TelegramChannelOptions extends TelegramSettings {
	readonly router: MessageRouter;
	/** The agent's users: who each Telegram ID is, and whose conversation a `send_to_user` came from. */
	readonly users?: UserConversations;
	readonly outbox?: Outbox;
	/** Send answers and notifications as durable deliveries: retried after a failure, and sent after a restart. */
	readonly delivery?: Delivery;
	/** Send the agent's approval requests to the first owner, with Approve and Deny buttons. Needs `delivery`. */
	readonly approvals?: Approvals;
	/** Take thumbs up and down on answers; with `feedback.buttons`, answers carry the buttons. */
	readonly feedback?: Feedback;
	/** The webhook's path. Default `/v1/telegram/webhook`; a server with several agents uses `/v1/telegram/<agent>/webhook`. */
	readonly path?: string;
	/** The Bot API. Default: `TELEGRAM_API_BASE`, else `https://api.telegram.org`. Tests point it at a fake. */
	readonly apiBase?: string;
	readonly fetch?: typeof fetch;
	/** Lines worth logging: dropped updates, failed sends. */
	readonly onLog?: (line: string) => void;
	/** How long one `getUpdates` call waits for an update, in seconds. Default 30; tests use less. */
	readonly pollSeconds?: number;
	/** Waits after a failed `getUpdates`, in ms, longest last. Default 1 s doubling to 60 s. */
	readonly pollRetryMs?: readonly number[];
}

/** What gbot made of one update, as the webhook answers it: 503 when it must come again. */
interface Handled {
	readonly status: number;
	readonly text: string;
}

const POLL_RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000];

interface Chat {
	readonly chatId: number;
	readonly messageId: number;
}

/** Telegram's limit on one message's text. */
export const TELEGRAM_MAX_TEXT = 4096;
const MAX_UPDATE = 1024 * 1024;
const CHATS_KEPT = 1000;

/**
 * The Telegram channel. A private message from an owner becomes an owner message (`telegram:<update_id>`), so an
 * update Telegram delivers again is dropped as a repeat; its answer goes back to the chat as a reply to it. With
 * `notify`, `send_to_user` messages go to the first owner too.
 */
export class TelegramChannel {
	readonly webhook: Webhook | undefined;
	private readonly options: TelegramChannelOptions;
	private readonly owners: Set<number>;
	private readonly firstOwner: number | undefined;
	/** The bot's username, for mentions in groups. */
	private username: string | undefined;
	/** With `users`: each user's Telegram IDs, to their name. */
	private readonly members = new Map<number, string>();
	/** The bot's ID, the public part of its token before the colon. */
	readonly botId: string;
	private readonly token: string;
	private readonly secret: string | undefined;
	private readonly chats = new Map<string, Chat>();
	/** The messages that carry each waiting request's buttons, to show its outcome once it is decided elsewhere. */
	private readonly asking = new Map<string, { chat: number; message: number; text: string }[]>();
	private readonly replied = new Set<string>();
	private readonly sends = new Set<Promise<unknown>>();
	/** Messages whose answer is a durable delivery, so the answer event is not sent again. */
	private readonly durable = new Set<string>();
	private readonly unsubscribe: (() => void)[] = [];
	/** Stops the polling loop. */
	private readonly stopPolling = new AbortController();
	private polling: Promise<void> | undefined;

	constructor(options: TelegramChannelOptions) {
		this.options = options;
		const token = options.botToken ?? process.env.TELEGRAM_BOT_TOKEN;
		if (!token)
			throw new Error("telegram: set TELEGRAM_BOT_TOKEN (or telegram.botToken) to the token from @BotFather");
		if (!/^\d+:[\w-]+$/.test(token)) throw new Error("telegram: the bot token does not look like <id>:<secret>");
		this.token = token;
		this.botId = token.slice(0, token.indexOf(":"));
		const owners =
			options.users === undefined
				? (options.owners ?? [])
				: options.users.users.owners.flatMap((user) => user.telegram);
		if (
			options.users === undefined &&
			(owners.length === 0 || !owners.every((owner) => Number.isSafeInteger(owner)))
		) {
			throw new Error("telegram.owners: list the owner's Telegram user IDs, as numbers");
		}
		this.owners = new Set(owners);
		this.firstOwner = owners[0];
		this.username = options.botUsername?.replace(/^@/, "");
		for (const user of options.users?.users.list ?? [])
			for (const id of user.telegram) this.members.set(id, user.name);
		const secret = options.webhookSecret ?? (process.env.GBOT_TELEGRAM_SECRET || undefined);
		if (secret !== undefined && !/^[\w-]{16,256}$/.test(secret)) {
			throw new Error("the Telegram webhook secret must be 16 to 256 letters, digits, - or _");
		}
		if (options.webhookUrl !== undefined && secret === undefined) {
			throw new Error("telegram.webhookUrl needs a webhook secret: set GBOT_TELEGRAM_SECRET");
		}
		if (options.polling === true && options.webhookUrl !== undefined) {
			throw new Error("telegram: use polling or webhookUrl, not both");
		}
		if (options.webhookUrl !== undefined && !options.webhookUrl.startsWith("https://")) {
			throw new Error("telegram.webhookUrl must be an https:// URL");
		}
		this.secret = secret;
		this.webhook =
			secret === undefined || options.polling === true
				? undefined
				: {
						path: options.path ?? "/v1/telegram/webhook",
						handle: (request, response) => {
							const given = request.headers["x-telegram-bot-api-secret-token"];
							if (typeof given !== "string" || !sameSecret(given, secret)) {
								return Promise.resolve(reply(response, 401, "unauthorized"));
							}
							return this.inbound(request, response);
						},
					};
		this.unsubscribe.push(options.router.subscribe((event) => this.onEvent(event)));
		// A request decided somewhere else (the dashboard, gbot attach, email) loses its buttons here too.
		const stopDecided = options.approvals?.onDecided((request) => void this.decidedElsewhere(request));
		if (stopDecided !== undefined) this.unsubscribe.push(stopDecided);
		options.delivery?.register("telegram", (target, text) =>
			this.send(
				Number(target.chatId),
				text,
				typeof target.replyTo === "number" ? target.replyTo : undefined,
				typeof target.approval === "string" ? target.approval : undefined,
				typeof target.feedback === "string" ? target.feedback : undefined,
				target.always === 1,
			),
		);
		if (this.firstOwner !== undefined) {
			options.approvals?.notifyOn("telegram", { chatId: this.firstOwner, replyTo: null });
		}
		// Approvers who are not owners hear about the requests they may decide.
		for (const user of options.users?.users.list ?? []) {
			const chat = user.telegram[0];
			if (user.role !== "owner" && chat !== undefined) {
				options.approvals?.notifyUserOn(user.name, "telegram", { chatId: chat, replyTo: null });
			}
		}
		if (options.outbox !== undefined && (options.notify ?? true)) {
			this.unsubscribe.push(
				options.outbox.subscribe((text, conversationId) => {
					// To the user whose conversation sent it, or the first owner for any other conversation.
					const user = options.users?.userOf(conversationId);
					const first = user === undefined ? this.firstOwner : user.telegram[0];
					if (first === undefined) return;
					if (options.delivery === undefined) this.track(this.send(first, text));
					else {
						const target = { chatId: first, replyTo: null };
						this.track(options.delivery.deliver({ channel: "telegram", target, text }).then(() => undefined));
					}
				}),
			);
		}
	}

	/** Whether a Telegram user may talk to the agent: an owner, or with `users`, any user. */
	private knows(id: number): boolean {
		return this.options.users === undefined ? this.owners.has(id) : this.members.has(id);
	}

	/** A user's message in a group chat: taken, with `groups`, when it mentions or answers the bot. */
	private group(update: TelegramUpdate, sender: number): { id: string } | { dropped: string } {
		const message = update.message as NonNullable<TelegramUpdate["message"]>;
		if (this.options.groups !== true) return { dropped: `a message in a ${message.chat.type} chat` };
		const raw = (message.text ?? message.caption ?? "").trim();
		const mention =
			this.username === undefined ? undefined : new RegExp(`@${this.username.replace(/\W/g, "")}\\b`, "i");
		const mentioned = mention?.test(raw) === true;
		const answered = String(message.reply_to_message?.from?.id ?? "") === this.botId;
		if (!mentioned && !answered) return { dropped: "a group message that does not mention the bot" };
		const text = (mention === undefined ? raw : raw.replace(mention, "")).trim();
		if (text === "") return { dropped: "the message has no text" };
		const user = this.members.get(sender);
		const where =
			message.chat.title === undefined ? "a Telegram group" : `the Telegram group "${message.chat.title}"`;
		return {
			id: this.options.router.accept({
				// The sender gives the ID, and a new gbot may read the same message differently: a repeat.
				onConflict: "repeat",
				channel: "telegram",
				id: String(update.update_id),
				text: `${user ?? "The owner"} wrote in ${where}:\n\n${text}`,
				priority: "background",
				...(user === undefined ? {} : { user }),
			}),
		};
	}

	/** Whether a Telegram user may decide an approval request: an owner, or an approver the config names for its tool. */
	private async mayDecide(id: number, code: string): Promise<boolean> {
		if (this.owners.has(id)) return true;
		const { users, approvals } = this.options;
		const user = users?.users.byTelegram(id);
		if (user === undefined || approvals === undefined) return false;
		const request = await approvals.get(code);
		return request !== undefined && approvals.mayDecide(request, user);
	}

	/**
	 * Register `webhookUrl` with Telegram, when it is set, or with `polling`, remove the bot's webhook and start asking
	 * for updates; with `groups`, learn the bot's username. `gbot serve` calls this at start.
	 */
	async register(): Promise<void> {
		if (this.options.groups === true && this.username === undefined) {
			try {
				const me = (await this.call("getMe", {})) as { username?: string } | undefined;
				if (typeof me?.username === "string") this.username = me.username;
			} catch (error) {
				this.options.onLog?.(
					`telegram: getMe failed, so group mentions are not recognized: ${(error as Error).message}`,
				);
			}
		}
		if (this.options.polling === true) {
			this.polling ??= this.poll();
			return;
		}
		if (this.options.webhookUrl === undefined) return;
		await this.call("setWebhook", {
			url: this.options.webhookUrl,
			secret_token: this.secret,
			allowed_updates: ["message", "callback_query"],
		});
	}

	/** Take one update: an owner's private text message becomes a message, anything else is dropped. */
	receive(update: TelegramUpdate): { id: string } | { dropped: string } {
		const message = update.message;
		if (message === undefined) return { dropped: "not a new message" };
		const sender = message.from?.id;
		if (sender === undefined || !this.knows(sender))
			return {
				dropped: `user ${sender ?? "?"} is not ${this.options.users === undefined ? "an owner" : "a user of this agent"}`,
			};
		if (message.chat.type !== "private") return this.group(update, sender);
		const text = (message.text ?? message.caption ?? "").trim();
		if (text === "") return { dropped: "the message has no text" };
		const id = this.options.router.accept({
			// The sender gives the ID, and a new gbot may read the same message differently: a repeat.
			onConflict: "repeat",
			channel: "telegram",
			id: String(update.update_id),
			text,
			priority: "owner",
			...(this.members.has(sender) ? { user: this.members.get(sender) } : {}),
		});
		this.chats.set(id, { chatId: message.chat.id, messageId: message.message_id });
		if (this.chats.size > CHATS_KEPT) this.chats.delete(this.chats.keys().next().value as string);
		return { id };
	}

	/**
	 * Send a text to a chat, split into Telegram-sized messages; the first replies to `replyTo` when given. With
	 * `approval`, the last carries Approve and Deny buttons for that request, and with `always` an Always allow button
	 * too; with `feedback` (the ID of the message it answers), thumbs up and down buttons.
	 */
	async send(
		chatId: number,
		text: string,
		replyTo?: number,
		approval?: string,
		feedback?: string,
		always = false,
	): Promise<void> {
		const parts = splitText(text.trim() === "" ? "(no answer)" : text);
		for (const [index, part] of parts.entries()) {
			const sent = await this.call("sendMessage", {
				chat_id: chatId,
				text: part,
				...(index === 0 && replyTo !== undefined
					? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }
					: {}),
				...(index === parts.length - 1 && approval !== undefined
					? {
							reply_markup: {
								inline_keyboard: [
									[
										{ text: "Approve", callback_data: `gbot:approve:${approval}` },
										{ text: "Deny", callback_data: `gbot:deny:${approval}` },
									],
									...(always
										? [
												[
													{ text: "For this task", callback_data: `gbot:task:${approval}` },
													{ text: "Always allow", callback_data: `gbot:always:${approval}` },
												],
											]
										: []),
								],
							},
						}
					: index === parts.length - 1 && feedback !== undefined && feedbackData(feedback, 1) !== undefined
						? {
								reply_markup: {
									inline_keyboard: [
										[
											{ text: "👍", callback_data: feedbackData(feedback, 1) },
											{ text: "👎", callback_data: feedbackData(feedback, 0) },
										],
									],
								},
							}
						: {}),
			});
			const message = (sent as { message_id?: unknown } | undefined)?.message_id;
			if (index === parts.length - 1 && approval !== undefined && typeof message === "number") {
				const list = this.asking.get(approval) ?? [];
				list.push({ chat: chatId, message, text: part });
				this.asking.set(approval, list);
			}
		}
	}

	/** Show the outcome of a request decided elsewhere in place of its buttons, on each message that asked. */
	private async decidedElsewhere(request: ApprovalRequest): Promise<void> {
		const messages = this.asking.get(request.code);
		if (messages === undefined) return;
		this.asking.delete(request.code);
		const where =
			request.decidedBy === "api"
				? " on the dashboard or in the terminal"
				: request.decidedBy === "email"
					? " by email"
					: request.decidedBy === "chat"
						? " in gbot chat"
						: request.decidedBy === "telegram"
							? " on Telegram"
							: "";
		const scope = request.always === true ? ", always allowed" : request.task === true ? ", for this task" : "";
		for (const { chat, message, text } of messages) {
			await this.call("editMessageText", {
				chat_id: chat,
				message_id: message,
				text: `${text}\n\n${capitalize(request.status)}${where}${scope}.`,
			}).catch(() => undefined);
		}
	}

	/**
	 * Take a tap on an answer's thumbs up or down. Resolves with what happened, or `undefined` when the update is not
	 * one.
	 */
	async rate(update: TelegramUpdate): Promise<string | undefined> {
		const query = update.callback_query;
		const feedback = this.options.feedback;
		const match = /^gbot:fb:([01]):(.+)$/.exec(query?.data ?? "");
		if (query === undefined || match === null) return undefined;
		if (!this.knows(query.from.id) || feedback === undefined) {
			await this.call("answerCallbackQuery", { callback_query_id: query.id, text: "Not taken." });
			return `a rating from user ${query.from.id} was not taken`;
		}
		const score = Number(match[1]) as 0 | 1;
		const id = match[2] as string;
		await feedback.record({ message: id }, { score, source: "telegram" });
		await this.call("answerCallbackQuery", { callback_query_id: query.id, text: "Thanks!" });
		const message = query.message;
		if (message !== undefined) {
			// Keep the answer; show the choice in place of the buttons, so it can be changed.
			await this.call("editMessageReplyMarkup", {
				chat_id: message.chat.id,
				message_id: message.message_id,
				reply_markup: {
					inline_keyboard: [
						[
							{ text: score === 1 ? "👍 ✓" : "👍", callback_data: feedbackData(id, 1) },
							{ text: score === 0 ? "👎 ✓" : "👎", callback_data: feedbackData(id, 0) },
						],
					],
				},
			}).catch(() => undefined);
		}
		return `${id}: ${score === 1 ? "thumbs up" : "thumbs down"}`;
	}

	/**
	 * Take an owner's answer to an approval request: a tap on its buttons, or a message such as `approve K7Q2`.
	 * Resolves with what happened, or `undefined` when the update is not an answer.
	 */
	async answer(update: TelegramUpdate): Promise<string | undefined> {
		const approvals = this.options.approvals;
		if (approvals === undefined) return undefined;
		const query = update.callback_query;
		if (query !== undefined) {
			const match = /^gbot:(approve|deny|task|always):([A-Z0-9]{4})$/.exec(query.data ?? "");
			if (match === null) return undefined;
			const code = match[2] as string;
			const decision = match[1] as "approve" | "deny" | "task" | "always";
			// This message shows its own outcome below; the others asking for the same request still need one.
			const message = query.message;
			const others = (this.asking.get(code) ?? []).filter(
				(sent) => sent.chat !== message?.chat.id || sent.message !== message?.message_id,
			);
			const scoped = decision === "always" || decision === "task";
			if (scoped ? !this.owners.has(query.from.id) : !(await this.mayDecide(query.from.id, code))) {
				await this.call("answerCallbackQuery", { callback_query_id: query.id, text: "Only the owner can answer." });
				return `user ${query.from.id} may not ${scoped ? `${decision}-allow` : "decide"} ${code}`;
			}
			if (others.length === 0) this.asking.delete(code);
			else this.asking.set(code, others);
			const result = await approvals.decide(code, decision, "telegram");
			const shown = result.ok
				? result.request.status === "approved"
					? result.request.always === true
						? "Approved; always allowed from now on"
						: result.request.task === true
							? "Approved for this task"
							: "Approved"
					: "Denied"
				: result.reason;
			await this.call("answerCallbackQuery", { callback_query_id: query.id, text: shown });
			if (message !== undefined) {
				// Replace the buttons with the outcome, so the request cannot be tapped again.
				const outcome =
					result.request === undefined
						? shown
						: result.ok && (result.request.always === true || result.request.task === true)
							? `Approved. ${result.request.tool} ` +
								(result.request.always === true
									? "is always allowed from now on"
									: "runs without asking until your next message") +
								((result.also?.length ?? 0) > 0
									? `; also approved ${result.also?.map((other) => other.code).join(", ")}`
									: "") +
								(result.request.always === true ? ". Revoke it on the dashboard's Approvals page." : ".")
							: `${capitalize(result.request.status)}.`;
				await this.call("editMessageText", {
					chat_id: message.chat.id,
					message_id: message.message_id,
					text: `${message.text ?? `Request ${code}`}\n\n${outcome}`,
				}).catch(() => undefined);
			}
			return `${code}: ${shown}`;
		}
		const message = update.message;
		const sender = message?.from?.id;
		if (message === undefined || sender === undefined || !this.knows(sender)) return undefined;
		const answer = approvalAnswer(message.text ?? "");
		if (answer === undefined || !(await this.mayDecide(sender, answer.code))) return undefined;
		if ((answer.decision === "always" || answer.decision === "task") && !this.owners.has(sender)) return undefined;
		const result = await approvals.decide(answer.code, answer.decision, "telegram");
		// A word that only looks like an answer, such as "no idea", is an ordinary message.
		if (!result.ok && result.request === undefined) return undefined;
		const shown = result.ok
			? `${capitalize(result.request.status)} ${answer.code}.`
			: `${capitalize(result.reason)}.`;
		await this.send(message.chat.id, shown, message.message_id);
		return `${answer.code}: ${shown}`;
	}

	/**
	 * Resolves once the message `receive()` took is stored, and with a delivery, once its answer is stored as one too;
	 * or with why it could not be. The webhook answers Telegram only then.
	 */
	async stored(id: string): Promise<MessageStatus | undefined> {
		const status = await this.options.router.stored(id);
		const delivery = this.options.delivery;
		const chat = this.chats.get(id);
		const submissionId = this.options.router.submission(id);
		if (
			delivery === undefined ||
			status?.status === "unanswered" ||
			chat === undefined ||
			submissionId === undefined
		) {
			return status;
		}
		this.durable.add(id);
		try {
			await delivery.deliver({
				channel: "telegram",
				target: {
					chatId: chat.chatId,
					replyTo: chat.messageId,
					...(this.options.feedback?.buttons === true ? { feedback: id } : {}),
				},
				key: `chat:${chat.chatId}`,
				submissionId,
			});
		} catch (error) {
			this.durable.delete(id);
			return { id, status: "unanswered", reason: `could not store the answer: ${(error as Error).message}` };
		}
		return status;
	}

	/** Stop polling, wait for the messages being sent, and stop listening. */
	async close(): Promise<void> {
		this.stopPolling.abort();
		await this.polling;
		for (const stop of this.unsubscribe) stop();
		await Promise.allSettled([...this.sends]);
	}

	/**
	 * The polling loop: ask Telegram for the updates after the last one taken, handle each in order, and confirm it by
	 * asking from the next. An update that could not be stored stops the batch, so Telegram gives it again; one taken
	 * twice is dropped as a repeat, as with the webhook.
	 */
	private async poll(): Promise<void> {
		const signal = this.stopPolling.signal;
		const retry = this.options.pollRetryMs ?? POLL_RETRY_MS;
		const wait = (ms: number) =>
			new Promise<void>((done) => {
				const timer = setTimeout(done, ms);
				signal.addEventListener(
					"abort",
					() => {
						clearTimeout(timer);
						done();
					},
					{ once: true },
				);
			});
		let failures = 0;
		let offset: number | undefined;
		try {
			// A bot with a webhook cannot be polled; updates it holds stay and come with the first poll.
			await this.call("deleteWebhook", { drop_pending_updates: false }, signal);
		} catch (error) {
			if (!signal.aborted) this.options.onLog?.(`telegram: deleteWebhook failed: ${(error as Error).message}`);
		}
		this.options.onLog?.("telegram: polling for updates");
		while (!signal.aborted) {
			let updates: TelegramUpdate[];
			try {
				const result = await this.call(
					"getUpdates",
					{
						...(offset === undefined ? {} : { offset }),
						timeout: this.options.pollSeconds ?? 30,
						allowed_updates: ["message", "callback_query"],
					},
					signal,
				);
				updates = Array.isArray(result) ? (result as TelegramUpdate[]) : [];
				failures = 0;
			} catch (error) {
				if (signal.aborted) break;
				const delay = retry[Math.min(failures, retry.length - 1)] ?? 60_000;
				failures++;
				this.options.onLog?.(
					`telegram: getUpdates failed, trying again in ${delay / 1000} s: ${(error as Error).message}`,
				);
				await wait(delay);
				continue;
			}
			for (const update of updates) {
				if (signal.aborted || typeof update?.update_id !== "number") break;
				const handled = await this.handle(update);
				if (handled.status === 503) {
					this.options.onLog?.(`telegram: update ${update.update_id} not taken, trying again: ${handled.text}`);
					await wait(retry[0] ?? 1_000);
					break;
				}
				offset = update.update_id + 1;
			}
		}
	}

	private async call(method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
		// The token is in the URL: never put the URL in an error.
		const response = await (this.options.fetch ?? fetch)(
			`${this.options.apiBase ?? (process.env.TELEGRAM_API_BASE || "https://api.telegram.org")}/bot${this.token}/${method}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
				...(signal === undefined ? {} : { signal }),
			},
		);
		if (!response.ok) {
			const answer = (await response.text()).slice(0, 500).replaceAll(this.token, "<token>");
			throw new Error(`Telegram ${method} answered ${response.status}: ${answer}`);
		}
		const answer = (await response.json().catch(() => undefined)) as { result?: unknown } | undefined;
		return answer?.result;
	}

	private onEvent(event: RouterEvent): void {
		if (event.type !== "answer") return;
		for (const id of event.ids) {
			const chat = this.chats.get(id);
			if (chat === undefined || this.durable.has(id)) continue;
			// A steer shares its answer with the input it joined; send it to each chat once.
			const key = `${event.answerId ?? id}:${chat.chatId}`;
			if (this.replied.has(key)) continue;
			this.replied.add(key);
			if (this.replied.size > CHATS_KEPT) this.replied.delete(this.replied.values().next().value as string);
			const text = event.status === "done" ? event.text : `I could not answer this: ${event.text}`;
			const rated = event.status === "done" && this.options.feedback?.buttons === true ? id : undefined;
			this.track(this.send(chat.chatId, text, chat.messageId, undefined, rated));
		}
	}

	private track(send: Promise<unknown>): void {
		const tracked = send.catch((error: unknown) =>
			this.options.onLog?.(`telegram: sending failed: ${error instanceof Error ? error.message : String(error)}`),
		);
		this.sends.add(tracked);
		void tracked.finally(() => this.sends.delete(tracked));
	}

	private async inbound(request: IncomingMessage, response: ServerResponse): Promise<void> {
		if (request.method !== "POST") return reply(response, 405, "POST only");
		let update: TelegramUpdate;
		try {
			update = JSON.parse((await readBytes(request, MAX_UPDATE)).toString("utf8")) as TelegramUpdate;
			if (typeof update?.update_id !== "number") throw new Error("no update_id");
		} catch (error) {
			return reply(response, 400, `not a Telegram update: ${(error as Error).message}`);
		}
		const handled = await this.handle(update);
		reply(response, handled.status, handled.text);
	}

	/** Take one update, from the webhook or a poll: a rating, an approval answer, or a message. */
	private async handle(update: TelegramUpdate): Promise<Handled> {
		let rated: string | undefined;
		try {
			rated = await this.rate(update);
		} catch (error) {
			return { status: 503, text: `could not take the rating: ${(error as Error).message}` };
		}
		if (rated !== undefined) {
			this.options.onLog?.(`telegram: feedback ${rated}`);
			return { status: 200, text: "ok" };
		}
		let answered: string | undefined;
		try {
			answered = await this.answer(update);
		} catch (error) {
			return { status: 503, text: `could not take the answer: ${(error as Error).message}` };
		}
		if (answered !== undefined) {
			this.options.onLog?.(`telegram: approval ${answered}`);
			return { status: 200, text: "ok" };
		}
		let result: { id: string } | { dropped: string };
		try {
			result = this.receive(update);
		} catch (error) {
			return { status: 503, text: `could not take the message: ${(error as Error).message}` };
		}
		if ("dropped" in result) {
			this.options.onLog?.(`telegram: dropped: ${result.dropped}`);
			// 200, or Telegram would deliver it again.
			return { status: 200, text: "dropped" };
		}
		// Answer only once the message is stored: until then a failure gets Telegram to deliver the update again, and
		// a delivery of a stored update is dropped as a repeat.
		const stored = await this.stored(result.id);
		if (stored?.status === "unanswered") return { status: 503, text: stored.reason };
		return { status: 200, text: "ok" };
	}
}

/** A thumbs button's data, or `undefined` when the message ID makes it longer than Telegram's 64 bytes. */
function feedbackData(id: string, score: 0 | 1): string | undefined {
	const data = `gbot:fb:${score}:${id}`;
	return Buffer.byteLength(data) <= 64 ? data : undefined;
}

function capitalize(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Split a text into parts of at most `max` characters, at a paragraph, line or space when there is one. */
export function splitText(text: string, max = TELEGRAM_MAX_TEXT): string[] {
	const parts: string[] = [];
	let rest = text;
	while (rest.length > max) {
		const window = rest.slice(0, max);
		let cut = window.lastIndexOf("\n\n");
		if (cut < max / 2) cut = window.lastIndexOf("\n");
		if (cut < max / 2) cut = window.lastIndexOf(" ");
		if (cut < max / 2) cut = max;
		parts.push(rest.slice(0, cut).trimEnd());
		rest = rest.slice(cut).trimStart();
	}
	if (rest !== "" || parts.length === 0) parts.push(rest);
	return parts;
}

async function readBytes(request: IncomingMessage, limit: number): Promise<Buffer> {
	let size = 0;
	const chunks: Buffer[] = [];
	for await (const chunk of request as AsyncIterable<Buffer>) {
		size += chunk.length;
		if (size > limit) throw new Error(`the body is larger than ${limit} bytes`);
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

function reply(response: ServerResponse, status: number, text: string): void {
	response.writeHead(status, { "content-type": "text/plain" });
	response.end(text);
}
