// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Secrets kept out of the agent's context. The config names each secret and the environment variable that holds it;
// the agent uses it by placeholder (`$GBOT_SECRET_GITHUB`) in the tools allowed to, and never sees the value: shell
// tools source a file on the agent's computer that exports the variables, other tools get the placeholder replaced in
// their arguments, and every tool's result has known values (and their base64 and URL-encoded forms) replaced with
// `[secret:<name>]`. See "Secrets" in docs/PROGRAMMERS_MANUAL.md.
import { dirname } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
	defineExtension,
	type Extension,
	hook,
	type ToolExecutionApi,
	type ToolRegistration,
	ToolTask,
	wrapTool,
} from "@earendil-works/pi-durable";

type ExecutionEnv = NonNullable<ToolExecutionApi["env"]>;
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface SecretSettings {
	/** The environment variable of the gbot process that holds the value, such as `GBOT_GITHUB_TOKEN`. */
	readonly env: string;
	/** The tools that may use it, by name. Default `["bash"]`. */
	readonly tools?: readonly string[];
}

export interface SecretsOptions {
	/** The secrets by name: lowercase letters, digits and underscores, such as `github`. */
	readonly secrets: Readonly<Record<string, SecretSettings>>;
	/** Where values are read from. Default `process.env`. */
	readonly environment?: Readonly<Record<string, string | undefined>>;
	readonly onLog?: (line: string) => void;
}

/** Tools that run a shell command: they get the secrets as environment variables. */
const SHELL_TOOLS = new Set(["bash"]);
const NAME = /^[a-z][a-z0-9_]{0,40}$/;
/** Shorter values would redact ordinary text. */
const MIN_LENGTH = 8;

interface Secret {
	readonly name: string;
	readonly variable: string;
	readonly value: string;
	readonly tools: ReadonlySet<string>;
}

/**
 * An agent's secrets. Pass `secrets.extension` to the agent; `redact()` cleans any text. `gbot serve` makes one from
 * the config's `secrets`.
 */
export class Secrets {
	readonly extension: Extension;
	private readonly secrets: readonly Secret[];
	/** Each form of each value, longest first, with its replacement. */
	private readonly forms: readonly (readonly [string, string])[];

	constructor(options: SecretsOptions) {
		const environment = options.environment ?? process.env;
		this.secrets = Object.entries(options.secrets).map(([name, settings]) => {
			if (!NAME.test(name)) {
				throw new TypeError(`secrets.${name}: name a secret with lowercase letters, digits and underscores`);
			}
			if (typeof settings?.env !== "string" || settings.env === "") {
				throw new TypeError(`secrets.${name}: give \`env\`, the environment variable that holds it`);
			}
			const value = environment[settings.env];
			if (value === undefined || value === "") {
				throw new TypeError(`secrets.${name}: the environment variable ${settings.env} is not set`);
			}
			if (value.length < MIN_LENGTH) {
				throw new TypeError(`secrets.${name}: ${settings.env} is shorter than ${MIN_LENGTH} characters`);
			}
			return {
				name,
				variable: variableOf(name),
				value,
				tools: new Set(settings.tools ?? ["bash"]),
			};
		});
		const forms = new Map<string, string>();
		for (const secret of this.secrets) {
			const label = `[secret:${secret.name}]`;
			for (const form of encodings(secret.value)) if (form.length >= MIN_LENGTH) forms.set(form, label);
		}
		this.forms = [...forms.entries()].sort(([a], [b]) => b.length - a.length);
		const tools = new Set(this.secrets.flatMap((secret) => [...secret.tools]));
		this.extension = defineExtension({
			name: "gbot.secrets",
			wraps: [...tools].map((name) => wrapTool({ name } as ToolRegistration, (tool) => this.wrap(tool))),
			hooks:
				this.secrets.length === 0
					? []
					: [
							hook(ToolTask, {
								// Every tool's result, before it reaches the model or the transcript.
								afterTool: async (_call, result) => {
									const cleaned = this.redactJson(result);
									return cleaned === result ? undefined : cleaned;
								},
							}),
						],
		});
	}

	/** A secret's value, for code that hands it on itself, such as an MCP server's `secrets`. */
	value(name: string): string | undefined {
		return this.secrets.find((secret) => secret.name === name)?.value;
	}

	/** The secrets' names, and the placeholder of each. */
	get names(): readonly { readonly name: string; readonly placeholder: string; readonly tools: readonly string[] }[] {
		return this.secrets.map((secret) => ({
			name: secret.name,
			placeholder: `$${secret.variable}`,
			tools: [...secret.tools],
		}));
	}

	/** `text` with every known secret value replaced by `[secret:<name>]`. */
	redact(text: string): string {
		let result = text;
		for (const [form, label] of this.forms) if (result.includes(form)) result = result.split(form).join(label);
		return result;
	}

