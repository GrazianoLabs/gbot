// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Approval gates end to end, offline. The owner asks for two posts over the HTTP API. Each publish_post call waits
// for the owner: the first request goes to Telegram (this program plays the Bot API) and the owner taps Approve; the
// second the owner denies through the API. Then the owner asks for a two-part series, so two requests wait at once:
// "always allow" on the first approves both, later posts run without asking, and revoking it makes the tool ask again.
// The agent is the example's own, with a scripted model unless ANTHROPIC_API_KEY is set.
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type ApprovalRequest, resolveConfig, startGbot } from "@gbot/server";
import agent, { published } from "./agent.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const owner = 1001;
const secret = "example-telegram-secret-0123";
const token = "example-api-token-0123456789";

// The fake Bot API: keep the request the bot sends, and print the calls.
let asked: { text: string; buttons: string[] } | undefined;
const telegram = createServer((request, response) => {
	let body = "";
	request.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	request.on("end", () => {
		const method = (request.url ?? "").split("/").pop();
		const call = JSON.parse(body) as {
			text?: string;
			reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] };
		};
		if (method === "sendMessage" && call.reply_markup !== undefined) {
			asked = {
				text: call.text ?? "",
				buttons: call.reply_markup.inline_keyboard.flat().map((b) => b.callback_data),
			};
			console.log(`telegram: the owner gets\n${indent(call.text ?? "")}`);
			console.log(
				`telegram: with buttons ${call.reply_markup.inline_keyboard
					.flat()
					.map((b) => b.text)
					.join(" | ")}`,
			);
		} else if (method === "answerCallbackQuery") console.log(`telegram: the tap shows "${call.text}"`);
		response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true,"result":true}');
	});
});
await new Promise<void>((done) => telegram.listen(0, "127.0.0.1", done));

// Offline, a model that writes and publishes one post per message, then reports the tool's result.
function scripted() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const post = (title: string) =>
		fauxAssistantMessage(
			fauxToolCall("publish_post", {
				title,
				body: `${title}: a short post.`,
				approval_reason: "You asked me for this post.",
			}),
			{ stopReason: "toolUse" },
		);
	const report = (context: { messages: readonly unknown[] }) => {
		const last = context.messages.at(-1) as { content?: { text?: string }[] };
		return fauxAssistantMessage(last.content?.map((block) => block.text ?? "").join("") ?? "");
	};
	const series = fauxAssistantMessage(
		["Series, part 1", "Series, part 2"].map((title, index) =>
			fauxToolCall(
				"publish_post",
				{ title, body: `${title}: a short post.`, approval_reason: "You asked for a two-part series." },
				{ id: `series-${index}` },
			),
		),
		{ stopReason: "toolUse" },
	);
	faux.setResponses([
		post("Hello, readers"),
		report,
		post("Second thoughts"),
		report,
		series,
		() => fauxAssistantMessage("Both parts are published."),
		post("A third part"),
		report,
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

const storage = await mkdtemp(join(tmpdir(), "gbot-approval-"));
const gbot = await startGbot(
	resolveConfig({
		agent,
		...(live
			? { model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" } }
			: { model: { provider: "faux", modelId: "faux-1" } }),
		storage,
		http: { listen: "127.0.0.1:0", token },
		router: { batchMs: 0 },
		telegram: { botToken: "123456:fake-token", owners: [owner], webhookSecret: secret },
	}),
	{
		...(live ? {} : { models: scripted() }),
		telegram: { apiBase: `http://127.0.0.1:${(telegram.address() as AddressInfo).port}` },
	},
);

const api = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
	fetch(`${gbot.api.url}${path}`, {
		method,
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	}).then((response) => response.json());

async function nextRequest(): Promise<ApprovalRequest> {
	const deadline = Date.now() + 120_000;
	while (Date.now() < deadline) {
		const { approvals } = (await api("/v1/approvals")) as { approvals: ApprovalRequest[] };
		const pending = approvals.find((request) => request.status === "pending");
		if (pending !== undefined) return pending;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error("no approval request came");
}

try {
	// 1. Approved with a tap on Telegram.
	const first = (await api("/v1/messages", { text: "Write a short hello post for my blog and publish it." })) as {
		id: string;
	};
	const request = await nextRequest();
	console.log(`request ${request.code}: ${request.tool}, ${request.status}; published so far: ${published.length}`);
	while (asked === undefined) await new Promise((resolve) => setTimeout(resolve, 20));
	const tap = await fetch(`${gbot.api.url}/v1/telegram/webhook`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
		body: JSON.stringify({
			update_id: 1,
			callback_query: {
				id: "tap-1",
				from: { id: owner },
				data: asked.buttons[0],
				message: { message_id: 5, chat: { id: owner }, text: asked.text },
			},
		}),
	});
	console.log(`webhook ${tap.status}: the owner tapped Approve`);
	const answer = (await api(`/v1/messages/${encodeURIComponent(first.id)}?wait=true`)) as { text: string };
	console.log(`agent: ${answer.text}`);
	console.log(`published: ${published.map((post) => JSON.stringify(post.title)).join(", ")}`);

	// 2. Denied through the API.
	const second = (await api("/v1/messages", { text: "Now write a post called Second thoughts and publish it." })) as {
		id: string;
	};
	const next = await nextRequest();
	const denied = (await api(`/v1/approvals/${next.code}`, { decision: "deny" })) as ApprovalRequest;
	console.log(`request ${next.code}: ${denied.status} by ${denied.decidedBy}`);
	const refused = (await api(`/v1/messages/${encodeURIComponent(second.id)}?wait=true`)) as { text: string };
	console.log(`agent: ${refused.text}`);
	console.log(`posts published: ${published.length}`);

	// 3. Two requests at once; "always allow" on the first approves both, and later calls run without asking.
	const third = (await api("/v1/messages", { text: "Write a two-part series and publish both parts." })) as {
		id: string;
	};
	const part = await nextRequest();
	await new Promise((resolve) => setTimeout(resolve, live ? 0 : 200));
	const always = (await api(`/v1/approvals/${part.code}`, { decision: "always" })) as ApprovalRequest & {
		also?: string[];
	};
	console.log(
		`request ${part.code}: ${always.status}, always: ${always.always}; also approved: ${always.also?.length ?? 0}`,
	);
	await api(`/v1/messages/${encodeURIComponent(third.id)}?wait=true`);
	const fourth = (await api("/v1/messages", { text: "Publish a third part too." })) as { id: string };
	await api(`/v1/messages/${encodeURIComponent(fourth.id)}?wait=true`);
	const { approvals, alwaysAllowed } = (await api("/v1/approvals")) as {
		approvals: ApprovalRequest[];
		alwaysAllowed: { tool: string }[];
	};
	console.log(`always allowed: ${alwaysAllowed.map((rule) => rule.tool).join(", ")}`);
	console.log(`ran without asking: ${approvals.filter((request) => request.decidedBy === "always").length}`);
	console.log(`posts published: ${published.length}`);
	const revoked = (await api("/v1/approvals/always/publish_post", undefined, "DELETE")) as { revoked: string[] };
	console.log(`revoked: ${revoked.revoked.join(", ")}; publish_post asks again`);
} finally {
	await gbot.close();
	telegram.close();
	await rm(storage, { recursive: true, force: true });
}

function indent(text: string): string {
	return text
		.split("\n")
		.map((line) => `  | ${line}`)
		.join("\n");
}
