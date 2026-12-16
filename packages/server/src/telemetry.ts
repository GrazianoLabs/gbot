// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Telemetry: one adapter for pi-telemetry's contracts that pi-durable, pi-ai and gbot record into. Spans go to an
// OpenTelemetry collector over OTLP/HTTP (JSON), such as Honeycomb, when one is configured. Metrics are aggregated in
// the process, served in Prometheus's text format at /metrics, and sent over OTLP too. Spans and metrics carry IDs and
// control metadata only, never messages, tool arguments or results. See "Telemetry" in docs/PROGRAMMERS_MANUAL.md.
import { randomBytes } from "node:crypto";
import type {
	AttributeValue,
	HistogramOptions,
	InstrumentOptions,
	SpanAttributes,
	SpanLink,
	SpanOptions,
	SpanStatus,
	TelemetryCarrier,
	TelemetryContext,
	TelemetryCounter,
	TelemetryHistogram,
	TelemetryMetrics,
	TelemetryPropagation,
	TelemetrySpan,
	TelemetryUpDownCounter,
} from "@earendil-works/pi-telemetry";

/** Where to send spans and metrics: an OTLP/HTTP endpoint, such as `honeycomb()`'s. */
export interface OtlpOptions {
	/** The collector's base URL; spans go to `<endpoint>/v1/traces` and metrics to `<endpoint>/v1/metrics`. */
	readonly endpoint: string;
	/** Headers for every request, such as an API key. */
	readonly headers?: Readonly<Record<string, string>>;
	/** Extra headers for metrics only, such as Honeycomb's dataset. */
	readonly metricsHeaders?: Readonly<Record<string, string>>;
}

/**
 * OTLP settings for [Honeycomb](https://www.honeycomb.io): its endpoint, the API key from `apiKey` or
 * `HONEYCOMB_API_KEY`, and the dataset metrics go to (default `gbot-metrics`). Traces go to the dataset named after
 * the service, `gbot`.
 */
export function honeycomb(
	options: { readonly apiKey?: string; readonly dataset?: string; readonly endpoint?: string } = {},
): OtlpOptions {
	const apiKey = options.apiKey ?? process.env.HONEYCOMB_API_KEY;
	if (!apiKey) throw new Error("honeycomb(): no API key; set HONEYCOMB_API_KEY");
	return {
		endpoint: options.endpoint ?? "https://api.honeycomb.io",
		headers: { "x-honeycomb-team": apiKey },
		metricsHeaders: { "x-honeycomb-dataset": options.dataset ?? "gbot-metrics" },
	};
}

export interface GbotTelemetryOptions {
	/** `service.name` of the spans and metrics; default `gbot`. */
	readonly serviceName?: string;
	/** Send spans and metrics here. Without it, spans are dropped and metrics stay local. */
	readonly otlp?: OtlpOptions;
	/** How often queued spans are sent; default 5 s. */
	readonly spanIntervalMs?: number;
	/** How often metrics are sent; default 60 s. */
	readonly metricIntervalMs?: number;
	/** Most spans kept while the collector is unreachable; older ones are dropped first. Default 10 000. */
	readonly maxQueuedSpans?: number;
	readonly onLog?: (line: string) => void;
	/** For tests. */
	readonly fetch?: typeof fetch;
}

/** One measurement, as `GbotTelemetry.onMeasure()` listeners hear it. */
export interface Measurement {
	readonly name: string;
	readonly value: number;
	readonly attributes: Readonly<Record<string, Scalar>>;
}

type Scalar = string | number | boolean;
type Kind = "counter" | "upDownCounter" | "histogram";

/** The default histogram buckets, in the instrument's unit (milliseconds for durations). */
const DEFAULT_BOUNDARIES = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 30_000, 60_000, 300_000];

/**
 * gbot's telemetry adapter. `forAgent(name)` gives the context to pass to that agent's Harness (`AgentHost.open({
 * telemetry })`): its spans and measurements carry `gbot.agent`. `prometheus()` renders the metrics for `/metrics`.
 */
