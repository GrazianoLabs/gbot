// Run the gbot server for ./gbot.config.ts in this process and use its API the way a client would: post a message and
// wait for the answer, send a retry that is dropped, and send three quick messages over the WebSocket that the router
// batches into one input. The WebSocket is the one built into Node 22, as in a browser. With ANTHROPIC_API_KEY set it
// talks to Claude; otherwise to an offline echo model.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { echoModels, loadConfig, type RouterEvent, startGbot } from "@gbot/server";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const config = await loadConfig(join(import.meta.dirname, "..", "gbot.config.ts"));
const echo = echoModels();
const storage = await mkdtemp(join(tmpdir(), "gbot-http-api-"));
const gbot = await startGbot(
	{
		...config,
		...(live ? {} : { model: echo.model }),
		storage, // a fresh directory, so each run starts a new conversation
		http: { listen: "127.0.0.1:0" }, // any free port, and a new random token
	},
	live ? {} : { models: echo.models },
);
const { url, token } = gbot.api;
console.log(`serving ${gbot.host.agent.name} on ${url}`);

async function api(path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
	const response = await fetch(`${url}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return { status: response.status, body: await response.json() };
}

try {
	// 1. Post a message and wait for its answer.
	const asked = await api("/v1/messages", { id: "q-1", text: "What is a durable workflow?", wait: true });
	console.log(`POST /v1/messages -> ${asked.status} ${JSON.stringify(asked.body)}`);

	// 2. The client retries with the same ID: the router knows it, and nothing is asked twice.
	const retried = await api("/v1/messages", { id: "q-1", text: "What is a durable workflow?" });
	console.log(`retry -> ${retried.status} ${JSON.stringify(retried.body)}`);

	// 3. Three quick messages over the WebSocket become one input; the answer comes back as an event.
	const socket = new WebSocket(`${url.replace("http", "ws")}/v1/events?token=${token}`);
	await new Promise((done, fail) => {
		socket.addEventListener("open", done, { once: true });
		socket.addEventListener("error", fail, { once: true });
	});
	const answer = new Promise<RouterEvent>((done) =>
		socket.addEventListener("message", ({ data }) => {
			const event = JSON.parse(String(data)) as RouterEvent;
			if (event.type === "answer") done(event);
		}),
	);
	for (const [id, text] of [
		["w-1", "Name a planet."],
		["w-2", "And a moon of it."],
		["w-3", "One word each."],
	]) {
		socket.send(JSON.stringify({ type: "message", id, text }));
	}
	const event = await answer;
	if (event.type === "answer") console.log(`ws answer for ${event.ids.join(", ")}: ${JSON.stringify(event.text)}`);
	socket.close();

	// 4. The transcript has each input and answer once.
	const { body } = await api("/v1/transcript");
	const items = (body as { items: { role: string }[] }).items;
	console.log(`transcript: ${items.map((item) => item.role).join(", ")}`);
} finally {
	await gbot.close();
	await rm(storage, { recursive: true, force: true });
}
