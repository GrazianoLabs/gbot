// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { defineAgent } from "@gbot/sdk";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Gbot, resolveConfig, Secrets, startGbot } from "../src/index.ts";

const GITHUB = "ghp_abcdefghijklmnop1234567890";
const STRIPE = "sk_test_ZYXWVUTSRQ987654";
/** The braced form of a placeholder, written so it does not read as a template string. */
const BRACED_GITHUB = ["$", "{GBOT_SECRET_GITHUB}"].join("");
const environment = { TEST_GITHUB: GITHUB, TEST_STRIPE: STRIPE, TEST_SHORT: "abc" };

describe("Secrets", () => {
	it("checks names and values", () => {
		expect(() => new Secrets({ secrets: { "Bad-Name": { env: "TEST_GITHUB" } }, environment })).toThrow(
			/lowercase letters/,
		);
		expect(() => new Secrets({ secrets: { github: { env: "NOT_SET" } }, environment })).toThrow(
			"secrets.github: the environment variable NOT_SET is not set",
		);
		expect(() => new Secrets({ secrets: { short: { env: "TEST_SHORT" } }, environment })).toThrow(/shorter than 8/);
	});

	it("redacts values and their encoded forms", () => {
		const secrets = new Secrets({
			secrets: { github: { env: "TEST_GITHUB" }, stripe: { env: "TEST_STRIPE", tools: ["charge"] } },
			environment,
		});
		const base64 = Buffer.from(GITHUB).toString("base64");
		const text = `a ${GITHUB} b ${base64} c ${Buffer.from(STRIPE).toString("base64url")} d ${encodeURIComponent(`${STRIPE}/`)}`;
		expect(secrets.redact(text)).toBe("a [secret:github] b [secret:github] c [secret:stripe] d [secret:stripe]%2F");
		expect(secrets.names).toEqual([
			{ name: "github", placeholder: "$GBOT_SECRET_GITHUB", tools: ["bash"] },
			{ name: "stripe", placeholder: "$GBOT_SECRET_STRIPE", tools: ["charge"] },
		]);
		const value = { output: [{ type: "text", text: GITHUB }], details: { n: 1 } };
		expect(secrets.redactJson(value)).toEqual({
			output: [{ type: "text", text: "[secret:github]" }],
			details: { n: 1 },
		});
		const clean = { output: [{ type: "text", text: "nothing" }] };
		expect(secrets.redactJson(clean)).toBe(clean);
	});
});

/** What `charge` was called with. */
let charged: string[] = [];
const charge = defineTool({
	name: "charge",
	description: "Charge a card through the payments API.",
	parameters: Type.Object({ authorization: Type.String(), amount: Type.Number() }),
	execute: async ({ authorization, amount }) => {
		charged.push(authorization);
		return { output: [{ type: "text", text: `charged ${amount} with ${authorization}` }] };
	},
});

/** What the auto-reviewer (`faux-review`) was shown, by the latest `scripted()`. */
let reviewed: string[] = [];

/** The agent (`faux-1`) makes these calls, then answers with their results; the reviewer allows everything. */
function scripted(calls: ReturnType<typeof fauxToolCall>[]) {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }, { id: "faux-review" }] });
	const script = calls.map((call) => fauxAssistantMessage(call, { stopReason: "toolUse" }));
	reviewed = [];
	const respond: Parameters<typeof faux.setResponses>[0][number] = (context, _options, _state, model) => {
		if (model.id === "faux-review") {
			const prompt = context.messages.at(-1) as { content: { text?: string }[] };
			reviewed.push(prompt.content.map((block) => block.text ?? "").join(""));
			return fauxAssistantMessage('{"verdict":"allow","reason":"Fine."}');
		}
		const next = script.shift();
		if (next !== undefined) return next;
		const results = context.messages
			.filter((message) => message.role === "toolResult")
			.map((message) =>
				(message.content as { type: string; text?: string }[]).map((block) => block.text ?? "").join(""),
			);
		return fauxAssistantMessage(results.join("\n---\n"));
	};
	faux.setResponses(Array.from({ length: 20 }, () => respond));
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

