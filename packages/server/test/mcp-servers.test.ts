// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// MCP servers added while the agent runs (`manageMcp`): the list in the storage, its encrypted secrets, the API that
// edits it and changes the agent's tools in place (reload, switch off and on), and where OAuth sign-ins come back to
// without a public URL.
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: `${NAME}` references are what the list keeps.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { stripTerminalSequences, type Terminal } from "@earendil-works/pi-tui";
import { defineAgent } from "@gbot/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AttachView,
	expandMcpReferences,
	type Gbot,
	type GbotConfig,
	ManagedMcp,
	Mcp,
	oauthBase,
	parseMcpEntry,
	resolveConfig,
	runAttach,
	SECRET_SHOWN,
	startGbot,
} from "../src/index.ts";
import { startHttpServer } from "./fixtures/mcp-test-server.ts";

const KEY = "0123456789abcdef0123456789abcdef-test";
const TOKEN = "server-token-0123456789";
const fixture = join(import.meta.dirname, "fixtures", "mcp-test-server.ts");
const agent = defineAgent({ name: "keeper", model: { provider: "faux", modelId: "faux-1" } });

function models() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses([() => fauxAssistantMessage("ok")]);
	const made = createModels();
	made.setProvider(faux.provider);
	return made;
}

describe("the servers kept in the storage", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-mcp-kept-"));
	});
	afterEach(() => rm(dir, { recursive: true, force: true }));

	it("keeps header and environment values encrypted, behind references, and resolves them to run", async () => {
		const kept = new ManagedMcp({ file: join(dir, "a.json"), key: KEY, env: { HOME_DIR: "/home/me" } });
		await kept.put("github", {
			type: "http",
			url: "https://api.example.com/mcp/",
			headers: { Authorization: "Bearer ghp_secret", "X-Plain": "${HOME_DIR}" },
		});
		await kept.put("files", { command: "npx", args: ["-y", "fs-mcp", "${HOME_DIR}/docs"], env: { API_KEY: "k-1" } });

		const file = await readFile(join(dir, "a.json"), "utf8");
		expect(file).toContain('"Authorization": "${MCP_GITHUB_AUTHORIZATION}"');
		expect(file).toContain('"API_KEY": "${MCP_FILES_API_KEY}"');
		expect(file).not.toContain("ghp_secret");
		expect((await readFile(join(dir, "a.secrets.enc"))).toString("latin1")).not.toContain("ghp_secret");

		const shown = await kept.list();
		expect(shown.find((s) => s.name === "github")?.headers).toEqual({
			Authorization: SECRET_SHOWN,
			"X-Plain": "${HOME_DIR}",
		});
		const { servers, problems } = await kept.load();
		expect(problems).toEqual({});
		expect(servers.github?.headers).toEqual({ Authorization: "Bearer ghp_secret", "X-Plain": "/home/me" });
		expect(servers.files).toEqual({
			command: "npx",
			args: ["-y", "fs-mcp", "/home/me/docs"],
			env: { API_KEY: "k-1" },
		});

		// "(secret)" keeps the value the server had; a value no longer named is forgotten.
		await kept.put("github", { url: "https://api.example.com/mcp/", headers: { Authorization: SECRET_SHOWN } });
		expect((await kept.load()).servers.github?.headers).toEqual({ Authorization: "Bearer ghp_secret" });
		await kept.put("files", { command: "npx" });
		expect(await kept.remove("github")).toBe(true);
		expect(await kept.remove("github")).toBe(false);
		const left = new ManagedMcp({ file: join(dir, "a.json"), key: KEY });
		expect(Object.keys((await left.entries()) ?? {})).toEqual(["files"]);
	});

	it("refuses what gbot cannot run, and needs the key only to keep a value", async () => {
		expect(() => parseMcpEntry("x", { type: "sse", url: "https://a.example/sse" })).toThrow("SSE transport");
		expect(() => parseMcpEntry("x", { url: "https://a.example", color: "red" })).toThrow("unknown field color");
		expect(() => parseMcpEntry("x", { url: "https://a.example", command: "y" })).toThrow("not both");
		expect(() => parseMcpEntry("bad name", { url: "https://a.example" })).toThrow("letters, digits");
		expect(() => parseMcpEntry("x", { command: "y", oauth: true })).toThrow("oauth is for a remote server");
		expect(parseMcpEntry("x", { type: "stdio", command: "y", args: ["a"] })).toEqual({ command: "y", args: ["a"] });

		const keyless = new ManagedMcp({ file: join(dir, "b.json"), key: "" });
		await keyless.put("plain", { url: "https://a.example/mcp", headers: { "X-Token": "${MY_TOKEN}" } });
		await expect(
			keyless.put("secret", { url: "https://a.example/mcp", headers: { "X-Token": "t" } }),
		).rejects.toThrow("GBOT_SECRET_KEY");
		// A reference with no value keeps that server from starting, not the others.
		expect((await keyless.load()).problems.plain).toContain("${MY_TOKEN} has no value");
		expect(expandMcpReferences("${A:-x}/${B}", (name) => (name === "B" ? "b" : undefined))).toBe("x/b");
	});

	it("sends OAuth sign-ins back to this machine when there is no public URL", () => {
		const base = (http: GbotConfig["http"]) => oauthBase(resolveConfig({ agent, http }, dir));
		expect(base(undefined)).toBe("http://localhost:8080");
		expect(base({ listen: "0.0.0.0:9000" })).toBe("http://localhost:9000");
		expect(base({ listen: "192.168.1.20:8081" })).toBe("http://192.168.1.20:8081");
		expect(base({ listen: "127.0.0.1:8080", publicUrl: "https://g.example.com/" })).toBe("https://g.example.com");
	});
});

