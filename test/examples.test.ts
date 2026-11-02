import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const root = join(import.meta.dirname, "..", "examples");

function offlineEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, NODE_NO_WARNINGS: "1" };
	delete env.ANTHROPIC_API_KEY; // always the faux model in tests
	delete env.GBOT_FC; // and never a real microVM
	return env;
}

async function example(name: string): Promise<string> {
	const { stdout } = await run(process.execPath, ["src/main.ts"], {
		cwd: join(root, name),
		env: offlineEnv(),
		timeout: 30_000,
	});
	return stdout;
}

/** Run the gbot CLI in an example directory, feeding `input` on stdin. */
async function cli(name: string, args: string[], input: string): Promise<string> {
	const proc = spawn(process.execPath, [join(root, "..", "packages", "server", "src", "cli.ts"), ...args], {
		cwd: join(root, name),
		env: offlineEnv(),
		stdio: ["pipe", "pipe", "inherit"],
	});
	let out = "";
	proc.stdout.on("data", (chunk: Buffer) => {
		out += chunk.toString();
	});
	proc.stdin.end(input);
	const code = await new Promise<number | null>((resolve) => proc.on("close", resolve));
	expect(code).toBe(0);
	return out;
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

	it("the CLI prints usage for --help", async () => {
		const out = await cli("cli-chat", ["--help"], "");
		expect(out).toContain("usage: gbot chat <agent-module>");
		expect(out).toContain("--faux");
	});

	it("cli-chat answers each line on stdin", async () => {
		const data = await mkdtemp(join(tmpdir(), "gbot-cli-"));
		try {
			const out = await cli("cli-chat", ["chat", "src/agent.ts", "--faux", "--data", data], "hello\nsecond line\n");
			expect(out).toContain("agent> echo: hello");
			expect(out).toContain("agent> echo: second line");
		} finally {
			await rm(data, { recursive: true, force: true });
		}
	});

	it("crash-recovery finishes a run after the server is killed mid-tool-call", async () => {
		const out = await example("crash-recovery");
		expect(out).toContain("server 1 killed with SIGKILL");
		expect(out).toContain("server 2 found 1 unanswered input(s): deploy-1");
		expect(out).toContain("answer: Done: deployed build 42.");
	});

	it("vm-computer runs the agent's tools on its machine", async () => {
		const out = await example("vm-computer");
		expect(out).toContain("machine: testVm");
		expect(out).toContain("The computer printed:\nhello from the agent's computer\nLinux\n");
		expect(out).toContain("[computer] test-vm: stopping (closing)");
	});

	it("computer-use runs a batch of actions on a fake desktop", async () => {
		const out = await example("computer-use");
		expect(out).toContain("machine: fakeDesktop");
		expect(out).toContain('action: click "left" 1 [640,62]\naction: type "example.com"\naction: key "Return" 1\n');
		expect(out).toContain("answer: I ran 5 actions and looked at the screen 2 times.");
	});

	it("durable-reminder fires after a server restart", async () => {
		const out = await example("durable-reminder");
		expect(out.indexOf("scheduled; server 1 stopped")).toBeLessThan(out.indexOf("reminder: stand up and stretch"));
		expect(out).toContain("server 2 finished the task: completed");
	});
});