export class GbotTelemetry {
	readonly serviceName: string;
	readonly root: TelemetryContext;
	private readonly options: GbotTelemetryOptions;
	private readonly series = new Map<string, Series>();
	private readonly listeners = new Set<(measurement: Measurement) => void>();
	private readonly queue: OtlpSpan[] = [];
	private readonly started = Date.now();
	private readonly timers: NodeJS.Timeout[] = [];
	private readonly agents = new Map<string, TelemetryContext>();
	private dropped = 0;
	private failing = false;
	private backoffUntil = 0;
	private backoffMs = 0;
	private sending: Promise<void> = Promise.resolve();
	private closed = false;

	constructor(options: GbotTelemetryOptions = {}) {
		this.options = options;
		this.serviceName = options.serviceName ?? "gbot";
		this.root = new Scope(this, undefined).context;
		if (options.otlp !== undefined) {
			const spans = setInterval(() => void this.flushSpans(), options.spanIntervalMs ?? 5_000);
			const metrics = setInterval(() => void this.flushMetrics(), options.metricIntervalMs ?? 60_000);
			spans.unref();
			metrics.unref();
			this.timers.push(spans, metrics);
		}
	}

	/** The context for one agent's Harness and gbot's own work for that agent. */
	forAgent(name: string): TelemetryContext {
		let context = this.agents.get(name);
		if (context === undefined) {
			context = new Scope(this, name).context;
			this.agents.set(name, context);
		}
		return context;
	}

	/** Hear every measurement, such as `pi.ai.cost`. Returns a function that stops listening. */
	onMeasure(listener: (measurement: Measurement) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Spans dropped because the collector was unreachable for too long. */
	get droppedSpans(): number {
		return this.dropped;
	}

	/** The metrics in Prometheus's text exposition format, cumulative since this process started. */
	prometheus(): string {
		const byName = new Map<string, Series[]>();
		for (const series of this.series.values()) {
			const list = byName.get(series.name) ?? [];
			list.push(series);
			byName.set(series.name, list);
		}
		const lines: string[] = [];
		for (const [name, list] of [...byName.entries()].sort(([a], [b]) => a.localeCompare(b))) {
			const first = list[0] as Series;
			const base = promName(name);
			const type = first.kind === "counter" ? "counter" : first.kind === "histogram" ? "histogram" : "gauge";
			const metric = first.kind === "counter" ? `${base}_total` : base;
			const help = [first.description, first.unit && `(${first.unit})`].filter(Boolean).join(" ");
			if (help) lines.push(`# HELP ${metric} ${help.replaceAll("\\", "\\\\").replaceAll("\n", "\\n")}`);
			lines.push(`# TYPE ${metric} ${type}`);
			for (const series of list) {
				if (series.kind !== "histogram") {
					lines.push(`${metric}${promLabels(series.attributes)} ${promNumber(series.sum)}`);
					continue;
				}
				let cumulative = 0;
				for (const [index, bound] of series.boundaries.entries()) {
					cumulative += series.buckets[index] ?? 0;
					lines.push(`${base}_bucket${promLabels(series.attributes, { le: promNumber(bound) })} ${cumulative}`);
				}
				lines.push(`${base}_bucket${promLabels(series.attributes, { le: "+Inf" })} ${series.count}`);
				lines.push(`${base}_sum${promLabels(series.attributes)} ${promNumber(series.sum)}`);
				lines.push(`${base}_count${promLabels(series.attributes)} ${series.count}`);
			}
		}
		return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
	}

	/** Send what is queued now. */
	async flush(): Promise<void> {
		await this.flushSpans(true);
		await this.flushMetrics();
	}

	/** Stop the timers and send what is left, waiting at most 5 s. */
	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		for (const timer of this.timers) clearInterval(timer);
		if (this.options.otlp === undefined) return;
		await Promise.race([this.flush(), new Promise((done) => setTimeout(done, 5_000).unref())]);
	}

