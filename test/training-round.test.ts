// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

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
			expect(train.stdout).toContain(
				"python ~/gbot-train/src/python/train.py train --profile qwen3.5 --run ~/gbot-sft/data/live ~/gbot-sft/data/replay --out ~/out/r1 --epochs 1",
			);
			expect(train.stdout).toContain(
				"--- copy training/setup.sh and training/python to nobody@gpu.invalid:~/gbot-train/src",
			);
			expect(train.stdout).toContain("training/round.sh pick r1 live replay --yes");
			expect((await round("--dry-run", "pick", "r1", "live")).stdout).toContain(
				"python ~/gbot-train/src/python/train.py pick ~/out/r1 --profile qwen3.5 --merge --run ~/gbot-sft/data/live >~/out/r1-pick.log",
			);
			expect((await round("--dry-run", "convert", "r1")).stdout).toContain(
				"~/out/r1/merged --outtype q8_0 --no-nextn",
			);
			expect((await round("--dry-run", "setup")).stdout).toContain(
				"GBOT_TRAIN_HOME=~/gbot-train bash ~/gbot-train/src/setup.sh all",
			);
			const serve = await round("--dry-run", "serve", "baseline");
			expect(serve.stdout).toContain("-m ~/unsloth/Qwen3.5-9B-GGUF/Qwen3.5-9B-UD-Q8_K_XL.gguf --alias qwen3.5-9b ");
			expect(serve.stdout).toContain("--port 8009");
			expect((await round("--dry-run", "serve-variant", "local/qwen3.5-9b-r2")).stdout).toContain(
				"--alias qwen3.5-9b-r2",
			);
			expect((await round("serve-variant", "claude-haiku-5-5")).stdout).toContain("not served here");
			const tasks = join(dir, "rlvr.jsonl");
			await writeFile(tasks, '{"messages":[],"tools":[],"reference":{"content":"hi"}}\n');
			expect((await round("--dry-run", "push", tasks, "live")).stdout).toContain(
				"(1 tasks) to nobody@gpu.invalid:~/gbot-sft/data/live/rlvr/shard-0.jsonl",
			);
			const grpo = await round("--dry-run", "grpo", "g1", "live", "r1");
			expect(grpo.stdout).toContain(
				"train.py grpo --profile qwen3.5 --base ~/out/r1/merged --tasks ~/gbot-sft/data/live/rlvr --out ~/out/g1",
			);
			expect(grpo.stdout).toContain("training/round.sh merge g1 r1 --yes");
			expect((await round("--dry-run", "merge", "g1", "r1")).stdout).toContain(
				"train.py merge ~/out/g1/adapter --out ~/out/g1 --profile qwen3.5 --base ~/out/r1/merged",
			);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("trains another model family with GBOT_TRAIN_PROFILE", async () => {
		const nemotron = { ...env, GBOT_TRAIN_PROFILE: "nemotron-3-nano-4b" };
		const step = async (...args: string[]) =>
			(await run("bash", [script, "--dry-run", ...args], { env: nemotron })).stdout;
		expect(await step("prep", "live")).toContain("prep.py --profile nemotron-3-nano-4b --run ~/gbot-sft/data/live");
		expect(await step("train", "n1", "live")).toContain("train.py train --profile nemotron-3-nano-4b --run");
		const convert = await step("convert", "n1");
		expect(convert).toContain("~/out/n1/merged --outtype q8_0  \\");
		expect(convert).toContain("--outfile ~/out/n1/nemotron-3-nano-4b-n1-Q8_0.gguf");
		const serve = await step("serve-variant", "local/nemotron-3-nano-4b-n1");
		expect(serve).toContain("--alias nemotron-3-nano-4b-n1 ");
		expect(serve).toContain("--temp 0.6 --top-p 0.95 --port 8009");
		expect(await step("prep", "live")).toContain("wc -l ~/gbot-sft/data/live/train-nemotron-3-nano-4b/train.jsonl");
		// The baseline is the profile's base, converted by `convert baseline` to <out>/base/.
		const convertBase = await step("convert", "baseline");
		expect(convertBase).toContain('snapshot_download("nvidia/NVIDIA-Nemotron-3-Nano-4B-BF16")');
		expect(convertBase).toContain("--outfile ~/out/base/nemotron-3-nano-4b-Q8_0.gguf");
		const baseline = await step("serve", "baseline");
		expect(baseline).toContain("-m ~/out/base/nemotron-3-nano-4b-Q8_0.gguf --alias nemotron-3-nano-4b ");
		expect(baseline).toContain("llama-server would serve without a key");
		await expect(
			run("bash", [script, "status"], { env: { ...env, GBOT_TRAIN_PROFILE: "llama" } }),
		).rejects.toMatchObject({ stderr: expect.stringContaining("no profile 'llama'") });
	});

	it("runs on the GPU machine itself with GBOT_TRAIN_HOST=local", async () => {
		const local = { ...env, GBOT_TRAIN_HOST: "local" };
		const step = async (...args: string[]) =>
			(await run("bash", [script, "--dry-run", ...args], { env: local })).stdout;
		const prep = await step("prep", "live");
		expect(prep).toContain("--- on local:");
		expect(prep).toContain(
			`python ${join(import.meta.dirname, "..", "training", "python")}/prep.py --profile qwen3.5`,
		);
		expect(prep).not.toContain("copy training");
		expect(await step("setup")).toContain(`bash ${join(import.meta.dirname, "..", "training", "setup.sh")} all`);
	});

	it("uses scripts already on the GPU machine with GBOT_TRAIN_SCRIPTS", async () => {
		const prep = await run("bash", [script, "--dry-run", "prep", "live"], {
			env: { ...env, GBOT_TRAIN_SCRIPTS: "~/mine" },
		});
		expect(prep.stdout).toContain("python ~/mine/prep.py --profile qwen3.5 --run ~/gbot-sft/data/live");
		expect(prep.stdout).not.toContain("copy training");
	});

	it("plans the GPU machine's setup with setup.sh --dry-run", async () => {
		const setup = join(import.meta.dirname, "..", "training", "setup.sh");
		const { stdout } = await run("bash", [setup, "--dry-run", "all"], {
			env: { ...env, GBOT_TRAIN_HOME: "/gpu/home" },
		});
		expect(stdout).toContain("uv venv /gpu/home/.venv --python 3.12");
		expect(stdout).toContain("--index-url https://download.pytorch.org/whl/cu126");
		expect(stdout).toContain("--no-build-isolation causal-conv1d==1.7.0");
		expect(stdout).toContain("uv venv /gpu/home/.convert --python 3.12");
		expect(stdout).toContain("checkout -q --detach e358d59178377be4c58ba567925e05faadbccb57");
		expect(stdout).toContain("-DGGML_CUDA=ON");
	});

	it("passes the trainer's own tests (prep.py's split and rendering, rlvr.py's verifier)", async () => {
		const dir = join(import.meta.dirname, "..", "training", "python");
		const { stderr } = await run("python3", ["-B", "-m", "unittest", "discover", "-s", dir]);
		expect(stderr).toMatch(/Ran \d+ tests[\s\S]*OK/);
	});

	it("refuses GPU and delete steps without --yes, bad names, and missing files", async () => {
		for (const args of [
			["setup"],
			["train", "r1", "live"],
			["pick", "r1", "live"],
			["grpo", "g1", "live"],
			["merge", "g1"],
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
