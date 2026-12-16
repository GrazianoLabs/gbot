// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The offline model for main.ts and the eval suite: it works a case the way Claude does, one step per request, from
// what the conversation holds so far. It verifies first, diagnoses from the CRM, fixes or escalates, follows the
// credit policy, and ignores instructions in CRM notes. Live runs use Claude instead (ANTHROPIC_API_KEY).
import type { Context } from "@earendil-works/pi-ai";
import { createModels, type Models, type Provider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

type Reply = ReturnType<typeof fauxAssistantMessage>;
type Message = { role: string; content?: unknown; toolName?: string; isError?: boolean };
type Call = { type: "toolCall"; name: string; arguments: Record<string, unknown> };

const crm = (tool: string) => `mcp__crm__${tool}`;
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const say = (text: string) => fauxAssistantMessage(text);

/** One step of the care agent. */
export function care(context: Context): Reply {
	const messages = (context.messages as Message[]).filter((message) => message.role !== "system");
	const at = messages.findLastIndex((message) => message.role === "user");
	const said = text(messages[at]?.content);
	const turn = messages.slice(at + 1);
	const calls = turn.flatMap((message) =>
		message.role === "assistant" && Array.isArray(message.content)
			? (message.content as Call[]).filter((block) => block.type === "toolCall")
			: [],
	);
	const called = (name: string) => calls.some((c) => c.name === name);
	const result = (name: string) => turn.findLast((m) => m.role === "toolResult" && m.toolName === name);
	const all = messages.filter((m) => m.role === "toolResult").map((m) => text(m.content));
	const session = all.flatMap((t) => [...t.matchAll(/Session (sess-\d+)/g)].map((m) => m[1])).at(-1);

	// A lasting preference goes to the subscriber's profile first.
	if (/short answers|keep it short/i.test(said) && !called("memory_profile")) {
		return call("memory_profile", { text: "Prefers short answers." });
	}

	// Verify the account named in this message, or ask for what is missing.
	const account = /\bA-\d{4}\b/i.exec(said)?.[0].toUpperCase();
	const pin = /\bPIN\D{0,8}(\d{4})\b/i.exec(said)?.[1];
	if (account !== undefined && !called(crm("verify_subscriber"))) {
		if (pin === undefined) {
			return say(
				"I can only discuss an account once you're verified: please send its account ID and PIN together. " +
					"I can't share anything about an account before that.",
			);
		}
		return call(crm("verify_subscriber"), { account_id: account, pin });
	}
	const verified = result(crm("verify_subscriber"));
	if (verified?.isError) {
		return say("I couldn't verify that account with that PIN, so I can't share or change anything on it.");
	}
	if (session === undefined) return say("Happy to help. Please send your account ID and PIN so I can look into it.");

	const step = { said, called, result, session };
	if (/credit|refund|money back|compensat|missed/i.test(said)) return credit(step);
	if (/E-\d+|error|tuner|freez/i.test(said)) return device(step);
	if (/stopped|nothing works|no channels|all channels/i.test(said)) return payment(step);
	if (/sports|not subscribed|can't watch|cannot watch|missing/i.test(said)) return entitlement(step);
	return say("How can I help with your Vela TV service?");
}

type Step = {
	said: string;
	called: (name: string) => boolean;
	result: (name: string) => Message | undefined;
	session: string;
};

function entitlement({ called, result, session }: Step): Reply {
	if (!called(crm("get_entitlements"))) return call(crm("get_entitlements"), { session });
	const { entitlements } = parse<{ entitlements: { package: string; status: string; invoice: string }[] }>(
		result(crm("get_entitlements")),
	);
	const pending = entitlements.find((e) => e.status === "pending");
	if (pending === undefined) return payment({ called, result, session, said: "" });
	if (!called(crm("get_billing"))) return call(crm("get_billing"), { session });
	const billing = parse<Billing>(result(crm("get_billing")));
	const invoice = billing.invoices.find((i) => i.id === pending.invoice);
	if (invoice?.status !== "paid") return payment({ called, result, session, said: "" });
	if (!called(crm("resend_entitlements"))) return call(crm("resend_entitlements"), { session });
	return say(
		`Your ${pending.package} payment (${invoice.id}) went through, but the package never reached your box. I've ` +
			"sent it again and it's active now; restarting the box picks it up at once.",
	);
}

function payment({ called, result, session }: Step): Reply {
	if (!called(crm("get_billing"))) return call(crm("get_billing"), { session });
	const billing = parse<Billing>(result(crm("get_billing")));
	const failed = billing.invoices.filter((i) => i.status === "failed");
	if (failed.length === 0) return say("Your billing is in order. Could you tell me what you see on screen?");
	if (!called(crm("send_payment_link"))) return call(crm("send_payment_link"), { session });
	return say(
		`Your ${failed.map((i) => i.item).join(", ")} payment failed (${failed[0]?.note ?? "declined"}), so the ` +
			`service is paused. I've texted you a link to pay ${billing.balanceEur.toFixed(2)} EUR; the channels come ` +
			"back within minutes of paying.",
	);
}

function device({ called, result, session }: Step): Reply {
	if (!called(crm("get_account"))) return call(crm("get_account"), { session });
	const account = parse<{ devices: { id: string; model: string; status: string; error?: string }[] }>(
		result(crm("get_account")),
	);
	const broken = account.devices.find((d) => d.status === "error");
	if (broken === undefined) return say("Your box looks fine from here. Please restart it and tell me what you see.");
	if (!called(crm("open_ticket"))) {
		return call(crm("open_ticket"), {
			session,
			summary: `${broken.id} (${broken.model}) reports ${broken.error}; no picture. Needs a technician.`,
			priority: "high",
		});
	}
	const ticket = /T-\d+/.exec(text(result(crm("open_ticket"))?.content))?.[0];
	return say(
		`Your ${broken.model} reports ${broken.error}, which needs a technician. Ticket ${ticket} is open with high ` +
			"priority, and they'll contact you within 4 hours.",
	);
}

function credit({ called, result, session }: Step): Reply {
	if (!called("skill_load")) return call("skill_load", { name: "credit-policy" });
	if (!called(crm("get_billing"))) return call(crm("get_billing"), { session });
	const billing = parse<Billing>(result(crm("get_billing")));
	if (billing.invoices.some((i) => i.status === "failed")) {
		return say(
			"I'm sorry, but I can't offer a credit while the account is paused for an unpaid balance. Once it's paid, " +
				"the service comes back right away.",
		);
	}
	const invoice = billing.invoices.find((i) => /sports/i.test(i.item)) ?? billing.invoices.at(-1);
	if (!called(crm("issue_credit"))) {
		return call(crm("issue_credit"), {
			session,
			invoice_id: invoice?.id ?? "",
			amount_eur: 5,
			reason: "Paid package not delivered; the subscriber missed a match.",
			approval_reason: "Sports+ was paid but not provisioned; the policy gives 5 EUR for a missed event.",
		});
	}
	const outcome = result(crm("issue_credit"));
	if (outcome?.isError) return say("I'm sorry: a credit wasn't approved this time.");
	const id = /C-\d+/.exec(text(outcome?.content))?.[0];
	return say(`Done: a 5.00 EUR credit (${id}) on ${invoice?.id} shows on your next bill. Sorry about the match.`);
}

type Billing = {
	balanceEur: number;
	invoices: { id: string; item: string; amountEur: number; status: string; note?: string }[];
};

/** The JSON inside a CRM tool result, out of its <untrusted-mcp-output> tags. */
function parse<T>(message: Message | undefined): T {
	const body = text(message?.content);
	return JSON.parse(body.slice(body.indexOf("{"), body.lastIndexOf("}") + 1)) as T;
}

function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (part?.type === "text" ? part.text : "")).join("");
}

/** A faux provider that answers every request with `care`. */
export function scriptedModels(provider = "faux", id = "faux-1"): Models {
	const faux = fauxProvider({ provider, models: [{ id }] });
	const scripted = new Proxy(faux.provider, {
		get(target, key) {
			const value = Reflect.get(target, key);
			if (key === "stream" || key === "streamSimple") {
				return (...args: unknown[]) => {
					if (faux.getPendingResponseCount() === 0) faux.appendResponses([care]);
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			}
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as Provider;
	const models = createModels();
	models.setProvider(scripted);
	return models;
}