	/** @internal A span ended. */
	ended(span: OtlpSpan): void {
		if (this.options.otlp === undefined || this.closed) return;
		this.queue.push(span);
		const max = this.options.maxQueuedSpans ?? 10_000;
		if (this.queue.length > max) {
			this.dropped += this.queue.length - max;
			this.queue.splice(0, this.queue.length - max);
		}
	}

	/** @internal Record one measurement. */
	measure(kind: Kind, name: string, options: HistogramOptions, value: number, attributes: SpanAttributes = {}): void {
		const scalars: Record<string, Scalar> = {};
		for (const [key, attribute] of Object.entries(attributes)) {
			if (attribute === undefined) continue;
			scalars[key] = Array.isArray(attribute) ? attribute.join(",") : (attribute as Scalar);
		}
		const key = `${kind}\u0000${name}\u0000${JSON.stringify(Object.entries(scalars).sort(([a], [b]) => a.localeCompare(b)))}`;
		let series = this.series.get(key);
		if (series === undefined) {
			const boundaries = kind === "histogram" ? [...(options.boundaries ?? DEFAULT_BOUNDARIES)] : [];
			series = {
				kind,
				name,
				unit: options.unit,
				description: options.description,
				attributes: scalars,
				sum: 0,
				count: 0,
				min: Number.POSITIVE_INFINITY,
				max: Number.NEGATIVE_INFINITY,
				boundaries,
				buckets: boundaries.map(() => 0),
			};
			this.series.set(key, series);
		}
		series.sum += value;
		series.count += 1;
		series.min = Math.min(series.min, value);
		series.max = Math.max(series.max, value);
		if (kind === "histogram") {
			const index = series.boundaries.findIndex((bound) => value <= bound);
			if (index >= 0) series.buckets[index] = (series.buckets[index] ?? 0) + 1;
		}
		for (const listener of this.listeners) {
			try {
				listener({ name, value, attributes: scalars });
			} catch {
				// A listener's failure is its own.
			}
		}
	}

	private resource() {
		return { attributes: otlpAttributes({ "service.name": this.serviceName }) };
	}

	private async flushSpans(force = false): Promise<void> {
		const otlp = this.options.otlp;
		if (otlp === undefined) return;
		const run = async () => {
			while (this.queue.length > 0) {
				if (!force && Date.now() < this.backoffUntil) return;
				const batch = this.queue.slice(0, 512);
				const body = {
					resourceSpans: [{ resource: this.resource(), scopeSpans: [{ scope: { name: "gbot" }, spans: batch }] }],
				};
				if (!(await this.post(`${otlp.endpoint}/v1/traces`, otlp.headers ?? {}, body))) return;
				this.queue.splice(0, batch.length);
			}
		};
		this.sending = this.sending.then(run, run);
		await this.sending;
	}

	private async flushMetrics(): Promise<void> {
		const otlp = this.options.otlp;
		if (otlp === undefined || this.series.size === 0) return;
		const now = `${BigInt(Date.now()) * 1_000_000n}`;
		const start = `${BigInt(this.started) * 1_000_000n}`;
		const byName = new Map<string, Series[]>();
		for (const series of this.series.values()) byName.set(series.name, [...(byName.get(series.name) ?? []), series]);
		const metrics = [...byName.values()].map((list) => {
			const first = list[0] as Series;
			const points = list.map((series) => ({
				attributes: otlpAttributes(series.attributes),
				startTimeUnixNano: start,
				timeUnixNano: now,
				...(series.kind === "histogram"
					? {
							count: String(series.count),
							sum: series.sum,
							min: series.min,
							max: series.max,
							bucketCounts: [...series.buckets, series.count - series.buckets.reduce((a, b) => a + b, 0)].map(
								String,
							),
							explicitBounds: series.boundaries,
						}
					: { asDouble: series.sum }),
			}));
			const data =
				first.kind === "histogram"
					? { histogram: { dataPoints: points, aggregationTemporality: 2 } }
					: { sum: { dataPoints: points, aggregationTemporality: 2, isMonotonic: first.kind === "counter" } };
			return { name: first.name, unit: first.unit ?? "", description: first.description ?? "", ...data };
		});
		const body = {
			resourceMetrics: [{ resource: this.resource(), scopeMetrics: [{ scope: { name: "gbot" }, metrics }] }],
		};
		await this.post(`${otlp.endpoint}/v1/metrics`, { ...otlp.headers, ...otlp.metricsHeaders }, body);
	}

