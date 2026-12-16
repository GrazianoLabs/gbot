// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import type { SpanAttributes, SpanStatus } from "@earendil-works/pi-telemetry";
import { createTelemetryAdapterConformance, type TelemetryAdapterFixture } from "@earendil-works/pi-telemetry/testing";
import { describe, expect, it } from "vitest";
import { GbotTelemetry, honeycomb } from "../src/telemetry.ts";

interface Posted {
	readonly url: string;
	readonly headers: Record<string, string>;
	readonly body: Record<string, unknown>;
}

/** A GbotTelemetry whose OTLP requests land in `posted`. */
function recording(options: { fail?: () => boolean } = {}) {
	const posted: Posted[] = [];
	const fetchStub = (async (url: string, init: RequestInit) => {
		if (options.fail?.()) return new Response("down", { status: 503 });
		posted.push({
			url,
			headers: init.headers as Record<string, string>,
			body: JSON.parse(String(init.body)) as Record<string, unknown>,
		});
		return new Response("{}", { status: 200 });
	}) as unknown as typeof fetch;
	const telemetry = new GbotTelemetry({
		otlp: { endpoint: "http://collector", headers: { "x-key": "k" }, metricsHeaders: { "x-dataset": "m" } },
		fetch: fetchStub,
		spanIntervalMs: 3_600_000,
		metricIntervalMs: 3_600_000,
	});
	return { telemetry, posted };
}

type OtlpValue = Record<string, unknown>;
interface OtlpSpanJson {
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	name: string;
	attributes: { key: string; value: OtlpValue }[];
	events: { name: string; attributes: { key: string; value: OtlpValue }[] }[];
	links: { traceId: string; spanId: string; attributes: { key: string; value: OtlpValue }[] }[];
	status: { code: number; message?: string };
	startTimeUnixNano: string;
}

function decode(value: OtlpValue): unknown {
	if ("stringValue" in value) return value.stringValue;
	if ("boolValue" in value) return value.boolValue;
	if ("intValue" in value) return Number(value.intValue);
	if ("doubleValue" in value) return value.doubleValue;
	const values = (value.arrayValue as { values: OtlpValue[] }).values;
	return values.map(decode);
}

function attributes(list: { key: string; value: OtlpValue }[]): SpanAttributes {
	return Object.fromEntries(list.map(({ key, value }) => [key, decode(value)])) as SpanAttributes;
}

function spansOf(posted: readonly Posted[]): OtlpSpanJson[] {
	return posted
		.filter((post) => post.url.endsWith("/v1/traces"))
		.flatMap((post) =>
			(post.body.resourceSpans as { scopeSpans: { spans: OtlpSpanJson[] }[] }[]).flatMap((resource) =>
				resource.scopeSpans.flatMap((scope) => scope.spans),
			),
		);
}

const conformance = createTelemetryAdapterConformance(async () => {
	const { telemetry, posted } = recording();
	const fixture: TelemetryAdapterFixture = {
		context: telemetry.root,
		propagation: telemetry.root.propagation,
		getSpans: async () => {
			await telemetry.flush();
			const spans = spansOf(posted);
			const ids = new Map<string, number>();
			const order = [...spans].sort((a, b) => a.startTimeUnixNano.localeCompare(b.startTimeUnixNano));
			for (const span of order) ids.set(span.spanId, ids.size + 1);
			return order.map((span) => {
				const [name = "", ...rest] = (span.status.message ?? "").split(": ");
				const status: SpanStatus =
					span.status.code === 2
						? span.status.message
							? { status: "error", error: { name, message: rest.join(": ") } }
							: { status: "error" }
						: { status: "ok" };
				return {
					id: ids.get(span.spanId) as number,
					parentId: span.parentSpanId === undefined ? null : (ids.get(span.parentSpanId) ?? null),
					context: { traceparent: `00-${span.traceId}-${span.spanId}-01` },
					parentContext:
						span.parentSpanId === undefined
							? null
							: { traceparent: `00-${span.traceId}-${span.parentSpanId}-01` },
					links: span.links.map((link) => ({
						context: { traceparent: `00-${link.traceId}-${link.spanId}-01` },
						attributes: attributes(link.attributes),
					})),
					name: span.name,
					attributes: attributes(span.attributes),
					events: span.events.map((event) => ({ name: event.name, attributes: attributes(event.attributes) })),
					status,
					settled: true,
					endSequence: spans.indexOf(span) + 1,
				};
			});
		},
		async [Symbol.asyncDispose]() {
			await telemetry.close();
		},
	};
	return fixture;
});

