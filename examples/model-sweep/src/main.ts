// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Comparing a fine-tuned model with the model it started from, and with Claude, on several suites at once.
// `runSweep()` runs two suites on three models, two samples each, writes one report, and gates the fine-tuned model:
// it must not fall behind the base model by more than 5% on any suite. `gbot eval sweep <suite>... --variants
// local/qwen3.5-9b,local/qwen3.5-9b-gbot,claude-haiku-5-5 --gate local/qwen3.5-9b:local/qwen3.5-9b-gbot` does the same
// from the command line, and exits 1 when the gate fails; `--before-variant 'training/round.sh serve-variant {variant}
// --yes'` serves each local model in turn on a GPU that holds one at a time.
//
// Offline the three models are scripted: the base model gets one question of each suite wrong, the fine-tuned one and
// Claude get them right. Set GBOT_COMPAT_URL to sweep a real OpenAI-compatible server (llama.cpp), serving the models
// GBOT_COMPAT_BASE and GBOT_COMPAT_TUNED, and ANTHROPIC_API_KEY for Claude Haiku 5.5.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { gbotModels, runSweep } from "@gbot/server";
import { hours, sums } from "./suites.ts";

const server = process.env.GBOT_COMPAT_URL;
const base = process.env.GBOT_COMPAT_BASE ?? "qwen3.5-9b";
const tuned = process.env.GBOT_COMPAT_TUNED ?? "qwen3.5-9b-gbot";
const variants = [`local/${base}`, `local/${tuned}`, "claude-haiku-5-5"];

function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (part?.type === "text" ? part.text : "")).join("");
}

const RIGHT: Record<string, string> = {
	Sunday: "On Sunday we open at 10:00.",
	Monday: "On Monday we close at 20:00.",
	"17 + 25": "42",
	"6 * 7": "42",
};
const WRONG: Record<string, string> = { Monday: "On Monday we close at 18:00.", "6 * 7": "36" };

/** A scripted model: right on every question, unless `wrong` has an answer for it. */
function scripted(provider: string, ids: readonly string[], wrong: Record<string, string> = {}) {
	const faux = fauxProvider({ provider, models: ids.map((id) => ({ id })) });
	const step = (context: Context) => {
		const asked = text(context.messages.at(-1)?.content);
		const key = Object.keys(RIGHT).find((word) => asked.includes(word)) as string;
		return fauxAssistantMessage(wrong[key] ?? RIGHT[key] ?? "?");
	};
	return new Proxy(faux.provider, {
		get(target, key) {
			const value = Reflect.get(target, key);
			if (key === "stream" || key === "streamSimple") {
				return (...args: unknown[]) => {
					if (faux.getPendingResponseCount() === 0) faux.appendResponses([step]);
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			}
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

async function sweepModels(): Promise<Models> {
	if (server !== undefined) {
		return gbotModels({
			providers: { local: { baseUrl: server, models: [{ id: base }, { id: tuned }] } },
			refs: variants.map((name) =>
				name.startsWith("local/")
					? { provider: "local", modelId: name.slice(6) }
					: { provider: "anthropic", modelId: name },
			),
		});
	}
	// Offline the base and the fine-tuned model are two faux providers, as two servers would be.
	const models = createModels();
	const local = fauxProvider({ provider: "local", models: [{ id: base }, { id: tuned }] }).provider;
	const baseModel = scripted("local", [base], WRONG);
	const tunedModel = scripted("local", [tuned]);
	models.setProvider(
		new Proxy(local, {
			get(target, key) {
				if (key === "stream" || key === "streamSimple") {
					return (model: { id: string }, ...rest: unknown[]) =>
						(Reflect.get(model.id === base ? baseModel : tunedModel, key) as (...a: unknown[]) => unknown)(
							model,
							...rest,
						);
				}
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}),
	);
	models.setProvider(scripted("anthropic", ["claude-haiku-5-5"]));
	return models;
}

const out = await mkdtemp(join(tmpdir(), "gbot-sweep-"));
try {
	const sweep = await runSweep([hours, sums], variants, {
		models: await sweepModels(),
		k: 2,
		concurrency: 2,
		outDir: out,
		gate: { baseline: `local/${base}`, candidate: `local/${tuned}` },
		// A 16 GB card serves one 9B model at a time; this is where `training/round.sh serve-variant` would swap it.
		beforeVariant: (name) => console.log(`before ${name}: serve it`),
	});
	console.log(sweep.report.trimEnd());
	console.log(`\ngate ${sweep.ok ? "passed" : "failed"}; sweep.md written: ${sweep.dir?.startsWith(out)}`);
} finally {
	await rm(out, { recursive: true, force: true });
}
