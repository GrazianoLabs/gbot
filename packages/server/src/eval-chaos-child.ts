// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The process a durability eval kills: it hosts one sample's agent on the sample's storage and sends the case's
// messages, and SIGKILLs itself right after its n-th event (a storage commit or a recorded side effect). Run by
// `runChaos()`; the argument is the JSON of a `ChaosChild`.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import type { ModelRef, Storage } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { AgentHost } from "./agent-host.ts";
import { caseInputs, type Suite } from "./eval.ts";
import { effectHooks, LEDGER_ENV } from "./eval-effects.ts";
import { anthropicModels, openSqlite } from "./serve.ts";

export interface ChaosChild {
	readonly module: string;
	readonly case: string;
	/** The sample's directory: `agent.sqlite`, `work/`, `effects.log`. */
	readonly dir: string;
	/** Kill after this many events; 0 runs to the end. */
	readonly killAt: number;
	readonly faux: boolean;
	readonly model?: ModelRef;
}

const job = JSON.parse(process.argv[2] ?? "{}") as ChaosChild;
const module = (await import(pathToFileURL(job.module).href)) as {
	default?: Suite;
	suite?: Suite;
	fauxModels?: () => { models: Models; model?: ModelRef };
};
const suite = module.default ?? module.suite;
const item = suite?.cases.find((entry) => entry.id === job.case);
if (suite === undefined || item === undefined) throw new Error(`no case ${job.case} in ${job.module}`);

let events = 0;
const event = () => {
	events += 1;
	if (job.killAt > 0 && events >= job.killAt) {
		process.stdout.write("KILLED\n");
		process.kill(process.pid, "SIGKILL");
	}
};
effectHooks.afterEffect = event;
process.env[LEDGER_ENV] = join(job.dir, "effects.log");

const chosen = job.faux
	? (module.fauxModels?.() ?? { models: anthropicModels() })
	: { models: anthropicModels(), ...(job.model === undefined ? {} : { model: job.model }) };
const model = job.model ?? chosen.model;
const agent = Object.freeze({ ...suite.agent, ...(model === undefined ? {} : { model }) });

const storage = await openSqlite(join(job.dir, "agent.sqlite"));
const counted: Storage = new Proxy(storage, {
	get(target, key) {
		const value = Reflect.get(target, key);
		if (key === "commit") {
			return async (...args: Parameters<Storage["commit"]>) => {
				const seq = await (value as Storage["commit"]).apply(target, args);
				event();
				return seq;
			};
		}
		return typeof value === "function" ? value.bind(target) : value;
	},
});
const host = await AgentHost.open({
	agent,
	storage: counted,
	models: chosen.models,
	env: async () => new NodeExecutionEnv({ cwd: join(job.dir, "work") }),
	extensions: suite.extensions,
});
// The same request IDs every time, so a message admitted before a kill is not sent again.
for (const [index, text] of caseInputs(item).entries()) {
	await host.ask(text, { requestId: `eval-input-${index}` }, BACKGROUND_CONTEXT);
}
await host.close();
process.stdout.write(`EVENTS ${events}\n`);