	/** POST one OTLP request; false when it failed, after which sending backs off. */
	private async post(url: string, headers: Readonly<Record<string, string>>, body: unknown): Promise<boolean> {
		const log = this.options.onLog ?? (() => {});
		try {
			const response = await (this.options.fetch ?? fetch)(url, {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(15_000),
			});
			if (!response.ok) {
				const text = (await response.text().catch(() => "")).slice(0, 200);
				throw new Error(`${response.status} ${text}`.trim());
			}
			if (this.failing) log(`telemetry: ${new URL(url).host} reachable again`);
			this.failing = false;
			this.backoffMs = 0;
			this.backoffUntil = 0;
			return true;
		} catch (error) {
			if (!this.failing) log(`telemetry: sending to ${url} failed (${message(error)}); retrying with backoff`);
			this.failing = true;
			this.backoffMs = Math.min(Math.max(this.backoffMs * 2, 5_000), 300_000);
			this.backoffUntil = Date.now() + this.backoffMs;
			return false;
		}
	}
}

interface Series {
	readonly kind: Kind;
	readonly name: string;
	readonly unit?: string;
	readonly description?: string;
	readonly attributes: Readonly<Record<string, Scalar>>;
	sum: number;
	count: number;
	min: number;
	max: number;
	readonly boundaries: number[];
	readonly buckets: number[];
}

/** One span as OTLP/JSON writes it. */
interface OtlpSpan {
	readonly traceId: string;
	readonly spanId: string;
	readonly parentSpanId?: string;
	readonly name: string;
	readonly kind: 1;
	readonly startTimeUnixNano: string;
	readonly endTimeUnixNano: string;
	readonly attributes: OtlpKeyValue[];
	readonly events: { timeUnixNano: string; name: string; attributes: OtlpKeyValue[] }[];
	readonly links: { traceId: string; spanId: string; attributes: OtlpKeyValue[] }[];
	readonly status: { code: 1 | 2; message?: string };
}

interface OtlpKeyValue {
	readonly key: string;
	readonly value: OtlpValue;
}

type OtlpValue =
	| { stringValue: string }
	| { boolValue: boolean }
	| { intValue: string }
	| { doubleValue: number }
	| { arrayValue: { values: OtlpValue[] } };

/** The spans and metrics of one agent, or of gbot itself: what its contexts and spans share. */
class Scope {
	readonly telemetry: GbotTelemetry;
	readonly agent: string | undefined;
	readonly metrics: TelemetryMetrics;
	readonly propagation: TelemetryPropagation;
	readonly context: TelemetryContext;

