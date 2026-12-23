// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Helpers: sub-agents the agent starts with its `helper` tool. Each is its own conversation, owned by the agent's main
// conversation, with a profile from the config (or the built-in `general` on Claude Haiku 5.5). A helper works in the
// background, and its answer comes back to the agent as a message once it arrives; `wait: true` gets it at once. Helpers
// share the agent's computer (each in its own working directory), its approval gates, reviewer and secrets, but not
// `send_to_user`: only the agent talks to its owner. See "Helpers" in docs/PROGRAMMERS_MANUAL.md.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	type ConversationId,
	configure,
	defineDoc,
	defineExtension,
	defineTask,
	defineTool,
	type EntryId,
	type Extension,
	GenerationTask,
	hook,
	LiveDoc,
	type ModelRef,
	type TaskId,
	type ToolRegistration,
	UsageDoc,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import type { AgentHost } from "./agent-host.ts";

/** A kind of helper the agent can start, from the config's `helpers`. */
export interface HelperProfile {
	/** What the agent reads to choose it. */
	readonly description?: string;
	/** Default: the agent's own model, except for `general`, which runs on Claude Haiku 5.5. */
	readonly model?: ModelRef;
	/** The helper's instructions, in place of the agent's. */
	readonly instructions?: string;
	/** The tools it gets, by name. Default: the agent's, without `helper` and `send_to_user`. */
	readonly tools?: readonly string[];
}

export interface HelperSettings {
	/** Profiles by name; `general` is built in unless the config replaces it. */
	readonly profiles?: Readonly<Record<string, HelperProfile>>;
	/** Helpers working at once. Default 3. */
	readonly maxRunning?: number;
	/** Tokens one message to a helper may use before the helper is stopped. Default 200,000. */
	readonly tokenBudget?: number;
}

export interface HelpersOptions extends HelperSettings {
	readonly routed?: boolean;
	/** The agent's name, which helpers are told. */
	readonly agent: string;
	/** The built-in `general` helper's model. Default Claude Haiku 5.5. */
	readonly generalModel?: ModelRef;
	/** Extensions helpers do not get, such as the outbox (`send_to_user`) and routines (`schedule`). */
	readonly exclude?: readonly Extension[];
	readonly onLog?: (line: string) => void;
}

/** One helper, as `list()` and the API show it. */
export interface HelperInfo {
	readonly name: string;
	readonly profile: string;
	readonly model: string;
	readonly status: "working" | "idle";
	readonly conversationId: string;
	readonly createdAt: string;
	/** Messages the agent sent it, the first being its task. */
	readonly messages: number;
	/** Tokens it has used, all messages together. */
	readonly tokens: number;
}

/** What `subscribe()` hears: a helper started, or a helper's report reached the agent. */
export type HelperEvent =
	| { readonly type: "started"; readonly name: string; readonly profile: string }
	| { readonly type: "report"; readonly name: string; readonly text: string; readonly submissionId?: string };

export const DEFAULT_HELPER_MODEL: ModelRef = { provider: "anthropic", modelId: "claude-haiku-5-5" };
export const DEFAULT_MAX_HELPERS = 3;
export const DEFAULT_HELPER_TOKEN_BUDGET = 200_000;
const GENERAL: HelperProfile = {
	description: "A general helper for self-contained tasks: research, reading, summarizing, small changes.",
	model: DEFAULT_HELPER_MODEL,
};
const NAME = /^[a-z][a-z0-9-]{0,30}$/;

type HelperRecord = {
	conversationId: ConversationId;
	profile: string;
	model: string;
	createdAt: string;
	/** When each message was sent, for linking the helper's turns to the agent's. */
	sent: string[];
	/** Answers already reported to the agent, so one is never reported twice. */
	reported: EntryId[];
	/** Tokens it had used when its latest message was sent: the budget counts from there. */
	tokensAtSend: number;
};

type HelpersState = { helpers: Record<string, HelperRecord>; reporters: Record<string, TaskId> };

export const HelpersDoc = defineDoc<HelpersState>({
	kind: "gbot.helpers",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ helpers: {}, reporters: {} }),
	checkpointWhen: () => false,
});

