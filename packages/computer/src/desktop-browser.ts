import { setTimeout as sleep } from "node:timers/promises";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { BrowserUseOptions } from "./browser-use.ts";
import { devtoolsEndpoint } from "./cdp.ts";
import { type CdpBrowserOptions, cdpBrowser } from "./cdp-browser.ts";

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
 * `gbot view` see. Use one per agent: it holds the tab IDs and references it handed out.
 */
export function desktopBrowser(options: DesktopBrowserOptions = {}): BrowserUseOptions["browser"] {
	const { address = "172.16.0.2", port = 9223, startTimeoutMs = 30_000, ...rest } = options;
	const base = `http://${address}:${port}`;
	let env: ExecutionEnv | undefined;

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
	return (api) => {
		env = api.env;
		return chrome;
	};
}
