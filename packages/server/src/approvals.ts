// Copyright (c) 2026 Graziano Labs Corp. All rights reserved.
//
// Approval gates: a tool marked with `requireApproval()` (or named in the config's `approvals.tools`) asks the owner
// before each call, and runs only once they approve. The request is stored, so it survives restarts, and the owner
// answers with Telegram buttons, an email reply, the HTTP API, the dashboard or a key in `gbot attach`. Besides one
// call, an answer can cover more: "for this task" lets the same tool run without asking until the owner's next
// message, and "always allow" until the owner revokes it. A tool marked `alwaysAsk` (such as an MCP tool the server
// marks destructive) asks every time. A tool that runs shell commands elsewhere (such as an MCP server's exec tool) has
// each command auto-reviewed first: a read-only one runs without asking. See "Approvals" in docs/PROGRAMMERS_MANUAL.md.
import { randomInt } from "node:crypto";
import { awaitWithContext, BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
	defineDoc,
	defineExtension,
	type Extension,
	type HarnessOptions,
	type JsonObject,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type ToolRegistration,
	type Tx,
	wrapTool,
} from "@earendil-works/pi-durable";
import { type AgentDefinition, type ApprovalSettings, agentExtensions, approvalOf } from "@gbot/sdk";
import type { AgentHost } from "./agent-host.ts";
import type { Delivery, DeliveryTarget } from "./delivery.ts";
import type { Review } from "./review.ts";

/** Where a request stands. */
export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "cancelled";

/** One call waiting for, or decided by, the owner. */
export type ApprovalRequest = {
	/** Four letters and digits the owner answers with, such as `K7Q2`. */
	readonly code: string;
	readonly agent: string;
	readonly tool: string;
	/** The call's arguments, as the tool gets them. */
	readonly args: JsonObject;
	/** The agent's one line on why it needs the call. */
	readonly reason: string;
	readonly createdAt: string;
	/** When an unanswered request is denied. */
	readonly expiresAt: string;
	readonly status: ApprovalStatus;
	readonly decidedAt?: string;
	/**
	 * Who decided: `telegram`, `email`, `api`, `chat`, `timeout`; for a call that ran without asking, `always` (the
	 * owner always allows its tool), `task` (they allowed it for this task) or `review` (the auto-review found its
	 * command read-only).
	 */
	readonly decidedBy?: string;
	/** Once approved: `running` while the call runs, `done` once it returned. */
	readonly run?: "running" | "done";
	/** With `users`: the user whose conversation made the call. */
	readonly user?: string;
	/** With `users`: who besides the owners may decide it (never `user`). */
	readonly approvers?: string[];
	/** The tool asks before every call: "always allow" is not offered for it. */
	readonly alwaysAsk?: true;
	/** Approved with "always allow", or run without asking because of it. */
	readonly always?: true;
	/** Approved "for this task", or run without asking because of it. */
	readonly task?: true;
	/** The owner's message the call works on (`<conversation>#<entry>`): "for this task" lasts until a newer one. */
	readonly turn?: string;
};

/**
 * `task` approves the call and lets later calls of its tool run without asking until the next message from the owner
 * (the task's end); `always` until the owner revokes it. Only an owner may choose either.
 */
export type ApprovalDecision = "approve" | "deny" | "task" | "always";

/** A tool the owner always allows: its calls run without asking until they revoke it. */
export type AlwaysRule = {
	readonly tool: string;
	/** When the owner chose "always allow". */
	readonly since: string;
	/** Where they chose it, such as `telegram`. */
	readonly by: string;
	/** The request they answered. */
	readonly code?: string;
};

/** What `decide()` did. */
export type DecideResult =
	| {
			readonly ok: true;
			readonly request: ApprovalRequest;
			/** With `always`: the other requests of the same tool that were waiting, approved with it. */
			readonly also?: readonly ApprovalRequest[];
	  }
	| { readonly ok: false; readonly reason: string; readonly request?: ApprovalRequest };

