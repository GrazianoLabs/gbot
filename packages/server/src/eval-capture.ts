// `gbot eval capture <turn>`: turn a live turn, such as one the owner rated badly, into an eval case, so the bad answer
// becomes a regression test. See "Feedback and online evaluation" in docs/PROGRAMMERS_MANUAL.md.
import type { Rollout } from "./rollouts.ts";

export interface CaptureOptions {
	/** The agent's name in the config. */
	readonly agent: string;
	/** How the suite file imports the config, such as `./gbot.config.ts`. */
	readonly configImport: string;
	/** User messages before the turn's own to send first, to rebuild the conversation. Default 2. */
	readonly context?: number;
}

/**
 * The rollout a turn names: its index in the agent's main conversation (`12`), the router's ID of a message it
 * answered (`telegram:4711`), or `entry:<id>` for its input entry.
 */
export function findTurn(rollouts: readonly Rollout[], turn: string): Rollout | undefined {
	const main = rollouts.filter((rollout) => rollout.gbot.helper === undefined);
	if (/^\d+$/.test(turn)) return main.find((rollout) => rollout.gbot.turn_index === Number(turn));
	const entry = /^entry:(\d+)$/.exec(turn);
	if (entry !== null) return main.find((rollout) => rollout.gbot.input_entry_id === Number(entry[1]));
	return main.find((rollout) => rollout.gbot.message_ids?.includes(turn));
}

/**
 * A suite file with one case for the turn: its message after the `context` user messages before it, the answer it
 * gave and its reward as comments, and a grader stub to fill in. The agent's memory, files and routines at the time
 * are not captured.
 */
export function captureCase(rollout: Rollout, options: CaptureOptions): string {
	const users = rollout.responses_create_params.input
		.filter((item) => item.type === "message" && item.role === "user")
		.map((item) => (item.content as { text?: string }[]).map((part) => part.text ?? "").join(""));
	const context = options.context ?? 2;
	const inputs = users.slice(Math.max(0, users.length - 1 - context));
	const answer = rollout.response.output
		.filter((item) => item.type === "message" && item.role === "assistant")
		.map((item) => (item.content as { text?: string }[]).map((part) => part.text ?? "").join(""))
		.at(-1);
	const gbot = rollout.gbot;
	const id = `turn-${gbot.turn_index}`;
	const rated =
		rollout.reward === null
			? "no reward"
			: `reward ${rollout.reward} (${gbot.reward?.source ?? "eval"}${notes(rollout)})`;
	const comment = (text: string) =>
		text
			.split("\n")
			.map((line) => `\t\t\t\t// ${line}`.trimEnd())
			.join("\n");
	const name = JSON.stringify(options.agent);
	return `// Captured with \`gbot eval capture\` from ${options.agent}'s turn ${gbot.turn_index} (${gbot.started_at}), ${rated}.
// The case sends the turn's message after the ${inputs.length - 1} messages before it, to a fresh agent. The agent's memory, files and
// routines at that time are not captured: add a \`setup\` if the answer depends on them. Then replace the grader stub.
import { agentConfigs, answered, configuredAgent, defineSuite } from "@gbot/server";
import config from ${JSON.stringify(options.configImport)};

const entry = agentConfigs(config).find((item) => item.agent.name === ${name});
if (entry === undefined) throw new Error("the config has no agent " + ${name});

export default defineSuite({
	name: ${JSON.stringify(`${options.agent}-captured`)},
	agent: configuredAgent(entry),
	cases: [
		{
			id: ${JSON.stringify(id)},
			input: ${JSON.stringify(inputs, null, "\t").replaceAll("\n", "\n\t\t\t")},
			graders: [
				answered(),
				// TODO: what a good answer does, such as answerIncludes("..."), toolCalled("...") or judge("...").
				// The answer it gave:
${comment(answer ?? "(no answer)")}
			],
		},
	],
});
`;
}

function notes(rollout: Rollout): string {
	const words = (rollout.gbot.reward?.signals ?? [])
		.filter((signal) => signal.kind !== "judge" && signal.note !== undefined)
		.map((signal) => JSON.stringify(signal.note));
	return words.length === 0 ? "" : `: ${words.join(", ")}`;
}