for (const group of new Set(conformance.map((testCase) => testCase.group))) {
	describe(`conformance: ${group}`, () => {
		for (const testCase of conformance.filter((candidate) => candidate.group === group)) {
			it(testCase.name, () => testCase.run());
		}
	});
}

describe("GbotTelemetry", () => {
	it("tags an agent's spans and measurements, and serves them as Prometheus text", async () => {
		const { telemetry, posted } = recording();
		const agent = telemetry.forAgent("mail");
		await agent.startSpan({ name: "work" }, async (span) => {
			span.metrics?.counter("pi.ai.cost", { unit: "USD" }).add(0.25, { model: "m" });
			span.metrics?.histogram("gbot.computer.start.duration", { unit: "ms" }).record(1200, { mode: "cold" });
		});
		await telemetry.flush();
		const [span] = spansOf(posted);
		expect(attributes(span?.attributes ?? [])).toEqual({ "gbot.agent": "mail" });
		const text = telemetry.prometheus();
		expect(text).toContain("# TYPE pi_ai_cost_total counter");
		expect(text).toContain('pi_ai_cost_total{model="m",gbot_agent="mail"} 0.25');
		expect(text).toContain('gbot_computer_start_duration_bucket{mode="cold",gbot_agent="mail",le="2500"} 1');
		expect(text).toContain('gbot_computer_start_duration_count{mode="cold",gbot_agent="mail"} 1');
		const metrics = posted.find((post) => post.url === "http://collector/v1/metrics");
		expect(metrics?.headers).toMatchObject({ "x-key": "k", "x-dataset": "m" });
		await telemetry.close();
	});

	it("keeps spans while the collector is down and sends them once it is back", async () => {
		let down = true;
		const lines: string[] = [];
		const { telemetry, posted } = recording({ fail: () => down });
		(telemetry as unknown as { options: { onLog: (line: string) => void } }).options.onLog = (line) =>
			lines.push(line);
		await telemetry.root.startSpan({ name: "one" }, () => {});
		await telemetry.flush();
		expect(spansOf(posted)).toHaveLength(0);
		expect(lines[0]).toMatch(/sending to http:\/\/collector\/v1\/traces failed \(503 down\)/);
		down = false;
		await telemetry.flush();
		expect(spansOf(posted).map((span) => span.name)).toEqual(["one"]);
		expect(lines[1]).toMatch(/reachable again/);
		await telemetry.close();
	});

	it("records only an error's name, never its message", async () => {
		const { telemetry, posted } = recording();
		await telemetry.root.startSpan({ name: "x" }, () => Promise.reject(new TypeError("secret text"))).catch(() => {});
		await telemetry.flush();
		expect(spansOf(posted)[0]?.status).toEqual({ code: 2, message: "TypeError" });
		await telemetry.close();
	});

	it("honeycomb() needs an API key", () => {
		expect(honeycomb({ apiKey: "abc" })).toEqual({
			endpoint: "https://api.honeycomb.io",
			headers: { "x-honeycomb-team": "abc" },
			metricsHeaders: { "x-honeycomb-dataset": "gbot-metrics" },
		});
		const saved = process.env.HONEYCOMB_API_KEY;
		delete process.env.HONEYCOMB_API_KEY;
		expect(() => honeycomb()).toThrow(/HONEYCOMB_API_KEY/);
		if (saved !== undefined) process.env.HONEYCOMB_API_KEY = saved;
	});
});