	constructor(telemetry: GbotTelemetry, agent: string | undefined) {
		this.telemetry = telemetry;
		this.agent = agent;
		const tagged = (attributes: SpanAttributes | undefined): SpanAttributes =>
			agent === undefined ? (attributes ?? {}) : { ...attributes, "gbot.agent": agent };
		this.metrics = {
			counter: (name: string, options: InstrumentOptions = {}): TelemetryCounter => ({
				add: (value, attributes) => telemetry.measure("counter", name, options, value, tagged(attributes)),
			}),
			upDownCounter: (name: string, options: InstrumentOptions = {}): TelemetryUpDownCounter => ({
				add: (value, attributes) => telemetry.measure("upDownCounter", name, options, value, tagged(attributes)),
			}),
			histogram: (name: string, options: HistogramOptions = {}): TelemetryHistogram => ({
				record: (value, attributes) => telemetry.measure("histogram", name, options, value, tagged(attributes)),
			}),
		};
		this.propagation = {
			inject: (context) => {
				const ids = identity(context);
				return ids === undefined ? undefined : { traceparent: `00-${ids.traceId}-${ids.spanId}-01` };
			},
			extract: (carrier) => {
				const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(carrier?.traceparent ?? "");
				if (match === null) return this.context;
				return new RemoteParent(this, match[1] as string, match[2] as string);
			},
		};
		this.context = {
			metrics: this.metrics,
			propagation: this.propagation,
			startSpan: (options, callback) => run(this, undefined, options, callback),
		};
	}
}

const IDENTITY = Symbol("gbot.telemetry.identity");

interface Identity {
	readonly traceId: string;
	readonly spanId: string;
}

function identity(context: TelemetryContext): Identity | undefined {
	return (context as { [IDENTITY]?: Identity })[IDENTITY];
}

/** A parent from another process, from a `traceparent` carrier. */
class RemoteParent implements TelemetryContext {
	readonly [IDENTITY]: Identity;
	private readonly scope: Scope;

	constructor(scope: Scope, traceId: string, spanId: string) {
		this.scope = scope;
		this[IDENTITY] = { traceId, spanId };
	}

	get metrics(): TelemetryMetrics {
		return this.scope.metrics;
	}

	get propagation(): TelemetryPropagation {
		return this.scope.propagation;
	}

	startSpan<T>(options: SpanOptions, callback: (span: TelemetrySpan) => T | Promise<T>): Promise<T> {
		return run(this.scope, this[IDENTITY], options, callback);
	}
}

class Span implements TelemetrySpan {
	readonly [IDENTITY]: Identity;
	private readonly scope: Scope;
	private readonly parentSpanId: string | undefined;
	private readonly name: string;
	private readonly startMs: number;
	private readonly startClock: number;
	private readonly attributes: Record<string, AttributeValue> = {};
	private readonly events: OtlpSpan["events"] = [];
	private readonly links: OtlpSpan["links"] = [];
	private status: SpanStatus | undefined;
	private settled = false;
	/** Started from a span that had already settled: it runs its callback and records nothing. */
	private readonly inert: boolean;

	constructor(scope: Scope, parent: Identity | undefined, options: SpanOptions, inert: boolean) {
		this.scope = scope;
		this.inert = inert;
		this[IDENTITY] = {
			traceId: parent?.traceId ?? randomBytes(16).toString("hex"),
			spanId: randomBytes(8).toString("hex"),
		};
		this.parentSpanId = parent?.spanId;
		this.name = options.name;
		this.startMs = Date.now();
		this.startClock = performance.now();
		if (scope.agent !== undefined) this.attributes["gbot.agent"] = scope.agent;
		this.setAttributes(options.attributes ?? {});
		for (const link of options.links ?? []) this.addLink(link);
	}

	get metrics(): TelemetryMetrics {
		return this.scope.metrics;
	}

	get propagation(): TelemetryPropagation {
		return this.scope.propagation;
	}

	startSpan<T>(options: SpanOptions, callback: (span: TelemetrySpan) => T | Promise<T>): Promise<T> {
		return run(this.scope, this[IDENTITY], options, callback, this.settled || this.inert);
	}

	addLink(link: SpanLink): void {
		if (this.settled) return;
		const target = identity(link.context);
		if (target === undefined) return;
		this.links.push({ ...target, attributes: otlpAttributes(link.attributes ?? {}) });
	}

	addEvent(name: string, attributes: SpanAttributes = {}): void {
		if (this.settled) return;
		this.events.push({ timeUnixNano: nanos(this.nowMs()), name, attributes: otlpAttributes(attributes) });
	}

