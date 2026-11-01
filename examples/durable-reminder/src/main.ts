// A durable reminder that survives a server restart. The first server schedules it and stops before it is due; a second
// server opens the same storage and the stored sleep wakes the task. No model is called.
import { mkdir, rm } from "node:fs/promises";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineTask } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { defineAgent } from "@gbot/sdk";
import { AgentHost } from "@gbot/server";

type Checkpoint = { phase: "wait" } | { phase: "deliver" };

const Reminder = defineTask<{ text: string; at: number }, Checkpoint, string>({
	name: "examples.reminder",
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
await mkdir(".data", { recursive: true });
await rm(path, { force: true });

// Server 1: schedule the reminder 1.5 s from now, then stop.
const first = await AgentHost.open({ agent, storage: await openNodeSqliteStorage(path), models });
const id = await first.startTask(Reminder, { text: "stand up and stretch", at: Date.now() + 1_500 });
await first.close();
console.log("scheduled; server 1 stopped");

// Server 2: open the same storage. Opening resumes the task, and its sleep fires on time.
const second = await AgentHost.open({ agent, storage: await openNodeSqliteStorage(path), models });
const settled = await second.waitForTask(id);
console.log(`server 2 finished the task: ${settled.state.outcome.status}`);
await second.close();
