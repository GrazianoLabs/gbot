// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dayOf, type Gbot, GbotTelemetry, overBudget, resolveConfig, startGbot } from "../src/index.ts";

const TOKEN = "test-token-0123456789";
const agent = defineAgent({ name: "spender", model: { provider: "faux", modelId: "pricey" } });

/** A faux model. It reports tokens but no cost, so the tests record costs as pi-ai would for a priced model. */
function priceyModels() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "pricey" }] });
	faux.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage("ok")));
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

describe("usage and budget", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-usage-"));
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		await rm(dir, { recursive: true, force: true });
	});

	async function start(dailyUsd?: number) {
		const config = resolveConfig(
			{
				agent,
				storage: dir,
				http: { listen: "127.0.0.1:0", token: TOKEN },
				router: { batchMs: 0 },
				memory: false,
				compaction: false,
				...(dailyUsd === undefined ? {} : { budget: { dailyUsd } }),
			},
			dir,
		);
		gbot = await startGbot(config, { models: priceyModels(), storage: new MemoryStorage() });
		return gbot;
	}

	/** What pi-ai records after a priced model request. */
	function spend(usd: number, telemetry = gbot?.telemetry) {
		telemetry?.forAgent("spender").metrics?.counter("pi.ai.cost").add(usd, { provider: "faux", model: "pricey" });
	}

	const api = (path: string, init: RequestInit = {}) =>
		fetch(`${gbot?.api.url}${path}`, {
			...init,
			headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
		});

	it("records what each model request costs, per day and model, and serves it and /metrics", async () => {
		await start();
		const answer = await api("/v1/messages", { method: "POST", body: JSON.stringify({ text: "hi", wait: true }) });
		expect(await answer.json()).toMatchObject({ status: "done", text: "ok" });
		spend(0.25);
		const usage = (await (await api("/v1/usage?days=2")).json()) as {
			budget: null;
			days: {
				day: string;
				usd: number;
				requests: number;
				tokens: { input: number; output: number; cacheWrite: number };
				models: Record<string, number>;
			}[];
		};
		expect(usage.budget).toBeNull();
		expect(usage.days).toHaveLength(2);
		const today = usage.days[0];
		expect(today?.day).toBe(dayOf(Date.now()));
		expect(today?.requests).toBe(2);
		// pi-durable 1.7 sends a session ID, so the faux model counts the prompt as cache writes, not plain input.
		expect((today?.tokens.input ?? 0) + (today?.tokens.cacheWrite ?? 0)).toBeGreaterThan(0);
		expect(today?.tokens.output).toBeGreaterThan(0);
		expect(today?.usd).toBe(0.25);
		expect(today?.models).toEqual({ pricey: 0.25 });
		expect(usage.days[1]?.usd).toBe(0);

		const metrics = await (await api("/metrics")).text();
		expect(metrics).toMatch(/^pi_ai_cost_total\{provider="faux",model="pricey",gbot_agent="spender"\} \d/m);
		expect(metrics).toContain('gbot_http_requests_total{route="/v1/messages",status="200"} 1');
		expect((await fetch(`${gbot?.api.url}/metrics`)).status).toBe(401);
		expect((await api("/v1/usage?days=0")).status).toBe(400);
	});

	it("stops background work once the daily budget is used up, and still answers the owner", async () => {
		const server = await start(1);
		const first = server.router.accept({ channel: "test", text: "background job", priority: "background" });
		expect(await server.router.wait(first)).toMatchObject({ status: "done" });
		expect(server.usage.over).toBe(false);
		spend(1.5);
		await server.usage.flush();
		expect(server.usage.over).toBe(true);

		const refused = server.router.accept({ channel: "test", text: "another job", priority: "background" });
		expect(await server.router.wait(refused)).toEqual({
			id: refused,
			status: "unanswered",
			reason: "the agent's daily budget is used up; it takes background work tomorrow",
		});
		const owner = server.router.accept({ channel: "test", text: "are you there?" });
		expect(await server.router.wait(owner)).toMatchObject({ status: "done", text: "ok" });
		const report = (await (await api("/v1/usage?days=1")).json()) as { budget: unknown };
		expect(report.budget).toEqual({ dailyUsd: 1, over: true });
	});

	it("keeps the totals in the agent's storage across a restart", async () => {
		const config = resolveConfig(
			{ agent, storage: dir, http: { listen: "127.0.0.1:0", token: TOKEN }, memory: false, compaction: false },
			dir,
		);
		const telemetry = new GbotTelemetry();
		gbot = await startGbot(config, { models: priceyModels(), telemetry });
		await gbot.host.ask("hi");
		spend(0.5, telemetry);
		expect((await gbot.usage.days(1))[0]).toMatchObject({ usd: 0.5, requests: 2 });
		await gbot.close();
		gbot = await startGbot(config, { models: priceyModels(), telemetry });
		expect((await gbot.usage.days(1))[0]).toMatchObject({ usd: 0.5, requests: 2 });
		await telemetry.close();
	});

	it("over budget means the day the budget was used up, in the server's time zone", () => {
		const now = Date.now();
		expect(overBudget({ overOn: dayOf(now) }, now)).toBe(true);
		expect(overBudget({ overOn: dayOf(now - 2 * 86_400_000) }, now)).toBe(false);
		expect(overBudget(undefined, now)).toBe(false);
	});
});
