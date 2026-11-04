import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const script = join(import.meta.dirname, "..", "training", "round.sh");
const env = { ...process.env, GBOT_TRAIN_HOST: "nobody@gpu.invalid", GBOT_TRAIN_OUT: "~/out", GBOT_SERVE_PORT: "8009" };

async function round(...args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
	try {
		const { stdout, stderr } = await run("bash", [script, ...args], { env });
		return { stdout, stderr, code: 0 };
	} catch (error) {
		const failed = error as { stdout: string; stderr: string; code: number };
		return { stdout: failed.stdout, stderr: failed.stderr, code: failed.code };
	}
}

describe("training/round.sh", () => {
	it("prints each step's commands with --dry-run", async () => {
		const dir = await mkdtemp(join(tmpdir(), "gbot-round-test-"));
		try {
			const file = join(dir, "sft.jsonl");
			await writeFile(file, '{"messages":[]}\n{"messages":[]}\n');
			expect((await round("--dry-run", "push", file, "live")).stdout).toContain(
				"(2 examples) to nobody@gpu.invalid:~/gbot-sft/data/live/sft_chat/shard-0.jsonl",
			);
			const train = await round("--dry-run", "train", "r1", "live", "replay");
			expect(train.code).toBe(0);
			expect(train.stdout).toContain("nvidia-smi --query-compute-apps=pid");
			expect(train.stdout).toContain("--run ~/gbot-sft/data/live ~/gbot-sft/data/replay --out ~/out/r1 --epochs 1");
			expect(train.stdout).not.toContain("--pick-best");
			expect(train.stdout).toContain("training/round.sh pick r1 live replay --yes");
			expect((await round("--dry-run", "pick", "r1", "live")).stdout).toContain(
				"--pick-best-only ~/out/r1 --merge --run ~/gbot-sft/data/live >~/out/r1-pick.log",
			);
			expect((await round("--dry-run", "convert", "r1")).stdout).toContain(
				"~/out/r1/merged --outtype q8_0 --no-nextn",
			);
			const serve = await round("--dry-run", "serve", "baseline");
			expect(serve.stdout).toContain("-m ~/unsloth/Qwen3.5-9B-GGUF/Qwen3.5-9B-UD-Q8_K_XL.gguf --alias qwen3.5-9b ");
			expect(serve.stdout).toContain("--port 8009");
			expect((await round("--dry-run", "serve-variant", "local/qwen3.5-9b-r2")).stdout).toContain(
				"--alias qwen3.5-9b-r2",
			);
			expect((await round("serve-variant", "claude-haiku-5-5")).stdout).toContain("not served here");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("refuses GPU and delete steps without --yes, bad names, and missing files", async () => {
		for (const args of [
			["train", "r1", "live"],
			["pick", "r1", "live"],
			["serve", "r1"],
			["stop"],
			["clean", "r1"],
		]) {
			const result = await round(...args);
			expect(result.code).toBe(1);
			expect(result.stderr).toMatch(/--yes/);
		}
		expect((await round("--dry-run", "serve", "a;b")).stderr).toContain("names are letters");
		expect((await round("--dry-run", "push", "/no/such.jsonl", "live")).stderr).toContain("no file");
		expect((await round("frobnicate")).code).toBe(2);
	});
});