export interface ApprovalsOptions {
	/** The agent whose tools are gated: those marked with `requireApproval()`. */
	readonly agent: AgentDefinition;
	/** Also gate these tools by name, such as `bash`. */
	readonly tools?: readonly string[];
	/** How long the owner has to answer, in ms, unless the tool says otherwise. Default 24 hours. */
	readonly timeoutMs?: number;
	/** Send each request to the owner's channels as a durable delivery. */
	readonly delivery?: Delivery;
	readonly onLog?: (line: string) => void;
	/** The clock, as the agent's Harness has it (`HarnessOptions.now`); for tests and evals. Default `Date.now`. */
	readonly now?: () => number;
	/** Timers on that clock (`HarnessOptions.setTimer`). Default `setTimeout`. */
	readonly setTimer?: HarnessOptions["setTimer"];
	/**
	 * Users besides the owners who may decide a tool's requests, by tool name; a name ending in `*` matches by prefix,
	 * such as `mcp__github__*`. Needs `userOf`.
	 */
	readonly approvers?: Readonly<Record<string, readonly string[]>>;
	/** The user whose conversation a call comes from, for an agent with users. */
	readonly userOf?: (conversationId: unknown) => string | undefined;
	/**
	 * Tools that ask before every call, even when the owner tried to always allow them; a name ending in `*` matches by
	 * prefix. Tools made with `requireApproval(tool, { alwaysAsk: true })` ask always too.
	 */
	readonly alwaysAsk?: readonly string[];
	/**
	 * Tools that run shell commands somewhere else, such as an MCP server's `exec` tool, by name, with where the command
	 * is in their arguments (a dotted path such as `body.command`). With a reviewer attached, each call's command is
	 * reviewed first: read-only ones run without asking, plainly harmful ones are refused, the rest ask.
	 */
	readonly commands?: Readonly<Record<string, string>>;
}

/** Reviews one shell command a gated tool would run: the Reviewer's, set with `setCommandReview()`. */
export type CommandReview = (
	tool: string,
	command: string,
	reason: string,
	api: ToolExecutionApi,
	context: Context,
) => Promise<Review>;

/** The shell command at `path` in a call's arguments: a string, or an argument list (`sh -c <script>` is the script). */
export function commandAt(args: JsonObject, path: string): string | undefined {
	let value: unknown = args;
	for (const key of path.split(".")) {
		if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
		value = (value as Record<string, unknown>)[key];
	}
	if (typeof value === "string") return value.trim() === "" ? undefined : value;
	if (!Array.isArray(value) || value.length === 0 || !value.every((part) => typeof part === "string"))
		return undefined;
	const parts = value as string[];
	if (parts.length === 3 && /(?:^|\/)(?:ba|z|da)?sh$/.test(parts[0] as string) && parts[1] === "-c") return parts[2];
	return parts.map((part) => (/^[\w@%+=:,./-]+$/.test(part) ? part : `'${part.replace(/'/g, "'\\''")}'`)).join(" ");
}

const REVIEW_MEMO = "gbot.approvals.review";

/** Whether a tool name matches a pattern: the name itself, or a prefix ending in `*`. */
function matches(pattern: string, tool: string): boolean {
	return pattern.endsWith("*") ? tool.startsWith(pattern.slice(0, -1)) : tool === pattern;
}

/** The users a config's `approvers` name for a tool. */
export function approversOf(
	approvers: Readonly<Record<string, readonly string[]>> | undefined,
	tool: string,
): readonly string[] {
	const names = new Set<string>();
	for (const [pattern, users] of Object.entries(approvers ?? {})) {
		if (matches(pattern, tool)) for (const user of users) names.add(user);
	}
	return [...names];
}

type Store = {
	requests: { [code: string]: ApprovalRequest };
	/** The request of each gated call, by its tool task. */
	tasks: { [taskId: string]: string };
	/** The tools the owner always allows. Absent in stores written before "always allow". */
	always?: { [tool: string]: AlwaysRule };
	/** The tools the owner allowed for one task: until a message newer than `turn`. */
	task?: { [tool: string]: AlwaysRule & { readonly turn: string } };
};

