import { setTimeout as sleep } from "node:timers/promises";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { BrowserUseOptions } from "./browser-use.ts";
import { devtoolsEndpoint } from "./cdp.ts";
import { type CdpBrowser, type CdpBrowserOptions, cdpBrowser } from "./cdp-browser.ts";

export interface DesktopBrowserOptions extends Omit<CdpBrowserOptions, "endpoint"> {
	/** The VM's address; default `172.16.0.2`, `firecrackerComputer()`'s default `guestIp`. */
	readonly address?: string;
	/** Where the desktop image passes DevTools connections to Chrome; default 9223. */
	readonly port?: number;
	/** How long to wait for Chrome's DevTools after starting it; default 30 s. */
	readonly startTimeoutMs?: number;
}

/**
 * The Chrome on the agent's desktop image, for `browserUse({ browser: desktopBrowser() })`. It works Chrome through
 * the DevTools the image serves on the VM's port 9223. When Chrome is not running, it opens it with `gbot-chrome` in
 * the agent's computer, which also boots the VM. So the agent browses in the same Chrome that computer use and
 * `gbot view` see. Each action also reads the guest's boot ID through the agent's computer, so a VM that only browses
 * is not saved or stopped as idle, and one that was comes back first. A restored VM has the same boot ID and the same
 * Chrome, so the connection, tab IDs and references carry on; a new boot ID means Chrome started afresh, so it drops the
 * old connection. Use one per agent: it holds the tab IDs and references it handed out.
 */
export function desktopBrowser(options: DesktopBrowserOptions = {}): BrowserUseOptions["browser"] {
	const { address = "172.16.0.2", port = 9223, startTimeoutMs = 30_000, ...rest } = options;
	const base = `http://${address}:${port}`;
	let env: ExecutionEnv | undefined;
	let bootId: string | undefined;

	async function endpoint(context: Context): Promise<string> {
		try {
			return await devtoolsEndpoint(base, 3_000);
		} catch {
			// Chrome is not running, or not yet: open it, then wait for its DevTools.
		}
		if (env === undefined) throw new Error("browser use on the desktop needs the agent's computer");
		let output = "";
		const started = await env.exec(
			["gbot-chrome", "about:blank"],
			{
				onOutput: (chunk: string) => {
					output += chunk;
				},
			},
			context,
		);
		if (!started.ok) throw new Error(`could not open Chrome: ${started.error.message}`);
		if (started.value.exitCode !== 0) {
			throw new Error(`gbot-chrome failed with exit code ${started.value.exitCode}: ${output.trim().slice(-500)}`);
		}
		const deadline = Date.now() + startTimeoutMs;
		let last: unknown;
		while (Date.now() < deadline) {
			try {
				return await devtoolsEndpoint(base, 2_000);
			} catch (cause) {
				last = cause;
				await sleep(250, undefined, { signal: context.abortSignal });
			}
		}
		throw new Error(
			`Chrome opened, but its DevTools did not answer at ${base} within ${startTimeoutMs / 1000} s ` +
				`(${last instanceof Error ? last.message : String(last)}); is this the desktop image?`,
		);
	}

	const chrome = cdpBrowser({ ...rest, endpoint });
	const browser: CdpBrowser = {
		run: async (call, context) => {
			if (env !== undefined) {
				// Browser actions reach Chrome directly, not through the agent's computer, which saves or stops the VM when
				// it sees no requests for a while. A small request first counts as activity, and brings the VM back if it
				// was away.
				const boot = await env.readTextFile("/proc/sys/kernel/random/boot_id", context);
				if (boot.ok) {
					const id = boot.value.trim();
					// The guest booted cold, so Chrome is new and the old connection leads nowhere.
					if (bootId !== undefined && id !== bootId) chrome.close();
					bootId = id;
				} else {
					const live = await env.fileInfo("/", context);
					if (!live.ok) throw new Error(`the agent's computer is not reachable: ${live.error.message}`);
				}
			}
			return await chrome.run(call, context);
		},
		close: () => chrome.close(),
	};
	return (api) => {
		env = api.env;
		return browser;
	};
}