	setAttributes(attributes: SpanAttributes): void {
		if (this.settled) return;
		for (const [key, value] of Object.entries(attributes)) {
			if (value !== undefined) this.attributes[key] = Array.isArray(value) ? [...value] : value;
		}
	}

	setStatus(status: SpanStatus): void {
		if (this.settled) return;
		this.status = status;
	}

	/** @internal The callback threw: an error, unless a status was set. Only the error's name leaves the process. */
	fail(error: unknown): void {
		if (this.settled || this.status !== undefined) return;
		const name = error instanceof Error ? error.name : "Error";
		this.status = { status: "error", error: { name, message: "" } };
	}

	/** @internal */
	end(): void {
		if (this.settled) return;
		this.settled = true;
		if (this.inert) return;
		const status = this.status ?? { status: "ok" };
		this.scope.telemetry.ended({
			...this[IDENTITY],
			...(this.parentSpanId === undefined ? {} : { parentSpanId: this.parentSpanId }),
			name: this.name,
			kind: 1,
			startTimeUnixNano: nanos(this.startMs),
			endTimeUnixNano: nanos(this.nowMs()),
			attributes: otlpAttributes(this.attributes),
			events: this.events,
			links: this.links,
			status:
				status.status === "ok"
					? { code: 1 }
					: { code: 2, message: [status.error?.name, status.error?.message].filter(Boolean).join(": ") },
		});
	}

	private nowMs(): number {
		return this.startMs + (performance.now() - this.startClock);
	}
}

function run<T>(
	scope: Scope,
	parent: Identity | undefined,
	options: SpanOptions,
	callback: (span: TelemetrySpan) => T | Promise<T>,
	inert = false,
): Promise<T> {
	const span = new Span(scope, parent, options, inert);
	let result: T | Promise<T>;
	try {
		result = callback(span);
	} catch (error) {
		span.fail(error);
		span.end();
		return Promise.reject(error);
	}
	if (result !== null && typeof (result as { then?: unknown })?.then === "function") {
		return Promise.resolve(result).then(
			(value) => {
				span.end();
				return value;
			},
			(error: unknown) => {
				span.fail(error);
				span.end();
				throw error;
			},
		);
	}
	span.end();
	return Promise.resolve(result);
}

function nanos(ms: number): string {
	return (BigInt(Math.floor(ms)) * 1_000_000n + BigInt(Math.round((ms % 1) * 1_000_000))).toString();
}

function otlpAttributes(attributes: SpanAttributes): OtlpKeyValue[] {
	return Object.entries(attributes).flatMap(([key, value]) =>
		value === undefined ? [] : [{ key, value: otlpValue(value) }],
	);
}

function otlpValue(value: AttributeValue | Scalar): OtlpValue {
	if (Array.isArray(value)) return { arrayValue: { values: value.map((item) => otlpValue(item as Scalar)) } };
	if (typeof value === "boolean") return { boolValue: value };
	if (typeof value === "number") return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
	return { stringValue: String(value) };
}

function promName(name: string): string {
	const clean = name.replace(/[^a-zA-Z0-9_]/g, "_");
	return /^[a-zA-Z_]/.test(clean) ? clean : `_${clean}`;
}

function promLabels(attributes: Readonly<Record<string, Scalar>>, extra: Record<string, string> = {}): string {
	const all = {
		...Object.fromEntries(Object.entries(attributes).map(([k, v]) => [promName(k), String(v)])),
		...extra,
	};
	const parts = Object.entries(all).map(
		([key, value]) => `${key}="${value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"')}"`,
	);
	return parts.length === 0 ? "" : `{${parts.join(",")}}`;
}

function promNumber(value: number): string {
	if (value === Number.POSITIVE_INFINITY) return "+Inf";
	if (value === Number.NEGATIVE_INFINITY) return "-Inf";
	return String(value);
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export type { TelemetryCarrier, TelemetryContext };