describe("adding MCP servers through the API", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	let http: { url: string; server: Server } | undefined;
	let restarts = 0;
	const logs: string[] = [];
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-mcp-api-"));
		process.env.GBOT_SECRET_KEY = KEY;
		config = undefined;
		restarts = 0;
		logs.length = 0;
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		await new Promise((resolve) => http?.server.close(resolve) ?? resolve(undefined));
		http = undefined;
		await rm(dir, { recursive: true, force: true });
		delete process.env.GBOT_SECRET_KEY;
	});

	let config: ReturnType<typeof resolveConfig> | undefined;
	const start = async (extra: Partial<GbotConfig> = {}) => {
		config ??= resolveConfig(
			{
				agent,
				storage: dir,
				http: { listen: "127.0.0.1:0", token: TOKEN },
				memory: false,
				helpers: false,
				review: false,
				feedback: false,
				compaction: false,
				manageMcp: true,
				...extra,
			},
			dir,
		);
		gbot = await startGbot(config, {
			models: models(),
			onLog: (line) => logs.push(line),
			// As `gbot serve` does it: close, then start again with the same config.
			restart: () => {
				restarts++;
			},
		});
		return gbot;
	};
	const call = async (method: string, path: string, body?: unknown) => {
		const response = await fetch(`${gbot!.api.url}/v1${path}`, {
			method,
			headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		return { status: response.status, body: (await response.json()) as Record<string, unknown> };
	};

	it("adds a server, checks it, and the agent has its tools at once; removing it takes them away", async () => {
		http = await startHttpServer("tok-1");
		await start({ mcp: { notes: { command: process.execPath, args: [fixture] } } });
		expect((await call("GET", "/mcp")).body.servers).toMatchObject([
			{ name: "notes", source: "config", kind: "local", state: "connected" },
		]);

		const refused = await call("PUT", "/mcp/servers/web", { url: http.url, headers: { Authorization: "Bearer no" } });
		expect(refused.status).toBe(200);
		expect(refused.body.test).toEqual({
			ok: false,
			error: "the server refused the request (HTTP 401): check its token",
		});
		expect(refused.body.state).toBe("unreachable");

		const added = await call("PUT", "/mcp/servers/web", {
			url: http.url,
			headers: { Authorization: "Bearer tok-1" },
			approval: "none",
		});
		expect(added.body).toMatchObject({
			server: { name: "web", headers: { Authorization: SECRET_SHOWN }, approval: "none" },
			test: { ok: true, tools: ["lookup", "create_note", "inject"] },
			reloaded: true,
			restarting: false,
			state: "connected",
			tools: ["mcp__web__lookup", "mcp__web__create_note", "mcp__web__inject"],
		});
		expect(restarts).toBe(0);
		// In place: the running agent offers the tools, and its approvals follow the server's setting.
		expect(gbot!.mcp?.tools.web).toEqual(["mcp__web__lookup", "mcp__web__create_note", "mcp__web__inject"]);
		const offered = gbot!.host.extensions.flatMap((extension) => extension.tools ?? []).map((tool) => tool.name);
		expect(offered).toContain("mcp__web__create_note");
		expect(gbot!.approvals.tools).not.toContain("mcp__web__create_note");
		expect(gbot!.approvals.tools).toContain("mcp__notes__create_note");
		const listed = (await call("GET", "/mcp")).body;
		expect(listed.manage).toBe(true);
		expect(listed.servers).toMatchObject([
			{ name: "notes", source: "config" },
			{ name: "web", source: "added", kind: "remote", state: "connected", headers: { Authorization: SECRET_SHOWN } },
		]);

		expect((await call("PUT", "/mcp/servers/notes", { url: http.url })).status).toBe(409);
		expect((await call("PUT", "/mcp/servers/x", { type: "sse", url: http.url })).status).toBe(400);
		expect((await call("DELETE", "/mcp/servers/web")).body).toEqual({
			removed: "web",
			reloaded: true,
			restarting: false,
		});
		expect((await call("DELETE", "/mcp/servers/web")).status).toBe(404);
		expect(gbot!.mcp?.tools.web).toBeUndefined();
		expect(restarts).toBe(0);
		await gbot!.close();
		await start();
		expect(gbot!.mcp?.tools.web).toBeUndefined();
	});

	it("reloads one server or all, and switches a server off and on again, keeping its settings", async () => {
		http = await startHttpServer("tok-1");
		await start({ mcp: { notes: { command: process.execPath, args: [fixture] } } });
		await call("PUT", "/mcp/servers/web", { url: http.url, headers: { Authorization: "Bearer tok-1" } });

		const one = await call("POST", "/mcp/servers/web/reload");
		expect(one.status).toBe(200);
		expect(one.body.server).toMatchObject({ name: "web", state: "connected", disabled: false });
		expect(logs.join("\n")).toContain("mcp: reloaded web");
		const all = await call("POST", "/mcp/reload");
		expect(all.body).toMatchObject({ reloaded: "all", servers: [{ name: "notes" }, { name: "web" }] });
		expect((await call("POST", "/mcp/reload", { servers: ["nope"] })).status).toBe(404);
		expect((await call("POST", "/mcp/servers/nope/reload")).status).toBe(404);

		// Off: no tools, no gates, but the entry and its secret stay.
		const off = await call("POST", "/mcp/servers/web/disable");
		expect(off.body).toMatchObject({ changed: true, server: { name: "web", state: "disabled", disabled: true } });
		expect(gbot!.mcp?.tools.web).toBeUndefined();
		expect(gbot!.approvals.tools).not.toContain("mcp__web__create_note");
		expect((await call("POST", "/mcp/servers/web/disable")).body.changed).toBe(false);
		expect((await call("POST", "/mcp/servers/web/reload")).status).toBe(409);
		const kept = JSON.parse(await readFile(join(dir, "mcp-servers", "keeper.json"), "utf8"));
		expect(kept).toEqual({
			mcpServers: { web: { url: http.url, headers: { Authorization: "${MCP_WEB_AUTHORIZATION}" } } },
			disabled: ["web"],
		});
		// A config server can be switched off too.
		await call("POST", "/mcp/servers/notes/disable");
		expect(gbot!.mcp?.tools.notes).toBeUndefined();
		expect(((await call("GET", "/mcp")).body.servers as { state: string }[]).map((s) => s.state)).toEqual([
			"disabled",
			"disabled",
		]);

		// Off survives a restart.
		await gbot!.close();
		await start();
		expect(gbot!.mcp?.tools).toEqual({});

		const on = await call("POST", "/mcp/servers/web/enable");
		expect(on.body).toMatchObject({ changed: true, server: { name: "web", state: "connected" } });
		expect(gbot!.mcp?.tools.web).toEqual(["mcp__web__lookup", "mcp__web__create_note", "mcp__web__inject"]);
		expect(gbot!.approvals.tools).toContain("mcp__web__create_note");
		await call("POST", "/mcp/servers/notes/enable");
		expect(gbot!.mcp?.tools.notes).toHaveLength(3);
		// Removing a server takes it off the list of those switched off too.
		await call("POST", "/mcp/servers/web/disable");
		await call("DELETE", "/mcp/servers/web");
		expect(JSON.parse(await readFile(join(dir, "mcp-servers", "keeper.json"), "utf8"))).toEqual({ mcpServers: {} });
	});

	it("/mcp in gbot attach lists the servers, reloads them, and switches one off and on", async () => {
		http = await startHttpServer("tok-1");
		await start({ mcp: { notes: { command: process.execPath, args: [fixture] } } });
		await call("PUT", "/mcp/servers/web", { url: http.url, headers: { Authorization: "Bearer tok-1" } });
		vi.spyOn(console, "log").mockImplementation(() => {});
		const notes: string[] = [];
		const note = AttachView.prototype.note;
		vi.spyOn(AttachView.prototype, "note").mockImplementation(function (this: AttachView, text: string) {
			notes.push(stripTerminalSequences(text));
			note.call(this, text);
		});
		let input: (data: string) => void = () => {};
		const terminal = {
			start: (onInput: (data: string) => void) => {
				input = onInput;
			},
			stop: () => {},
			drainInput: async () => {},
			write: () => {},
			columns: 100,
			rows: 40,
			kittyProtocolActive: false,
			moveBy: () => {},
			hideCursor: () => {},
			showCursor: () => {},
			clearLine: () => {},
			clearFromCursor: () => {},
			clearScreen: () => {},
			setTitle: () => {},
			setProgress: () => {},
			setProgramStatus: () => {},
		} as unknown as Terminal;
		const done = runAttach({ url: gbot!.api.url, token: TOKEN, terminal });
		const until = async (check: () => boolean, what: string) => {
			const deadline = Date.now() + 5_000;
			while (!check()) {
				if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
		};
		await until(() => notes.some((text) => text.startsWith("attached to")), "the attach");
		const enter = (text: string) => {
			for (const char of text) input(char);
			input("\r");
		};
		enter("/mcp");
		await until(() => notes.some((text) => text.startsWith("MCP servers:")), "the list");
		const list = notes.find((text) => text.startsWith("MCP servers:")) as string;
		expect(list).toMatch(/notes\s+connected\s+3 tools\s+local, config/);
		expect(list).toMatch(/web\s+connected\s+3 tools\s+remote/);

		enter("/mcp disable web");
		await until(() => gbot!.mcp?.status.web?.state === "disabled", "web off");
		expect(gbot!.mcp?.tools.web).toBeUndefined();
		enter("/mcp enable web");
		await until(() => gbot!.mcp?.status.web?.state === "connected", "web on");
		enter("/mcp reload");
		await until(() => logs.some((line) => line.includes("reloaded all servers")), "the reload");
		enter("/mcp disable");
		await until(() => notes.includes("/mcp disable needs a name"), "the refusal");
		input("\x04");
		expect(await done).toBe(0);
	});

	it("starts the agent when a kept server cannot be, and says why", async () => {
		await start();
		await call("PUT", "/mcp/servers/later", { url: "https://a.example/mcp", headers: { X: "${NOT_SET_ANYWHERE}" } });
		await gbot!.close();
		await start();
		const servers = (await call("GET", "/mcp")).body.servers as { name: string; state: string; error?: string }[];
		expect(servers).toMatchObject([{ name: "later", state: "error" }]);
		expect(servers[0]?.error).toContain("${NOT_SET_ANYWHERE} has no value");
		expect(logs.join("\n")).toContain("mcp: later not started");
	});

	it("answers 404 for an agent without MCP, and checks a server without adding it to the agent", async () => {
		config = resolveConfig({ agent, storage: dir, http: { listen: "127.0.0.1:0", token: TOKEN } }, dir);
		await start();
		expect((await call("GET", "/mcp")).status).toBe(404);
		const checked = await Mcp.test("notes", { command: process.execPath, args: [fixture] });
		expect(checked.ok && checked.tools.map((tool) => tool.name)).toEqual(["lookup", "create_note", "inject"]);
		expect(await Mcp.test("down", { url: "http://127.0.0.1:1/mcp" }, 3000)).toMatchObject({ ok: false });
	});
});
