// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Launch a headless Chrome for the CDP tests: GBOT_TEST_CHROME, else a Playwright Chromium, else the system's Chrome.
// Each runs as a separate headless instance with a fresh profile in /tmp, so a Chrome the user has open is not touched.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export function findChrome(): string | undefined {
	const fromEnv = process.env.GBOT_TEST_CHROME;
	if (fromEnv) return fromEnv;
	const candidates: string[] = [];
	// Playwright's browsers: preinstalled in some CI images, or in its cache after `playwright install`.
	for (const playwright of ["/opt/pw-browsers", join(homedir(), ".cache", "ms-playwright")]) {
		if (!existsSync(playwright)) continue;
		for (const name of readdirSync(playwright).sort().reverse()) {
			if (/^chromium-\d+$/.test(name)) candidates.push(join(playwright, name, "chrome-linux64", "chrome"));
		}
	}
	candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser");
	return candidates.find((path) => existsSync(path));
}

/** How long Chrome gets to open its DevTools port. */
const START_MS = 45_000;

export interface TestChrome {
	readonly endpoint: string;
	close(): Promise<void>;
}

/** Start headless Chrome with its DevTools on 127.0.0.1, on `port` or any free port. */
export async function launchChrome(executable: string, port = 0): Promise<TestChrome> {
	const profile = mkdtempSync(join(tmpdir(), "gbot-chrome-"));
	const args = [
		"--headless=new",
		`--remote-debugging-port=${port}`,
		"--remote-debugging-address=127.0.0.1",
		`--user-data-dir=${profile}`,
		"--no-first-run",
		"--no-default-browser-check",
		"--no-proxy-server",
		"--disable-gpu",
		"--window-size=1280,800",
		// Root can't use the sandbox, and Ubuntu 24.04 (GitHub's runners) blocks the user namespaces it needs. The tests
		// open only their own local pages.
		"--no-sandbox",
		"about:blank",
	];
	// Its own process group, so closing it stops Chrome's helper processes too.
	const child: ChildProcess = spawn(executable, args, { stdio: ["ignore", "ignore", "pipe"], detached: true });
	const endpoint = await new Promise<string>((resolve, reject) => {
		let output = "";
		// A loaded CI runner can take much longer than a desktop to bring Chrome up.
		const timer = setTimeout(() => {
			// Do not leave a Chrome that came up too late running after the tests.
			if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
			reject(new Error(`Chrome did not start in ${START_MS / 1000} seconds:\n${output}`));
		}, START_MS);
		child.stderr?.on("data", (chunk: Buffer) => {
			output += chunk.toString();
			const match = /DevTools listening on (ws:\/\/\S+)/.exec(output);
			if (match?.[1] !== undefined) {
				clearTimeout(timer);
				resolve(match[1]);
			}
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			reject(new Error(`Chrome exited with ${code}:\n${output}`));
		});
	});
	return {
		endpoint,
		close: async () => {
			if (child.exitCode === null && child.pid !== undefined) {
				const exited = new Promise((resolve) => child.once("exit", resolve));
				process.kill(-child.pid, "SIGTERM");
				await exited;
			}
			try {
				rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
			} catch {
				// A helper Chrome started in a group of its own, such as crashpad, can still be writing to the profile.
				// It is a temporary directory; leaving it behind is no failure of the code under test.
			}
		},
	};
}