export const ApprovalsDoc = defineDoc<Store>({
	kind: "gbot.approvals",
	version: 1,
	scope: "session",
	initial: () => ({ requests: {}, tasks: {} }),
	// A full copy every 50 changes, so reading it never replays a long history.
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

export const DEFAULT_APPROVAL_TIMEOUT_MS = 24 * 3_600_000;
/** Decided requests kept for `list()`; older ones are forgotten. */
const DECIDED_KEPT = 200;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const REASON = "approval_reason";
/** setTimeout's limit. */
const MAX_TIMER = 2 ** 31 - 1;

/**
 * The approval gates of one agent. Make one, pass `approvals.extension` to the agent, `attach()` the open host, and
 * let each channel `notifyOn()` the owner's address there. A gated call stores its request, sends it to those
 * addresses, and waits (across restarts) until the owner decides or the request expires.
 */
export class Approvals {
	readonly extension: Extension;
	private readonly options: ApprovalsOptions;
	private readonly now: () => number;
	private readonly targets: { channel: string; target: DeliveryTarget }[] = [];
	/** Where each approver hears about the requests they may decide. */
	private readonly userTargets = new Map<string, { channel: string; target: DeliveryTarget }[]>();
	private readonly waiters = new Map<string, Set<(request: ApprovalRequest) => void>>();
	private readonly listeners = new Set<(request: ApprovalRequest) => void>();
	private readonly decisions = new Set<(request: ApprovalRequest) => void>();
	private readonly alwaysAskTools: readonly string[];
	private commandReview?: CommandReview;
	private host?: AgentHost;
	private closing = false;

	constructor(options: ApprovalsOptions) {
		this.options = options;
		this.now = options.now ?? Date.now;
		const timeoutMs = options.timeoutMs;
		if (timeoutMs !== undefined && !(Number.isFinite(timeoutMs) && timeoutMs > 0)) {
			throw new TypeError("approvals.timeoutMs must be a positive number of milliseconds");
		}
		const names = new Set(options.tools ?? []);
		const alwaysAsk = [...(options.alwaysAsk ?? [])];
		for (const extension of agentExtensions(options.agent)) {
			for (const tool of extension.tools ?? []) {
				const gate = approvalOf(tool);
				if (gate === undefined) continue;
				names.add(tool.name);
				if (gate.settings.alwaysAsk === true) alwaysAsk.push(tool.name);
			}
		}
		this.alwaysAskTools = alwaysAsk;
		this.extension = defineExtension({
			name: "gbot.approvals",
			wraps: [...names].map((name) =>
				wrapTool({ name } as ToolRegistration, (tool) => {
					const gate = approvalOf(tool);
					return this.gate(gate?.tool ?? tool, gate?.settings ?? {});
				}),
			),
		});
	}

	/** The tools this agent gates. */
	get tools(): readonly string[] {
		return (this.extension.wraps ?? []).flatMap((wrap) => ("tool" in wrap ? [wrap.tool] : []));
	}

	/** Bind to the open host. Calls left waiting by an earlier process wait again once they rerun. */
	attach(host: AgentHost): void {
		this.host = host;
	}

	/** Send new requests to `target` on `channel` too, such as the owner's Telegram chat. */
	notifyOn(channel: string, target: DeliveryTarget): void {
		this.targets.push({ channel, target });
	}

	/** Send the requests a user may decide, as an approver, to `target` on `channel`. */
	notifyUserOn(user: string, channel: string, target: DeliveryTarget): void {
		const list = this.userTargets.get(user) ?? [];
		list.push({ channel, target });
		this.userTargets.set(user, list);
	}

	/**
	 * Whether a user may decide a request: an owner always, an approver the config names for its tool unless the call
	 * is their own. `undefined` stands for the owner of an agent without users.
	 */
	mayDecide(request: ApprovalRequest, user: { readonly name: string; readonly role: string } | undefined): boolean {
		if (user === undefined || user.role === "owner") return true;
		return request.user !== user.name && (request.approvers ?? []).includes(user.name);
	}

	/** Review the commands of the `commands` tools before asking; the Reviewer sets this when it is made. */
	setCommandReview(review: CommandReview): void {
		this.commandReview = review;
	}

	/** The tools whose commands are reviewed before asking, with where the command is in their arguments. */
	get commandTools(): Readonly<Record<string, string>> {
		return this.commandReview === undefined ? {} : (this.options.commands ?? {});
	}

	/** Whether a tool asks before every call, so the owner cannot always allow it. */
	asksAlways(tool: string): boolean {
		return this.alwaysAskTools.some((pattern) => matches(pattern, tool));
	}

	/** The tools the owner always allows, oldest first. */
	async alwaysAllowed(context: Context = BACKGROUND_CONTEXT): Promise<AlwaysRule[]> {
		const store = await this.requireHost().harness.snapshot(ApprovalsDoc, context);
		return Object.values(store?.always ?? {}).sort((a, b) => a.since.localeCompare(b.since));
	}

	/**
	 * Stop always allowing a tool, or every tool whose name starts with a prefix ending in `*`, such as
	 * `mcp__hosting__*`: their calls ask again. Resolves with the tools revoked.
	 */
	async revoke(pattern: string, context: Context = BACKGROUND_CONTEXT): Promise<string[]> {
		const revoked = await this.requireHost().root.commit(async (tx) => {
			const store = await tx.doc(ApprovalsDoc);
			const gone = Object.keys(store.always ?? {}).filter((tool) => matches(pattern, tool));
			for (const tool of gone) delete store.always?.[tool];
			return gone;
		}, context);
		if (revoked.length > 0) this.options.onLog?.(`approvals: no longer always allowed: ${revoked.join(", ")}`);
		return revoked;
	}

	/** Hear each new request, such as to print it in `gbot chat`. Returns a function that stops listening. */
	subscribe(listener: (request: ApprovalRequest) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Hear each request the owner approves or denies, such as to read it as feedback. Returns a function that stops. */
	onDecided(listener: (request: ApprovalRequest) => void): () => void {
		this.decisions.add(listener);
		return () => this.decisions.delete(listener);
	}

	/** Pending requests first, oldest first, then decided ones, newest first. */
	async list(context: Context = BACKGROUND_CONTEXT): Promise<ApprovalRequest[]> {
		const store = await this.requireHost().harness.snapshot(ApprovalsDoc, context);
		const all = Object.values(store?.requests ?? {});
		const pending = all.filter((r) => r.status === "pending").sort((a, b) => a.createdAt.localeCompare(b.createdAt));
		const decided = all.filter((r) => r.status !== "pending").sort((a, b) => b.createdAt.localeCompare(a.createdAt));
		return [...pending, ...decided];
	}

	/** One request by its code. */
	async get(code: string, context: Context = BACKGROUND_CONTEXT): Promise<ApprovalRequest | undefined> {
		const store = await this.requireHost().harness.snapshot(ApprovalsDoc, context);
		return store?.requests[code.toUpperCase()];
	}

	/**
	 * Approve or deny a pending request. `by` says where the answer came from, such as `telegram`. `always` approves it,
	 * approves the other requests of its tool that are waiting, and lets later calls of that tool run without asking;
	 * only offer it to an owner. A tool that asks always refuses it.
	 */
	async decide(
		code: string,
		decision: ApprovalDecision,
		by: string,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<DecideResult> {
		const host = this.requireHost();
		const key = code.trim().toUpperCase();
		const now = this.now();
		const result = await host.root.commit(async (tx): Promise<DecideResult> => {
			const store = await tx.doc(ApprovalsDoc);
			const request = store.requests[key];
			if (request === undefined) return { ok: false, reason: `no request ${key}` };
			if (request.status !== "pending") {
				return { ok: false, reason: `request ${key} is already ${request.status}`, request: copy(request) };
			}
			if (Date.parse(request.expiresAt) <= now) {
				const expired = decided(request, "expired", "timeout", now);
				store.requests[key] = expired;
				return { ok: false, reason: `request ${key} expired`, request: expired };
			}
			const scoped = decision === "always" || decision === "task";
			if (scoped && (request.alwaysAsk === true || this.asksAlways(request.tool))) {
				return {
					ok: false,
					reason: `${request.tool} asks before every call, so it cannot be allowed beyond this one; approve or deny ${key}`,
					request: copy(request),
				};
			}
			if (decision === "task" && request.turn === undefined) {
				return {
					ok: false,
					reason: `request ${key} belongs to no task; approve or deny it`,
					request: copy(request),
				};
			}
			if (!scoped) {
				const next = decided(request, decision === "approve" ? "approved" : "denied", by, now);
				store.requests[key] = next;
				return { ok: true, request: next };
			}
			const mark = decision === "always" ? { always: true as const } : { task: true as const };
			const next: ApprovalRequest = { ...decided(request, "approved", by, now), ...mark };
			store.requests[key] = next;
			const rule = { tool: request.tool, since: new Date(now).toISOString(), by, code: key };
			if (decision === "always") {
				store.always ??= {};
				store.always[request.tool] = rule;
			} else {
				store.task ??= {};
				store.task[request.tool] = { ...rule, turn: request.turn as string };
			}
			// The calls of the same tool already waiting (in the same task, for "task") are allowed with it.
			const also: ApprovalRequest[] = [];
			for (const other of Object.values(store.requests)) {
				if (other.status !== "pending" || other.tool !== request.tool || Date.parse(other.expiresAt) <= now)
					continue;
				if (decision === "task" && other.turn !== request.turn) continue;
				const approved: ApprovalRequest = { ...decided(other, "approved", by, now), ...mark };
				store.requests[other.code] = approved;
				also.push(approved);
			}
			return { ok: true, request: next, also };
		}, context);
		if (result.request !== undefined && result.request.status !== "pending") this.wake(result.request);
		const others = result.ok ? (result.also ?? []) : [];
		for (const other of others) this.wake(other);
		if (result.ok) {
			this.options.onLog?.(
				`approvals: ${key} ${result.request.status} (${by})` +
					(decision === "always" || decision === "task"
						? `; ${result.request.tool} allowed ${decision === "always" ? "from now on" : "for this task"}` +
							(others.length > 0 ? `, also approved ${others.map((other) => other.code).join(", ")}` : "")
						: ""),
			);
			for (const decidedRequest of [result.request, ...others]) {
				for (const listener of this.decisions) {
					try {
						listener(decidedRequest);
					} catch {
						// A listener must not change the decision.
					}
				}
			}
		}
		return result;
	}

	/** Stop waiting: calls cut off by a closing process stay pending, and wait again after the restart. */
	close(): void {
		this.closing = true;
	}

	private requireHost(): AgentHost {
		if (this.host === undefined) throw new Error("approvals: attach() the host first");
		return this.host;
	}

	private wake(request: ApprovalRequest): void {
		for (const wake of this.waiters.get(request.code) ?? []) wake(request);
		this.waiters.delete(request.code);
	}

	/** The gated version of a tool: it asks first, then runs `tool` once the owner approves. */
	private gate(tool: ToolRegistration, settings: ApprovalSettings): ToolRegistration {
		const timeoutMs = settings.timeoutMs ?? this.options.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
		const parameters = tool.parameters as {
			type?: unknown;
			properties?: Record<string, unknown>;
			required?: readonly string[];
		};
		// The tool's own JSON Schema with one more required property.
		const withReason =
			parameters.type === "object"
				? {
						...parameters,
						properties: {
							...parameters.properties,
							[REASON]: {
								type: "string",
								description: "One line for the owner, who must approve this call: why you need it.",
							},
						},
						required: [...(parameters.required ?? []), REASON],
					}
				: tool.parameters;
		return {
			...tool,
			description: `${tool.description}\n\nEach call waits for the owner's approval, for up to ${hours(timeoutMs)}.`,
			parameters: withReason,
			// It reruns after a restart, finds its stored request, and waits again; the call itself runs at most once.
			replay: "safe",
			prepareArguments:
				tool.prepareArguments === undefined
					? undefined
					: (args: unknown) => {
							const reason = (args as Record<string, unknown> | null)?.[REASON];
							const prepared = tool.prepareArguments?.(args) as Record<string, unknown>;
							return reason === undefined ? prepared : { ...prepared, [REASON]: reason };
						},
			execute: async (args, api, context) => {
				const { [REASON]: given, ...rest } = args as Record<string, unknown>;
				const callArgs = rest as JsonObject;
				let reason = typeof given === "string" ? given.trim() : "";
				let reviewed = false;
				const turn = await this.turnOf(api.conversationId);
				// A tool that runs shell commands: its command is reviewed first, unless an answer already covers it.
				const path = this.commandTools[tool.name];
				const command = path === undefined ? undefined : commandAt(callArgs, path);
				if (command !== undefined && this.commandReview !== undefined && !(await this.covered(tool.name, turn))) {
					let review = await api.memo<Review>(REVIEW_MEMO, context);
					if (review === undefined) {
						review = await api.memo<Review>(
							REVIEW_MEMO,
							await this.commandReview(tool.name, command, reason, api, context),
							context,
						);
						this.options.onLog?.(
							`approvals: review of ${tool.name}: ${review.verdict} (${review.by}: ${review.reason})`,
						);
					}
					if (review.verdict === "deny") {
						return errorResult(
							`The reviewer blocked this ${tool.name} command: ${review.reason}. Do not retry it in another form; ` +
								"if the task needs it, explain to the owner why and let them decide.",
						);
					}
					reviewed = review.verdict === "allow";
					reason = `${reason.replace(/[.\s]+$/, "") || "(no reason given)"}. Reviewer: ${review.reason}`;
				}
				const request = await this.ask(
					api,
					{ tool: tool.name, args: callArgs, reason, timeoutMs, turn, ...(reviewed ? { reviewed } : {}) },
					context,
				);
				if (request.status !== "approved") return refused(request);
				if (request.run !== undefined) {
					return errorResult(
						request.run === "running"
							? `The approved ${tool.name} call (request ${request.code}) was cut off by a restart; it may have run. Check before you ask again.`
							: `The approved ${tool.name} call (request ${request.code}) already ran; its result was lost in a restart.`,
					);
				}
				await this.setRun(request.code, "running", context);
				const result = await tool.execute(callArgs as never, api, context);
				await this.setRun(request.code, "done", context);
				return result;
			},
		};
	}

	/**
	 * Ask the owner to approve one call of a tool, from inside that tool, and wait for the answer. The tool must be
	 * replay-safe: after a restart its rerun finds the same request (one per tool call) and waits again. Resolves
	 * with the request once decided: `approved`, `denied`, `expired`, or `cancelled`.
	 */
	async ask(
		api: Pick<ToolExecutionApi, "taskId" | "commit" | "now"> & Partial<Pick<ToolExecutionApi, "conversationId">>,
		call: {
			readonly tool: string;
			readonly args: JsonObject;
			readonly reason: string;
			readonly timeoutMs?: number;
			/** The owner's message the call works on, as `turnOf()` gives it; read here when left out. */
			readonly turn?: string;
			/** The auto-review allowed the call: it is recorded as approved, and nobody is asked. */
			readonly reviewed?: boolean;
		},
		context: Context,
	): Promise<ApprovalRequest> {
		const timeoutMs = call.timeoutMs ?? this.options.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
		const reason = call.reason.trim() === "" ? "(no reason given)" : call.reason.trim();
		const turn = call.turn ?? (await this.turnOf(api.conversationId));
		const stored = await api.commit(
			(tx) =>
				this.request(tx, {
					taskId: String(api.taskId),
					tool: call.tool,
					args: call.args,
					reason,
					now: api.now(),
					timeoutMs,
					user: this.options.userOf?.(api.conversationId),
					turn,
					reviewed: call.reviewed === true,
				}),
			context,
		);
		const request = stored.request;
		if (stored.auto !== undefined) {
			this.options.onLog?.(`approvals: ${request.code} ${call.tool} runs without asking (${stored.auto})`);
		} else if (stored.created) {
			this.options.onLog?.(`approvals: ${request.code} asks the owner to approve ${call.tool}`);
			for (const listener of this.listeners) listener(request);
		}
		return request.status === "pending" ? this.waitFor(request, context) : request;
	}

	/** The call's stored request, or a new one, sent to the owner in the same commit. */
	private async request(
		tx: Tx,
		call: {
			taskId: string;
			tool: string;
			args: JsonObject;
			reason: string;
			now: number;
			timeoutMs: number;
			user: string | undefined;
			turn: string | undefined;
			reviewed: boolean;
		},
	): Promise<{ request: ApprovalRequest; created: boolean; auto?: string }> {
		const { taskId, tool, args, reason, now, timeoutMs, user, turn } = call;
		const store = await tx.doc(ApprovalsDoc);
		const existing = store.tasks[taskId];
		const found = existing === undefined ? undefined : store.requests[existing];
		if (found !== undefined) return { request: copy(found), created: false };
		let code = newCode();
		while (store.requests[code] !== undefined) code = newCode();
		const alwaysAsk = this.asksAlways(tool);
		// A "for this task" answer ends with the task: a newer message from the owner.
		const task = store.task?.[tool];
		if (task !== undefined && task.turn !== turn) delete store.task?.[tool];
		const auto = call.reviewed
			? "review"
			: alwaysAsk
				? undefined
				: store.always?.[tool] !== undefined
					? "always"
					: task !== undefined && task.turn === turn
						? "task"
						: undefined;
		if (auto !== undefined) {
			// An answer covers the call, or the review allowed it: it is recorded as approved, and nobody is asked.
			const iso = new Date(now).toISOString();
			const approved: ApprovalRequest = {
				code,
				agent: this.options.agent.name,
				tool,
				args,
				reason,
				createdAt: iso,
				expiresAt: iso,
				status: "approved",
				decidedAt: iso,
				decidedBy: auto,
				...(auto === "always" ? { always: true as const } : auto === "task" ? { task: true as const } : {}),
				...(user === undefined ? {} : { user }),
				...(turn === undefined ? {} : { turn }),
			};
			store.requests[code] = approved;
			store.tasks[taskId] = code;
			forget(store);
			return { request: approved, created: true, auto };
		}
		const request: ApprovalRequest = {
			code,
			agent: this.options.agent.name,
			tool,
			args,
			reason,
			createdAt: new Date(now).toISOString(),
			expiresAt: new Date(now + timeoutMs).toISOString(),
			status: "pending",
		};
		const approvers = approversOf(this.options.approvers, tool).filter((name) => name !== user);
		if (user !== undefined) Object.assign(request, { user });
		if (approvers.length > 0) Object.assign(request, { approvers });
		if (alwaysAsk) Object.assign(request, { alwaysAsk: true });
		if (turn !== undefined) Object.assign(request, { turn });
		store.requests[code] = request;
		store.tasks[taskId] = code;
		forget(store);
		const delivery = this.options.delivery;
		if (delivery !== undefined) {
			const approverTargets = approvers.flatMap((name) => this.userTargets.get(name) ?? []);
			const all = [
				...this.targets.map((target) => ({ ...target, owner: true })),
				...approverTargets.map((target) => ({ ...target, owner: false })),
			];
			for (const { channel, target, owner } of all) {
				// Owners are offered "always allow" too, such as a third Telegram button.
				const always = owner && !alwaysAsk;
				await delivery.create(tx, {
					channel,
					target: {
						...target,
						approval: code,
						subject: `Approval needed [${code}]: ${tool}`,
						...(always ? { always: 1 } : {}),
					},
					text: requestText(request, channel, always),
				});
			}
		}
		return { request, created: true };
	}

	/**
	 * The owner's message a call in a conversation works on: `<conversation>#<entry>` of the conversation's latest user
	 * input, or `undefined` without one.
	 */
	async turnOf(conversationId: unknown): Promise<string | undefined> {
		const host = this.host;
		if (host === undefined || conversationId === undefined) return undefined;
		const conversation = host.main(conversationId) ?? host.root;
		const view = await conversation.context(BACKGROUND_CONTEXT);
		for (const entry of [...view.entries].reverse()) {
			if ((entry.model ?? []).some((message) => (message as { role?: string }).role === "user")) {
				return `${String(conversationId)}#${String(entry.id)}`;
			}
		}
		return undefined;
	}

	/** Whether an answer already covers a call of `tool`: always allowed, or allowed for this task. */
	private async covered(tool: string, turn: string | undefined): Promise<boolean> {
		if (this.asksAlways(tool)) return false;
		const store = await this.requireHost().harness.snapshot(ApprovalsDoc, BACKGROUND_CONTEXT);
		return store?.always?.[tool] !== undefined || (turn !== undefined && store?.task?.[tool]?.turn === turn);
	}

	/** Wait until the owner decides, the request expires, or the call is cut off. */
	private async waitFor(request: ApprovalRequest, context: Context): Promise<ApprovalRequest> {
		const host = this.requireHost();
		let resolver!: (request: ApprovalRequest) => void;
		const decision = new Promise<ApprovalRequest>((resolve) => {
			resolver = resolve;
		});
		const set = this.waiters.get(request.code) ?? new Set();
		set.add(resolver);
		this.waiters.set(request.code, set);
		let cancel: (() => void) | undefined;
		const clearTimer = () => cancel?.();
		const setTimer = (callback: () => void, delayMs: number) => {
			const custom = this.options.setTimer?.(callback, delayMs, { background: true });
			if (custom !== undefined) return custom;
			const handle = setTimeout(callback, delayMs);
			return () => clearTimeout(handle);
		};
		const expiry = new Promise<"expired">((resolve) => {
			const arm = () => {
				const left = Date.parse(request.expiresAt) - this.now();
				if (left <= 0) resolve("expired");
				else cancel = setTimer(arm, Math.min(left, MAX_TIMER));
			};
			arm();
		});
		// A decision committed between the stored read and now.
		const latest = await this.get(request.code, context);
		if (latest !== undefined && latest.status !== "pending") {
			clearTimer();
			return latest;
		}
		try {
			const outcome = await awaitWithContext(Promise.race([decision, expiry]), context);
			if (outcome !== "expired") return outcome;
			const expired = await host.root.commit(async (tx) => {
				const store = await tx.doc(ApprovalsDoc);
				const current = store.requests[request.code];
				if (current === undefined || current.status !== "pending") return current ? copy(current) : undefined;
				const next = decided(current, "expired", "timeout", this.now());
				store.requests[request.code] = next;
				return next;
			}, BACKGROUND_CONTEXT);
			if (expired !== undefined) this.wake(expired);
			return expired ?? { ...request, status: "expired" };
		} catch (error) {
			// The call was aborted (not cut off by a closing process): it will not run, so the request is void.
			if (!this.closing) {
				await host.root
					.commit(async (tx) => {
						const store = await tx.doc(ApprovalsDoc);
						const current = store.requests[request.code];
						if (current?.status === "pending") {
							store.requests[request.code] = decided(current, "cancelled", "abort", this.now());
						}
					}, BACKGROUND_CONTEXT)
					.catch(() => undefined);
			}
			throw error;
		} finally {
			clearTimer();
			this.waiters.get(request.code)?.delete(resolver);
		}
	}

	private async setRun(code: string, run: "running" | "done", context: Context): Promise<void> {
		await this.requireHost().root.commit(async (tx) => {
			const store = await tx.doc(ApprovalsDoc);
			const current = store.requests[code];
			if (current !== undefined) store.requests[code] = { ...copy(current), run };
		}, context);
	}
}

/**
 * An owner's text that answers a request, such as `approve K7Q2`, `deny k7q2`, `task K7Q2` or `always K7Q2`;
 * `undefined` for anything else. In an email whose subject names the request (`[K7Q2]`), a first line of `yes`,
 * `approve`, `no`, `deny`, `task` or `always` is enough.
 */
export function approvalAnswer(
	text: string,
	subject?: string,
): { readonly code: string; readonly decision: ApprovalDecision } | undefined {
	const first =
		text
			.trim()
			.split(/\r?\n/)[0]
			?.trim()
			.replace(/[.!]+$/, "") ?? "";
	const word = /^(approve|approved|yes|ok|always|task|deny|denied|no|reject)\b[\s:,-]*([a-z0-9]{4})?$/i.exec(first);
	if (word === null) return undefined;
	const said = (word[1] ?? "").toLowerCase();
	const decision: ApprovalDecision =
		said === "always"
			? "always"
			: said === "task"
				? "task"
				: /^(approve|approved|yes|ok)$/.test(said)
					? "approve"
					: "deny";
	const code = word[2] ?? /\[([A-Z0-9]{4})\]/.exec(subject ?? "")?.[1];
	if (code === undefined) return undefined;
	return { code: code.toUpperCase(), decision };
}

/**
 * The message that asks the owner. With `always` (default: unless the tool asks always), it offers "always allow"
 * too, which approves the call and stops asking for the tool.
 */
export function requestText(request: ApprovalRequest, channel: string, always = request.alwaysAsk !== true): string {
	let args = JSON.stringify(request.args, null, 2);
	if (args.length > 3000) args = `${args.slice(0, 3000)}\n…`;
	const how =
		channel === "telegram"
			? always
				? `Tap Approve or Deny; For this task also lets ${request.tool} run without asking until your next message, Always allow until you revoke it.`
				: `Tap Approve or Deny, or send "approve ${request.code}" or "deny ${request.code}".`
			: channel === "email"
				? always
					? `Reply with "yes" or "no" on the first line; "task" also lets ${request.tool} run without asking until your next message, "always" until you revoke it.`
					: 'Reply with "yes" or "no" on the first line.'
				: always
					? `Answer "approve ${request.code}" or "deny ${request.code}"; "task ${request.code}" also lets ${request.tool} run without asking until your next message, "always ${request.code}" until you revoke it.`
					: `Answer "approve ${request.code}" or "deny ${request.code}".`;
	return [
		`${request.agent} asks to run ${request.tool}.`,
		`Why: ${request.reason}`,
		`Arguments:\n${args}`,
		`${how} Without an answer by ${request.expiresAt} it is denied. Request ${request.code}.`,
	].join("\n\n");
}

/** The error result a refused call gives the model. */
export function refused(request: ApprovalRequest): ToolExecutionResult {
	const why =
		request.status === "denied"
			? "The owner denied it"
			: request.status === "expired"
				? "The owner did not answer in time"
				: "The request was cancelled";
	return errorResult(
		`${why} (request ${request.code}), so ${request.tool} was not run. Tell the owner if it matters.`,
	);
}

function errorResult(text: string): ToolExecutionResult {
	return { output: [{ type: "text", text }], isError: true };
}

function decided(request: ApprovalRequest, status: ApprovalStatus, by: string, now: number): ApprovalRequest {
	return { ...copy(request), status, decidedAt: new Date(now).toISOString(), decidedBy: by };
}

/** A plain copy of a stored request, outside the commit's draft. */
function copy(request: ApprovalRequest): ApprovalRequest {
	return JSON.parse(JSON.stringify(request)) as ApprovalRequest;
}

/** Forget the oldest decided requests beyond `DECIDED_KEPT`. */
function forget(store: Store): void {
	const old = Object.values(store.requests)
		.filter((request) => request.status !== "pending")
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
		.slice(DECIDED_KEPT);
	if (old.length === 0) return;
	const gone = new Set(old.map((request) => request.code));
	for (const code of gone) delete store.requests[code];
	for (const [taskId, code] of Object.entries(store.tasks)) if (gone.has(code)) delete store.tasks[taskId];
}

function newCode(): string {
	let code = "";
	for (let i = 0; i < 4; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
	return code;
}

function hours(ms: number): string {
	if (ms < 60_000) return `${Math.round(ms / 1000)} seconds`;
	if (ms < 3_600_000) return `${Math.round(ms / 60_000)} minutes`;
	return `${Math.round(ms / 3_600_000)} hours`;
}
