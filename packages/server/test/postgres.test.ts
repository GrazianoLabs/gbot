// Postgres storage against a real database, when GBOT_TEST_POSTGRES_URL names one (CI runs a Postgres service);
// skipped otherwise. The conformance suite is pi-durable's own, the one its SQLite and memory storages pass.
import { randomBytes } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { defineAgent } from "@gbot/sdk";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { agentSchema, echoModels, openPostgres, resolveConfig, startGbot, translate } from "../src/index.ts";

const url = process.env.GBOT_TEST_POSTGRES_URL;
const schemas: string[] = [];
const fresh = () => {
	const schema = `gbot_test_${randomBytes(6).toString("hex")}`;
	schemas.push(schema);
	return schema;
};

describe("translate", () => {
	it("turns pi-durable's SQLite SQL into Postgres", () => {
		expect(
			translate(
				"CREATE TABLE t (\n id INTEGER PRIMARY KEY,\n record TEXT NOT NULL CHECK (json_valid(record))\n) STRICT",
			),
		).toBe("CREATE TABLE t (\n id BIGINT PRIMARY KEY,\n record TEXT NOT NULL\n)");
		expect(translate("INSERT OR IGNORE INTO t (id, kind) VALUES (?, ?)")).toBe(
			"INSERT INTO t (id, kind) VALUES ($1, $2) ON CONFLICT DO NOTHING",
		);
		expect(translate("SELECT record FROM t WHERE id = ? AND x <= ? ORDER BY id DESC LIMIT ?")).toBe(
			"SELECT record FROM t WHERE id = $1 AND x <= $2 ORDER BY id DESC LIMIT $3",
		);
		expect(agentSchema("mail-assistant")).toBe("gbot_mail_assistant");
	});
});

describe.skipIf(url === undefined)("Postgres storage", () => {
	afterAll(async () => {
		const client = new pg.Client({ connectionString: url });
		await client.connect();
		for (const schema of schemas) await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
		await client.end();
	});

	registerStorageConformance({ describe, expect, it }, "postgres", async (use) => {
		const storage = await openPostgres({ url: url as string, schema: fresh() });
		try {
			await use(storage);
		} finally {
			await storage.close(BACKGROUND_CONTEXT).catch(() => undefined);
		}
	});

	it("lets one process own an agent's schema", async () => {
		const schema = fresh();
		const first = await openPostgres({ url: url as string, schema });
		await expect(openPostgres({ url: url as string, schema })).rejects.toThrow(
			`postgres: another process holds the storage in schema ${schema}`,
		);
		await first.close(BACKGROUND_CONTEXT);
		const second = await openPostgres({ url: url as string, schema });
		await second.close(BACKGROUND_CONTEXT);
	});

	it("runs an agent from the config's storage.postgres, and keeps it across a restart", async () => {
		const echo = echoModels();
		const prefix = fresh();
		const config = resolveConfig({
			agent: defineAgent({ name: "pg-agent", model: echo.model }),
			http: { listen: "127.0.0.1:0", token: "test-token-0123456789" },
			postgres: { url: url as string, schemaPrefix: prefix },
		});
		schemas.push(`${prefix}_pg_agent`);
		let gbot = await startGbot(config, { models: echo.models });
		expect(await gbot.host.ask("hello")).toMatchObject({ status: "done", text: "echo: hello" });
		await gbot.close();
		gbot = await startGbot(config, { models: echo.models });
		const view = await gbot.host.root.viewState(BACKGROUND_CONTEXT);
		const texts = view.value.entries.flatMap((entry) => (entry.model ?? []).map((m) => JSON.stringify(m.content)));
		view.dispose();
		expect(texts.join("\n")).toContain("echo: hello");
		await gbot.close();
	});
});