describe("secrets on the server", () => {
	let storage: string;
	let gbot: Gbot | undefined;

	beforeEach(async () => {
		storage = await mkdtemp(join(tmpdir(), "gbot-secrets-"));
		charged = [];
		Object.assign(process.env, { TEST_GITHUB: GITHUB, TEST_STRIPE: STRIPE });
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		await rm(storage, { recursive: true, force: true });
	});

	it("gives allowed tools the value by placeholder, and never shows it", async () => {
		const models = scripted([
			fauxToolCall("bash", {
				command:
					'echo "token=$GBOT_SECRET_GITHUB"; printf %s "$GBOT_SECRET_GITHUB" | base64; echo "[$GBOT_SECRET_STRIPE]"',
			}),
			fauxToolCall("charge", { authorization: "Bearer $GBOT_SECRET_STRIPE", amount: 5 }),
			fauxToolCall("charge", { authorization: `Bearer ${BRACED_GITHUB}`, amount: 6 }),
		]);
		gbot = await startGbot(
			resolveConfig({
				storage,
				agent: defineAgent({
					name: "payer",
					model: { provider: "faux", modelId: "faux-1" },
					extensions: [CodingTools],
					tools: [charge],
				}),
				http: { listen: "127.0.0.1:0", token: "test-token-0123456789" },
				secrets: {
					github: { env: "TEST_GITHUB" },
					stripe: { env: "TEST_STRIPE", tools: ["charge"] },
				},
				// The reviewer sits outside the secrets, so it is shown placeholders, never values.
				review: { tools: ["charge"], model: { provider: "faux", modelId: "faux-review" } },
			}),
			{ models },
		);
		const answer = await gbot.host.ask("Pay the invoice.");
		expect(answer.status).toBe("done");
		const text = (answer as { text: string }).text;
		const [shell, first, second] = text.split("\n---\n");
		// bash has github, as an environment variable, and not stripe.
		expect(shell?.trim()).toBe("token=[secret:github]\n[secret:github]\n[]");
		// charge has stripe filled in, and its result is redacted; github is not its to use.
		expect(charged).toEqual([`Bearer ${STRIPE}`, `Bearer ${BRACED_GITHUB}`]);
		expect(first).toBe("charged 5 with Bearer [secret:stripe]");
		expect(second).toBe(`charged 6 with Bearer ${BRACED_GITHUB}`);

		// The file the shell sources: outside the working directory, readable by its owner only, with bash's secrets.
		const file = join(storage, "computer", ".gbot", "secrets.sh");
		expect((await stat(file)).mode & 0o777).toBe(0o600);
		expect(await readFile(file, "utf8")).toBe(`export GBOT_SECRET_GITHUB='${GITHUB}'\n`);

		// The reviewer judged the shell command and both charges, and saw only placeholders.
		expect(reviewed).toHaveLength(3);
		expect(reviewed.join("\n")).toContain("$GBOT_SECRET_STRIPE");
		for (const prompt of reviewed) {
			expect(prompt.includes(GITHUB) || prompt.includes(STRIPE)).toBe(false);
		}

		// Nothing secret in the database.
		await gbot.close();
		gbot = undefined;
		for (const name of await readdir(storage)) {
			if (!name.includes(".sqlite")) continue;
			const bytes = await readFile(join(storage, name));
			expect(bytes.includes(GITHUB), name).toBe(false);
			expect(bytes.includes(STRIPE), name).toBe(false);
			expect(bytes.includes(Buffer.from(Buffer.from(GITHUB).toString("base64"))), name).toBe(false);
		}
	});

	it("refuses to start when a secret's variable is not set", async () => {
		await expect(
			startGbot(
				resolveConfig({
					storage,
					agent: defineAgent({ name: "payer", model: { provider: "faux", modelId: "faux-1" } }),
					secrets: { github: { env: "GBOT_TEST_UNSET_VARIABLE" } },
				}),
				{ models: scripted([]) },
			),
		).rejects.toThrow("secrets.github: the environment variable GBOT_TEST_UNSET_VARIABLE is not set");
	});
});
