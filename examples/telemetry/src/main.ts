// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Telemetry, cost and the daily budget, offline. The program plays an OTLP collector (what Honeycomb receives) and
// prints the spans gbot sends it, reads Prometheus metrics from GET /metrics and the agent's spending from
// GET /v1/usage, and shows the budget stopping background work while the owner still gets answers.
// The echo model costs nothing, so offline the program records the spend a real model would report; with
// ANTHROPIC_API_KEY set it uses Claude and its real cost.
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineAgent } from "@gbot/sdk";
import { echoModels, GbotTelemetry, resolveConfig, startGbot } from "@gbot/server";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const token = "example-api-token-0123456789";

// The collector: OTLP/HTTP JSON on /v1/traces and /v1/metrics.
const spans: string[] = [];
const metricNames = new Set<string>();
const collector = createServer((request, response) => {
	let body = "";
	request.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	request.on("end", () => {
		const json = JSON.parse(body);
		if (request.url === "/v1/traces") {
			for (const resource of json.resourceSpans ?? [])
				for (const scope of resource.scopeSpans ?? []) for (const span of scope.spans ?? []) spans.push(span.name);
		} else if (request.url === "/v1/metrics") {
			for (const resource of json.resourceMetrics ?? [])
				for (const scope of resource.scopeMetrics ?? [])
					for (const metric of scope.metrics ?? []) metricNames.add(metric.name);
		}
		response.writeHead(200, { "content-type": "application/json" }).end("{}");
	});
});
await new Promise<void>((done) => collector.listen(0, "127.0.0.1", done));
const endpoint = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;

// In a gbot.config.ts this is `telemetry: { otlp: honeycomb() }`; here the program owns it to flush it on demand.
const telemetry = new GbotTelemetry({ otlp: { endpoint }, onLog: (line) => console.log(line) });
const storage = await mkdtemp(join(tmpdir(), "gbot-telemetry-"));
const echo = echoModels();
const model = live ? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" } : echo.model;
const agent = defineAgent({ name: "assistant", model, instructions: "Answer in one short sentence." });
const gbot = await startGbot(
	resolveConfig({
		storage,
		http: { listen: "127.0.0.1:0", token },
		agent,
		model,
		router: { batchMs: 0 },
		budget: { dailyUsd: 0.05 },
	}),
	{ ...(live ? {} : { models: echo.models }), telemetry, onLog: (line) => console.log(line) },
);

const api = async (path: string, body?: unknown) => {
	const response = await fetch(`${gbot.api.url}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await response.text();
	return { status: response.status, text, json: () => JSON.parse(text) };
};

const assistant = gbot.agents[0];
if (assistant === undefined) throw new Error("no agent");
const background = async (text: string) => {
	const id = assistant.router.accept({ channel: "example", text, priority: "background" });
	return await assistant.router.wait(id);
};

try {
	const answer = (await api("/v1/messages", { text: "What is telemetry?", wait: true })).json();
	console.log(`owner: ${JSON.stringify(answer.text)}`);
	console.log(`background: ${(await background("Tidy up the notes."))?.status}`);

	// Offline, report what three requests to a real model would have cost: 2 cents each.
	if (!live) {
		const cost = telemetry.forAgent("assistant").metrics?.counter("pi.ai.cost", { unit: "USD" });
		for (let i = 0; i < 3; i++) cost?.add(0.02, { provider: "anthropic", model: "claude-haiku-5-5" });
	}

	const usage = (await api("/v1/usage?days=1")).json();
	const today = usage.days[0];
	console.log(`budget: $${usage.budget.dailyUsd} a day, over: ${usage.budget.over}`);
	console.log(`today: $${today.usd} over ${today.requests} requests, ${JSON.stringify(today.models)}`);

	const refused = await background("Tidy up the notes again.");
	console.log(`background: ${refused?.status} (${refused?.status === "unanswered" ? refused.reason : ""})`);
	const again = (await api("/v1/messages", { text: "Are you still there?", wait: true })).json();
	console.log(`owner: ${JSON.stringify(again.text)}`);

	const metrics = await api("/metrics");
	console.log(`GET /metrics: ${metrics.status}`);
	for (const line of metrics.text.split("\n")) {
		if (/^(gbot_http_requests_total|pi_ai_cost_total)\{/.test(line)) console.log(`  ${line}`);
	}

	await telemetry.flush();
	const names = [...new Set(spans)].sort();
	console.log(`collector: ${spans.length} spans (${names.join(", ")})`);
	console.log(`collector: metrics include pi.ai.cost: ${metricNames.has("pi.ai.cost")}`);
} finally {
	await gbot.close();
	await telemetry.close();
	collector.close();
	await rm(storage, { recursive: true, force: true });
}