// A helper outlives the agent's turns, so its conversation is owned by an anchor: a background task that ends at once.
const Anchor = defineTask<null, { phase: "done" }, null>({
	name: "gbot.helper-anchor",
	version: 1,
	initial: () => ({ phase: "done" }),
	phases: {
		done: (_anchor, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context),
	},
	abort: (_anchor, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

type ReporterInput = { name: string; conversationId: ConversationId; message: string; followUp: boolean };
type ReporterState = { phase: "deliver" } | { phase: "report"; report?: string };

function totalTokens(usage: { models: Record<string, { totalTokens?: number }> } | undefined): number {
	return Object.values(usage?.models ?? {}).reduce((sum, model) => sum + (model.totalTokens ?? 0), 0);
}

function textOf(message: AssistantMessage | undefined): string {
	return (message?.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

/**
 * The helpers of one agent. Pass `helpers.extensions` to the agent and `attach()` the open host. `gbot serve` makes one
 * unless the config says `helpers: false`.
 */
export class Helpers {
	/** The `helper` tool and its tasks; helpers do not get it. */
	readonly extension: Extension;
	/** The token budget, which helpers keep. Install both: `extensions`. */
	readonly budget: Extension;
	private readonly options: HelpersOptions;
	private readonly reporter: ReturnType<Helpers["reporterTask"]>;
	private readonly profiles: Readonly<Record<string, HelperProfile>>;
	private readonly listeners = new Set<(event: HelperEvent) => void>();
	/** Helpers stopped for their token budget in this process, so the report can say why. */
	private readonly overBudget = new Set<string>();
	private host?: AgentHost;

	constructor(options: HelpersOptions) {
		this.options = options;
		this.profiles = {
			general: options.generalModel === undefined ? GENERAL : { ...GENERAL, model: options.generalModel },
			...options.profiles,
		};
		for (const name of Object.keys(this.profiles)) {
			if (!NAME.test(name))
				throw new TypeError(`helpers.profiles.${name}: use lowercase letters, digits and dashes`);
		}
		for (const [key, value] of [
			["maxRunning", options.maxRunning],
			["tokenBudget", options.tokenBudget],
		] as const) {
			if (value !== undefined && !(Number.isInteger(value) && value > 0)) {
				throw new TypeError(`helpers.${key} must be a whole number above 0`);
			}
		}
		this.reporter = this.reporterTask();
		const reporter = this.reporter;
		const tool = this.tool();
		this.extension = defineExtension({ name: "gbot.helpers", tasks: [Anchor, reporter], tools: [tool] });
		this.budget = defineExtension({
			name: "gbot.helpers.budget",
			hooks: [
				hook(GenerationTask, {
					// After each response of a helper, stop it if this message has used up its token budget.
					afterResponse: async (_message, api) => {
						const host = this.host;
						if (host === undefined || host.isMain(api.conversationId)) return;
						let entry: [string, HelperRecord] | undefined;
						for (const main of host.mainConversations) {
							const state = await api.snapshot(HelpersDoc, main.id, BACKGROUND_CONTEXT);
							entry = Object.entries(state?.helpers ?? {}).find(
								([, helper]) => helper.conversationId === api.conversationId,
							);
							if (entry !== undefined) break;
						}
						if (entry === undefined) return;
						const [name, helper] = entry;
						const used =
							totalTokens(await api.snapshot(UsageDoc, api.conversationId, BACKGROUND_CONTEXT)) -
							helper.tokensAtSend;
						const budget = this.options.tokenBudget ?? DEFAULT_HELPER_TOKEN_BUDGET;
						if (used < budget) return;
						this.overBudget.add(name);
						this.options.onLog?.(
							`helpers: ${name} used ${used} tokens, over its budget of ${budget}; stopping it`,
						);
						// Not awaited: the abort waits for this very generation to end.
						void host.harness
							.conversation(api.conversationId, BACKGROUND_CONTEXT)
							.then((conversation) => conversation?.abort(BACKGROUND_CONTEXT))
							.catch(() => undefined);
					},
				}),
			],
		});
	}

	/** Both extensions, for `AgentHost.open({ extensions })`. */
	get extensions(): readonly Extension[] {
		return [this.extension, this.budget];
	}

	/** Bind to the open host. */
	attach(host: AgentHost): void {
		this.host = host;
	}

	/** Hear helpers start and report. Returns a function that stops listening. */
	subscribe(listener: (event: HelperEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** The agent's helpers, oldest first. */
	async list(context: Context = BACKGROUND_CONTEXT): Promise<HelperInfo[]> {
		const host = this.requireHost();
		const result: HelperInfo[] = [];
		for (const [name, helper] of await this.records(host, context)) {
			const live = await host.harness.snapshot(LiveDoc, helper.conversationId, context);
			const usage = await host.harness.snapshot(UsageDoc, helper.conversationId, context);
			result.push({
				name,
				profile: helper.profile,
				model: helper.model,
				status: live?.run === undefined ? "idle" : "working",
				conversationId: String(helper.conversationId),
				createdAt: helper.createdAt,
				messages: helper.sent.length,
				tokens: totalTokens(usage),
			});
		}
		return result.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	}

	/** One helper's conversation, to read its transcript, or `undefined`. */
	async conversation(name: string, context: Context = BACKGROUND_CONTEXT) {
		const host = this.requireHost();
		const helper = (await this.records(host, context)).find(([other]) => other === name)?.[1];
		return helper === undefined ? undefined : await host.harness.conversation(helper.conversationId, context);
	}

	/** When each message to helper `name` was sent, for linking its turns to the agent's. */
	async sent(name: string, context: Context = BACKGROUND_CONTEXT): Promise<readonly string[]> {
		const host = this.requireHost();
		return (await this.records(host, context)).find(([other]) => other === name)?.[1].sent ?? [];
	}

	/** The helpers of every conversation people talk in: the root's first, then each user's. */
	private async records(host: AgentHost, context: Context): Promise<[string, HelperRecord][]> {
		const result: [string, HelperRecord][] = [];
		for (const main of host.mainConversations) {
			const state = await host.harness.snapshot(HelpersDoc, main.id, context);
			result.push(...Object.entries(state?.helpers ?? {}));
		}
		return result;
	}

	private requireHost(): AgentHost {
		if (this.host === undefined) throw new Error("helpers: attach() the host first");
		return this.host;
	}

	private emit(event: HelperEvent): void {
		for (const listener of this.listeners) listener(event);
	}

	/** Delivers one message to a helper and reports the answer to the agent as a new input. */
	private reporterTask() {
		return defineTask<ReporterInput, ReporterState, null>({
			name: "gbot.helper-reporter",
			version: 1,
			initial: () => ({ phase: "deliver" }),
			phases: {
				deliver: async (reporter, runtime, context) => {
					const { name, conversationId, message, followUp } = reporter.input;
					const helper = await runtime.conversation(conversationId, context);
					if (helper === undefined) throw new Error(`helper ${name} has no conversation`);
					const submission = await helper.submit(
						{
							type: "input",
							content: message,
							whenBusy: followUp ? "followUp" : "steer",
							requestId: `helper:${reporter.id}`,
							entry: this.options.routed ? { kind: "gbot.helper-input" } : undefined,
						},
						context,
					);
					const settled = await submission.wait(context);
					await runtime.commit(async (tx) => {
						const next = (report?: string) =>
							({ status: "running", checkpoint: { phase: "report", report } }) as const;
						if (settled.status === "unanswered") {
							if (settled.reason !== "aborted") return next(`[helper ${name} failed: ${settled.reason}]`);
							const why = this.overBudget.delete(name) ? "it used up its token budget" : "it was stopped";
							return next(`[helper ${name} stopped: ${why}]`);
						}
						if (settled.type !== "input") return next();
						const state = await tx.doc(HelpersDoc, runtime.conversationId);
						const record = state.helpers[name];
						if (record === undefined || record.reported.includes(settled.answer)) return next();
						record.reported = [...record.reported, settled.answer];
						const answer = (await tx.entry(AssistantEntry, settled.answer))?.model?.[0] as AssistantMessage;
						return next(`[helper ${name} finished] ${textOf(answer)}`);
					}, context);
				},
				report: async (reporter, runtime, context) => {
					const report = reporter.state.checkpoint.report;
					if (report !== undefined) {
						const main = await runtime.conversation(runtime.conversationId, context);
						const submission = await main?.submit(
							{
								type: "input",
								content: report,
								whenBusy: "followUp",
								requestId: `helper-report:${reporter.id}`,
							},
							context,
						);
						this.options.onLog?.(`helpers: ${report.slice(0, 120)}`);
						this.emit({
							type: "report",
							name: reporter.input.name,
							text: report,
							submissionId: submission === undefined ? undefined : String(submission.id),
						});
					}
					await runtime.commit(
						() => ({ status: "terminal", outcome: { status: "completed", result: null } }),
						context,
					);
				},
			},
			abort: (_reporter, runtime, context) =>
				runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
		});
	}

	private tool(): ToolRegistration {
		const profiles = Object.entries(this.profiles)
			.map(([name, profile]) => `${name}${profile.description ? ` (${profile.description})` : ""}`)
			.join("; ");
		const maxRunning = this.options.maxRunning ?? DEFAULT_MAX_HELPERS;
		return defineTool({
			name: "helper",
			description:
				"Delegate self-contained work to helpers, sub-agents that work in the background while you go on. " +
				`Profiles: ${profiles}. Actions: start (name, task, profile?), send (name, message: a follow-up or a ` +
				"correction), wait (name: wait for its current answer), stop (name), list. A helper's answer arrives as a " +
				'message starting with "[helper <name> finished]"; it does not reach the owner unless you tell them with ' +
				`send_to_user. start and send take wait: true to get the answer now instead. At most ${maxRunning} ` +
				"helpers work at once. Helpers cannot start helpers or message the owner.",
			parameters: Type.Object({
				action: Type.Union([
					Type.Literal("start"),
					Type.Literal("send"),
					Type.Literal("wait"),
					Type.Literal("stop"),
					Type.Literal("list"),
				]),
				name: Type.Optional(Type.String({ description: "A short name: lowercase letters, digits and dashes." })),
				profile: Type.Optional(Type.String()),
				task: Type.Optional(Type.String({ description: "start: what the helper should do, self-contained." })),
				message: Type.Optional(Type.String()),
				wait: Type.Optional(Type.Boolean()),
			}),
			// A rerun after a restart finds what the first run committed and does not start or send twice.
			replay: "safe",
			execute: async (args, api, context) => {
				const reply = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], isError });
				const host = this.requireHost();
				if (!host.isMain(api.conversationId)) return reply("Helpers cannot start or message helpers.", true);
				const done = await api.memo<string>("gbot.helper.done", context);
				if (done !== undefined) return reply(done);
				const finish = async (text: string, isError = false) => {
					await api.memo("gbot.helper.done", text, context);
					return reply(text, isError);
				};
				const state = (await api.snapshot(HelpersDoc, api.conversationId, context)) ?? {
					helpers: {},
					reporters: {},
				};

				if (args.action === "list") {
					const list = await this.list(context);
					return reply(
						list.length === 0
							? "No helpers."
							: list.map((h) => `${h.name} (${h.profile}): ${h.status}, ${h.tokens} tokens`).join("\n"),
					);
				}
				const name = args.name;
				if (name === undefined || !NAME.test(name)) {
					return reply(`${args.action} needs a name: lowercase letters, digits and dashes.`, true);
				}
				const existing = state.helpers[name];
				if (args.action !== "start" && existing === undefined) return reply(`No helper named ${name}.`, true);

				if (args.action === "stop") {
					const conversation = await host.harness.conversation(existing!.conversationId, context);
					await conversation?.abort(context);
					return await finish(`Stopped ${name}.`);
				}
				if (args.action === "wait") {
					const conversation = await host.harness.conversation(existing!.conversationId, context);
					await conversation?.waitForIdle(context);
					return reply(await this.lastAnswer(name, context));
				}

				const text = args.action === "start" ? args.task : args.message;
				if (text === undefined || text.trim() === "") {
					return reply(args.action === "start" ? "start needs a task." : "send needs a message.", true);
				}
				const profileName = args.profile ?? "general";
				const profile = this.profiles[profileName];
				if (args.action === "start" && profile === undefined) {
					return reply(`No profile ${profileName}. Profiles: ${Object.keys(this.profiles).join(", ")}.`, true);
				}
				// The limit counts helpers that are working, other than this one.
				let working = 0;
				for (const [other, helper] of Object.entries(state.helpers)) {
					if (other === name) continue;
					if ((await api.snapshot(LiveDoc, helper.conversationId, context))?.run !== undefined) working++;
				}
				if (working >= maxRunning) {
					return reply(`${working} helpers are working, the most at once; wait for one or stop one first.`, true);
				}

				const foreground = args.wait === true;
				const outcome = await api.commit(async (tx) => {
					const doc = await tx.doc(HelpersDoc, api.conversationId);
					const background = { ownership: { kind: "conversation" }, background: true } as const;
					if (args.action === "start") {
						if (doc.helpers[name] !== undefined) return { error: `${name} already exists; use send.` };
						const anchor = await tx.createTask(Anchor, null, background);
						const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
						const model = profile?.model ?? (await this.agentModel(api, context));
						await configure(tx, child.id, {
							model,
							extensions: { remove: [this.extension, ...(this.options.exclude ?? [])] },
							...(profile?.tools === undefined
								? {}
								: { tools: profile.tools.map((tool) => ({ name: tool }) as ToolRegistration) }),
							instructions: [
								profile?.instructions,
								`You are "${name}", a helper of the agent ${this.options.agent}. Your answers go to that ` +
									"agent, not to its owner: do the task, then answer with what you found or did, briefly and " +
									"completely.",
							]
								.filter(Boolean)
								.join("\n\n"),
						});
						doc.helpers[name] = {
							conversationId: child.id,
							profile: profileName,
							model: `${model.provider}/${model.modelId}`,
							createdAt: new Date(api.now()).toISOString(),
							sent: [],
							reported: [],
							tokensAtSend: 0,
						};
					}
					const record = doc.helpers[name]!;
					const usage = await tx.doc(UsageDoc, record.conversationId);
					doc.helpers[name] = {
						...record,
						sent: [...record.sent, new Date(api.now()).toISOString()],
						tokensAtSend: totalTokens(usage),
					};
					if (!foreground) {
						const input = { name, conversationId: record.conversationId, message: text, followUp: false };
						doc.reporters[String(api.taskId)] = await tx.createTask(this.reporter, input, background);
					}
					return { conversationId: record.conversationId };
				}, context);
				if ("error" in outcome) return await finish(outcome.error ?? "", true);
				if (args.action === "start") {
					this.options.onLog?.(`helpers: started ${name} (${profileName})`);
					this.emit({ type: "started", name, profile: profileName });
				}
				if (!foreground) {
					return await finish(
						args.action === "start"
							? `Started ${name}. Its answer will arrive as a message.`
							: `Sent to ${name}. Its answer will arrive as a message.`,
					);
				}
				// Foreground: deliver here and return the answer, marked as reported so no message repeats it.
				const conversation = await host.harness.conversation(outcome.conversationId, context);
				const submission = await conversation!.submit(
					{
						type: "input",
						content: text,
						whenBusy: "steer",
						requestId: `helper:${api.taskId}`,
						entry: this.options.routed ? { kind: "gbot.helper-input" } : undefined,
					},
					context,
				);
				const settled = await submission.wait(context);
				if (settled.status === "unanswered") {
					const why = this.overBudget.delete(name) ? "used up its token budget" : settled.reason;
					return await finish(`${name} did not answer: ${why}.`, true);
				}
				if (settled.type !== "input") return await finish(`${name} did not answer.`, true);
				await api.commit(async (tx) => {
					const doc = await tx.doc(HelpersDoc, api.conversationId);
					const record = doc.helpers[name];
					if (record !== undefined && !record.reported.includes(settled.answer)) {
						doc.helpers[name] = { ...record, reported: [...record.reported, settled.answer] };
					}
				}, context);
				return await finish(await this.lastAnswer(name, context));
			},
		}) as ToolRegistration;
	}

	/** The model the agent itself uses, for profiles without one. */
	private async agentModel(api: { agent(context: Context): Promise<{ model?: ModelRef }> }, context: Context) {
		return (await api.agent(context)).model ?? DEFAULT_HELPER_MODEL;
	}

	/** The helper's latest answer, as text. */
	private async lastAnswer(name: string, context: Context): Promise<string> {
		const conversation = await this.conversation(name, context);
		if (conversation === undefined) return `No helper named ${name}.`;
		const view = await conversation.context(context);
		for (const entry of [...view.entries].reverse()) {
			for (const message of entry.model ?? []) {
				if ((message as { role?: string }).role === "assistant") {
					const text = textOf(message as AssistantMessage);
					if (text !== "") return `[helper ${name} answered] ${text}`;
				}
			}
		}
		return `${name} has not answered yet.`;
	}
}