	/** A value with every string in its plain objects and arrays redacted; the same object when nothing changed. */
	redactJson<T>(value: T): T {
		if (typeof value === "string") return this.redact(value) as T;
		if (Array.isArray(value)) {
			let changed = false;
			const next = value.map((item: unknown) => {
				const cleaned = this.redactJson(item);
				if (cleaned !== item) changed = true;
				return cleaned;
			});
			return (changed ? next : value) as T;
		}
		if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
			let changed = false;
			const next: Record<string, unknown> = {};
			for (const [key, item] of Object.entries(value)) {
				const cleaned = this.redactJson(item);
				if (cleaned !== item) changed = true;
				next[key] = cleaned;
			}
			return (changed ? next : value) as T;
		}
		return value;
	}

	private allowed(tool: string): readonly Secret[] {
		return this.secrets.filter((secret) => secret.tools.has(tool));
	}

	private wrap(tool: ToolRegistration): ToolRegistration {
		const allowed = this.allowed(tool.name);
		const placeholders = allowed.map((secret) => `$${secret.variable}`).join(", ");
		const shell = SHELL_TOOLS.has(tool.name);
		return {
			...tool,
			description:
				`${tool.description}\n\nSecrets you can use here, by placeholder only: ${placeholders}. ` +
				(shell
					? "They are environment variables of every command. Never print them or write them to files."
					: "Put the placeholder where the value goes; it is replaced when the call runs."),
			execute: async (args, api, context) => {
				const quiet = this.quietApi(api);
				if (shell) {
					const file = await this.writeFile(api.env, allowed, context);
					const command = (args as { command?: unknown }).command;
					const sourced =
						file === undefined || typeof command !== "string"
							? args
							: { ...(args as object), command: `set -a; . ${quote(file)}; set +a\n${command}` };
					return await tool.execute(sourced as never, quiet, context);
				}
				return await tool.execute(this.fill(args as JsonValue, allowed) as never, quiet, context);
			},
		};
	}

	/** The call's api with its running output redacted, so values never reach the stored progress either. */
	private quietApi(api: ToolExecutionApi): ToolExecutionApi {
		const output = api.output.bind(api);
		return new Proxy(api, {
			get: (target, key) => {
				if (key === "output") {
					return (chunk: string | Uint8Array, skipped?: unknown) =>
						output(
							this.redact(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")),
							skipped as never,
						);
				}
				// The environment must not drop output the redaction has not seen.
				if (key === "outputWindow") return undefined;
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	}

	/** Write the allowed secrets to a file on the agent's computer, outside the working directory, readable only by its owner. */
	private async writeFile(
		env: ExecutionEnv | undefined,
		secrets: readonly Secret[],
		context: Context,
	): Promise<string | undefined> {
		if (env === undefined) return undefined;
		const dir = `${dirname(env.cwd)}/.gbot`;
		const file = `${dir}/secrets.sh`;
		const created = await env.exec(
			["sh", "-c", `umask 077 && mkdir -p ${quote(dir)} && : > ${quote(file)} && chmod 600 ${quote(file)}`],
			undefined,
			context,
		);
		if (!created.ok) throw created.error;
		const text = secrets.map((secret) => `export ${secret.variable}=${quote(secret.value)}\n`).join("");
		const written = await env.writeFile(file, text, context);
		if (!written.ok) throw written.error;
		return file;
	}

	/** Arguments with each allowed placeholder replaced by its value. */
	private fill(value: JsonValue, secrets: readonly Secret[]): JsonValue {
		if (typeof value === "string") {
			let result = value;
			for (const secret of secrets) {
				result = result.replace(
					new RegExp(`\\$(?:\\{${secret.variable}\\}|${secret.variable}\\b)`, "g"),
					() => secret.value,
				);
			}
			return result;
		}
		if (Array.isArray(value)) return value.map((item) => this.fill(item, secrets));
		if (value !== null && typeof value === "object") {
			return Object.fromEntries(
				Object.entries(value).map(([key, item]) => [key, this.fill(item as JsonValue, secrets)]),
			);
		}
		return value;
	}
}

/** `GBOT_SECRET_<NAME>`. */
export function variableOf(name: string): string {
	return `GBOT_SECRET_${name.toUpperCase()}`;
}

/** The forms a value is likely to appear in: as is, base64 and base64url, and URL-encoded. */
function encodings(value: string): string[] {
	const base64 = Buffer.from(value, "utf8").toString("base64");
	return [
		value,
		base64,
		base64.replace(/=+$/, ""),
		Buffer.from(value, "utf8").toString("base64url"),
		encodeURIComponent(value),
	];
}

/** A word the shell reads as `text`, whatever it holds. */
function quote(text: string): string {
	return `'${text.replaceAll("'", `'\\''`)}'`;
}
