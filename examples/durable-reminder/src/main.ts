// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A durable reminder that survives a server restart. The first server schedules it and stops before it is due; a second
// server opens the same storage and the stored sleep wakes the task. No model is called.
//
// To take your time between the two: `node src/main.ts --schedule 60` schedules a reminder 60 s from now and stops, and
// `node src/main.ts --wake` is server 2 alone. Before the reminder is due it waits; after, it fires at once, late.
import { mkdir, rm } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineTask, type TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { defineAgent } from "@gbot/sdk";
import { AgentHost } from "@gbot/server";

const REMINDER = "examples.reminder";
type Checkpoint = { phase: "wait" } | { phase: "deliver" };

const Reminder = defineTask<{ text: string; at: number }, Checkpoint, string>({
	name: REMINDER,
	version: 1,
	initial: () => ({ phase: "wait" }),
	phases: {
		// The sleep is stored; no process holds the task while it waits.
		wait: (task, runtime, context) => runtime.sleepUntil(task.input.at, { phase: "deliver" }, context),
		// A phase reruns from its top after a crash, so its side effects must be safe to repeat.
		deliver: async (task, runtime, context) => {
			console.log(`reminder: ${task.input.text}`);
			await runtime.commit(
				() => ({ status: "terminal", outcome: { status: "completed", result: task.input.text } }),
				context,
			);
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
const models = createModels();
models.setProvider(faux.provider);

const agent = defineAgent({ name: "reminders", model: { provider: "faux", modelId: "faux-1" }, tasks: [Reminder] });

const path = ".data/reminders.sqlite";
const flag = process.argv.indexOf("--schedule");
const scheduleOnly = flag !== -1;
const wakeOnly = process.argv.includes("--wake");
const time = (ms: number) => new Date(ms).toLocaleTimeString();

/** The reminders in a host's storage that have not fired yet: asleep, or woken and about to deliver. */
async function reminders(host: AgentHost) {
	const { tasks } = await host.harness.inspect(BACKGROUND_CONTEXT);
	return tasks.filter((task) => task.record.kind === REMINDER);
}

let ids: TaskId<string>[] = [];
if (!wakeOnly) {
	await mkdir(".data", { recursive: true });
	await rm(path, { force: true });

	// Server 1: schedule the reminder 1.5 s from now (or --schedule <seconds>), then stop.
	const at = Date.now() + (scheduleOnly ? Number(process.argv[flag + 1] ?? 60) * 1000 : 1_500);
	const first = await AgentHost.open({ agent, storage: await openNodeSqliteStorage(path), models });
	ids = [await first.startTask(Reminder, { text: "stand up and stretch", at })];
	// Let the task run its first phase, which commits the sleep, so the storage holds a sleeping task.
	while (!(await reminders(first)).some((task) => task.state.kind === "sleeping")) await setTimeout(10);
	await first.close();
	console.log(`scheduled for ${time(at)}; server 1 stopped`);
	if (scheduleOnly) {
		console.log(`no process holds the reminder now; --wake opens ${path} again`);
		process.exit(0);
	}
}

// Server 2: open the same storage. Opening resumes the task, and its sleep fires on time, or at once if it is overdue.
const second = await AgentHost.open({ agent, storage: await openNodeSqliteStorage(path), models });
if (wakeOnly) {
	const found = await reminders(second);
	for (const task of found) {
		const at = (task.record.input as { at: number }).at;
		const late = Date.now() - at;
		console.log(
			`server 2 found a reminder due at ${time(at)}: ${late > 0 ? `${Math.round(late / 1000)} s overdue` : "waiting"}`,
		);
	}
	if (found.length === 0) console.log("server 2 found no reminder waiting");
	ids = found.map((task) => task.record.id as TaskId<string>);
}
for (const id of ids) {
	const settled = await second.waitForTask(id);
	console.log(`server 2 finished the task: ${settled.state.outcome.status}`);
}
await second.close();
