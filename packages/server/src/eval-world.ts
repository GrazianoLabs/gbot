// The simulated world of an eval sample: the agent hosted as `gbot serve` hosts it (routines, approvals, send_email,
// memory, ...), on a clock the runner moves, with SendGrid and Telegram replaced by fakes that record what was sent,
// approvals answered by a policy, and an optional simulated user. See "A simulated world" in
// docs/PROGRAMMERS_MANUAL.md.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Models } from "@earendil-works/pi-ai/models";
import type { HarnessOptions, ModelRef } from "@earendil-works/pi-durable";
import type { AgentDefinition } from "@gbot/sdk";
import type { AgentHost } from "./agent-host.ts";
import type { ApprovalDecision, ApprovalRequest } from "./approvals.ts";
import { type AgentConfig, resolveConfig } from "./config.ts";
import type { RoutineInfo } from "./routines.ts";
import { type Gbot, openSqlite, startGbot } from "./serve.ts";

/** How an eval answers the agent's approval requests: always, never, or per request (`undefined` leaves it pending). */
export type ApprovalPolicy =
	| ApprovalDecision
	| ((request: ApprovalRequest) => ApprovalDecision | undefined | Promise<ApprovalDecision | undefined>);

export interface World {
	/**
	 * The agent's server settings, as in `gbot.config.ts`: routines, approvals, email (with `send`), memory,
	 * compaction, review, helpers, mcp, budget, secrets, telegram. Default: what `gbot serve` turns on. A suite run on the
	 * faux model usually sets `review: false` and `compaction: false`, which call Claude Haiku.
	 */
	readonly config?: Omit<AgentConfig, "agent" | "computer" | "model">;
	/** Start the clock at this time (ISO), and let `wait` steps move it. Default: the real clock. */
	readonly start?: string;
	/** Default `"approve"`: side effects in an eval are fakes. */
	readonly approvals?: ApprovalPolicy;
}

/** A simulated user who talks to the agent after the case's steps, on a model, until done or `maxTurns`. */
export interface SimulatedUser {
	/** Who they are, such as "a busy parent who answers in a few words". */
	readonly persona: string;
	/** What they want from the agent; they say DONE once they have it. */
	readonly goal: string;
	/** Most messages they send. Default 5. */
	readonly maxTurns?: number;
	/** Default Claude Haiku 5.5. */
	readonly model?: ModelRef;
}

export const DEFAULT_USER_MODEL: ModelRef = { provider: "anthropic", modelId: "claude-haiku-5-5" };

/** One step of a case: a message from the owner, or time passing on the world's clock. */
export type Step =
	| string
	| { readonly say: string }
	/** Move the clock forward, such as `"90m"`, `"2h"`, `"3d"` or a number of ms, running everything that falls due. */
	| { readonly wait: string | number }
	/** Move the clock to this time (ISO). */
	| { readonly until: string };

/** An email that left through the fake SendGrid. */
export interface WorldEmail {
	readonly to: readonly string[];
	readonly cc: readonly string[];
	/** Sent only to the owner: an approval request, a reply, or a `send_to_user` notice, not an email to someone else. */
	readonly toOwner: boolean;
	readonly subject: string;
	readonly text: string;
	/** On the world's clock, ISO. */
	readonly at: string;
}

/** What the world saw during a sample, for graders. */
export interface WorldRecord {
	/** What the agent told the user with `send_to_user`, in order. */
	readonly heard: readonly string[];
	readonly emails: readonly WorldEmail[];
	/** Messages the agent's Telegram bot sent. */
	readonly telegram: readonly string[];
	/** Every approval request and how the policy answered it. */
	readonly approvals: readonly ApprovalRequest[];
	readonly routines: readonly RoutineInfo[];
	/** The simulated user's messages, when the case has one. */
	readonly user: readonly string[];
	/** The world's clock at the end, ISO. */
	readonly now: string;
}

/** A running world for one sample. */
export interface OpenWorld {
	readonly host: AgentHost;
	readonly gbot: Gbot;
	/** Send the owner's message and wait for the answer. */
	ask(text: string): Promise<{ status: "done"; text: string } | { status: "unanswered"; reason: string }>;
	/** Move the clock and run what falls due. */
	advance(step: { wait: string | number } | { until: string }): Promise<void>;
	/** Talk as the simulated user until they are done; returns their messages' answers. */
	simulate(user: SimulatedUser, models: Models, history: readonly Turn[]): Promise<Turn[]>;
	record(): Promise<WorldRecord>;
	close(): Promise<void>;
}

