import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const root = join(import.meta.dirname, "..", "examples");

async function example(name: string): Promise<string> {
	const env: NodeJS.ProcessEnv = { ...process.env, NODE_NO_WARNINGS: "1" };
	delete env.ANTHROPIC_API_KEY; // always the faux model in tests
	const { stdout } = await run(process.execPath, ["src/main.ts"], { cwd: join(root, name), env, timeout: 30_000 });
	return stdout;
}

describe("examples", () => {
	it("hello-agent answers", async () => {
		expect(await example("hello-agent")).toContain("Hello from a durable agent.");
	});

	it("custom-tool calls its tool and answers from the result", async () => {
		const out = await example("custom-tool");
		expect(out).toContain("tool add(2, 3)");
		expect(out).toContain("2 + 3 = 5");
	});

	it("durable-reminder fires after a server restart", async () => {
		const out = await example("durable-reminder");
		expect(out.indexOf("scheduled; server 1 stopped")).toBeLessThan(out.indexOf("reminder: stand up and stretch"));
		expect(out).toContain("server 2 finished the task: completed");
	});
});