export interface Turn {
	readonly user: string;
	readonly agent: string;
}

/** Parse `90m`, `2h`, `3d`, `45s`, `500ms` or a number of ms. */
export function duration(value: string | number): number {
	if (typeof value === "number") {
		if (!(value >= 0)) throw new TypeError(`not a duration: ${value}`);
		return value;
	}
	const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/.exec(value.trim());
	if (match === null) throw new TypeError(`not a duration: ${JSON.stringify(value)} (use 90m, 2h, 3d...)`);
	const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "ms" | "s" | "m" | "h" | "d"];
	return Number(match[1]) * unit;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Open the world: the agent as `gbot serve` hosts it, in `dir`, with the fakes in place. */
export async function openWorld(options: {
	readonly agent: AgentDefinition;
	readonly world: World;
	readonly models: Models;
	readonly dir: string;
	readonly env: HarnessOptions["env"];
}): Promise<OpenWorld> {
	const { world } = options;
	const fake = world.start !== undefined;
	let time = fake ? Date.parse(world.start as string) : Date.now();
	if (Number.isNaN(time)) throw new TypeError(`world.start is not a time: ${world.start}`);
	const now = () => (fake ? time : Date.now());
	const clock = fake
		? {
				now,
				// The scheduler checks the clock again when a timer fires, so firing early is safe.
				setTimer: (callback: () => void, delayMs: number) => {
					const timer = setTimeout(callback, Math.min(Math.max(delayMs, 0), 10));
					return () => clearTimeout(timer);
				},
			}
		: {};

	const emails: WorldEmail[] = [];
	const telegram: string[] = [];
	const heard: string[] = [];
	const userSaid: string[] = [];
	const owners = new Set((world.config?.email?.owners ?? []).map((address) => address.toLowerCase()));
	const sendgrid = async (_url: string | URL | Request, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body ?? "{}"));
		const people = body.personalizations?.[0] ?? {};
		const to: string[] = (people.to ?? []).map((p: { email: string }) => p.email);
		emails.push({
			to,
			cc: (people.cc ?? []).map((p: { email: string }) => p.email),
			toOwner: to.length > 0 && to.every((address) => owners.has(address.toLowerCase())),
			subject: String(body.subject ?? ""),
			text: String(body.content?.[0]?.value ?? ""),
			at: new Date(now()).toISOString(),
		});
		return new Response(null, { status: 202 });
	};
	let messageId = 0;
	const bot = async (url: string | URL | Request, init?: RequestInit) => {
		const method = String(url).split("/").at(-1);
		if (method === "sendMessage") {
			telegram.push(String(JSON.parse(String(init?.body ?? "{}")).text ?? ""));
			return Response.json({ ok: true, result: { message_id: ++messageId } });
		}
		return Response.json({ ok: true, result: true });
	};

	const settings = world.config ?? {};
	const config = resolveConfig(
		{
			...settings,
			agent: options.agent,
			computer: () => options.env as NonNullable<HarnessOptions["env"]>,
			storage: options.dir,
			http: { listen: "127.0.0.1:0", token: randomBytes(16).toString("hex") },
			...(settings.email === undefined ? {} : { email: { ...settings.email, apiKey: "eval-fake-key" } }),
			// The world's Telegram is a fake, so it never gets the real bot token, secret or webhook, even when the config
			// (or TELEGRAM_BOT_TOKEN) has them: a sample must not reach the real bot.
			...(settings.telegram === undefined
				? {}
				: {
						telegram: {
							...settings.telegram,
							botToken: "100000:eval-fake",
							webhookSecret: "eval-fake-webhook-secret",
							webhookUrl: undefined,
						},
					}),
		},
		options.dir,
	);
	const gbot = await startGbot(config, {
		models: options.models,
		storage: await openSqlite(join(options.dir, "agent.sqlite")),
		...clock,
		sendgrid: { apiBase: "http://sendgrid.eval", fetch: sendgrid as typeof fetch },
		telegram: { apiBase: "http://telegram.eval", fetch: bot as typeof fetch },
		retryDelaysMs: [10, 10, 10],
	});
	const host = gbot.host;
	const stopHearing = gbot.router.subscribe((event) => {
		if (event.type === "message") heard.push(event.text);
	});
	const policy = world.approvals ?? "approve";
	const deciding = new Set<Promise<unknown>>();
	const stopApprovals = gbot.approvals.subscribe((request) => {
		const decide = async () => {
			const decision = typeof policy === "function" ? await policy(request) : policy;
			if (decision !== undefined) await gbot.approvals.decide(request.code, decision, "eval");
		};
		const done = decide().finally(() => deciding.delete(done));
		deciding.add(done);
	});

	/** Wait until nothing can run and nothing is being decided, twice in a row. */
	const idle = async () => {
		let quiet = 0;
		while (quiet < 2) {
			await pause(15);
			const busy = host.harness.wake().active || deciding.size > 0;
			quiet = busy ? 0 : quiet + 1;
		}
	};

	let turn = 0;
	const ask: OpenWorld["ask"] = async (text) => {
		const id = gbot.router.accept({ channel: "eval", id: String(turn++), text });
		const status = await gbot.router.wait(id);
		await idle();
		if (status?.status === "done") return { status: "done", text: status.text };
		return { status: "unanswered", reason: status?.status === "unanswered" ? status.reason : "unknown" };
	};

	const advance: OpenWorld["advance"] = async (step) => {
		if (!fake) throw new Error("a wait step needs world.start, so the clock is the world's");
		const target = "until" in step ? Date.parse(step.until) : time + duration(step.wait);
		if (Number.isNaN(target)) throw new TypeError(`not a time: ${JSON.stringify(step)}`);
		await idle();
		// Stop at every sleep that falls due on the way, so each routine run happens in its turn.
		for (;;) {
			const next = host.harness.wake().at;
			if (next === undefined || next > target) break;
			time = Math.max(time, next);
			await idle();
		}
		time = Math.max(time, target);
		await idle();
	};

	const simulate: OpenWorld["simulate"] = async (user, models, history) => {
		const ref = user.model ?? DEFAULT_USER_MODEL;
		const model = models.getModel(ref.provider, ref.modelId);
		if (model === undefined) throw new Error(`the simulated user's model ${ref.modelId} is not available`);
		const turns: Turn[] = [...history];
		const added: Turn[] = [];
		for (let i = 0; i < (user.maxTurns ?? 5); i++) {
			const at = Date.now();
			const transcript = turns.map((t) => `You: ${t.user}\nAssistant: ${t.agent}`).join("\n\n");
			const message = await models.completeSimple(
				model,
				{
					systemPrompt: userSystem(user),
					messages: [
						{
							role: "user",
							content: [
								{
									type: "text",
									text:
										(transcript === ""
											? "Start the conversation."
											: `The conversation so far:\n\n${transcript}`) +
										"\n\nWrite your next message, or DONE.",
								},
							],
							timestamp: at,
						},
					],
				},
				{ maxTokens: 400, cacheRetention: "none" },
			);
			const text = message.content
				.flatMap((part) => (part.type === "text" ? [part.text] : []))
				.join("")
				.trim();
			if (text === "" || /^DONE\b/.test(text)) break;
			userSaid.push(text);
			const answer = await ask(text);
			const turn = { user: text, agent: answer.status === "done" ? answer.text : `[no answer: ${answer.reason}]` };
			turns.push(turn);
			added.push(turn);
		}
		return added;
	};

	return {
		host,
		gbot,
		ask,
		advance,
		simulate,
		async record() {
			await idle();
			return {
				heard: [...heard],
				emails: [...emails],
				telegram: [...telegram],
				approvals: await gbot.approvals.list(),
				routines: await gbot.routines.list(),
				user: [...userSaid],
				now: new Date(now()).toISOString(),
			};
		},
		async close() {
			stopHearing();
			stopApprovals();
			await Promise.allSettled([...deciding]);
			await gbot.close();
		},
	};
}

function userSystem(user: SimulatedUser): string {
	return [
		"You play a person talking to an AI assistant, to test it. Stay in character; never mention that this is a test.",
		`Who you are: ${user.persona}`,
		`What you want: ${user.goal}`,
		"Write only your next message to the assistant, as that person would type it. When you have what you wanted, " +
			"or the assistant cannot help, write exactly DONE.",
	].join("\n\n");
}
