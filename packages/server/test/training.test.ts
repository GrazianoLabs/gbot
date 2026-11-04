import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vitest";
import {
	approxTokens,
	cleanTurn,
	judgeUnrated,
	ROLLOUT_SCHEMA,
	type Rollout,
	sftExamples,
	trainingRollouts,
	trainingStats,
} from "../src/index.ts";

/** A one-request turn: the user asks `question`, `model` answers `answer`. */
function turn(
	index: number,
	question: string,
	answer: string,
	options: {
		readonly model?: string;
		readonly reward?: number | null;
		readonly toolErrors?: number;
		readonly unanswered?: boolean;
	} = {},
): Rollout {
	const model = options.model ?? "gpt-5.4-mini";
	return {
		schema: ROLLOUT_SCHEMA,
		responses_create_params: {
			input: [
				{ type: "message", role: "developer", content: [{ type: "input_text", text: "Be brief." }] },
				{ type: "message", role: "user", content: [{ type: "input_text", text: question }] },
			],
			tools: [{ type: "function", name: "lookup", description: "Look up", parameters: { type: "object" } }],
			model,
			parallel_tool_calls: true,
		},
		response: {
			id: `resp_${index}`,
			object: "response",
			created_at: 0,
			model,
			status: "completed",
			output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: answer }] }],
			usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 } },
		},
		reward: options.reward ?? null,
		agent_ref: { type: "responses_api_agents", name: "helper" },
		gbot: {
			agent: "helper",
			conversation_id: "main",
			turn_index: index,
			input_entry_id: index,
			trigger: "message",
			channels: ["telegram"],
			started_at: "2026-11-04T00:00:00.000Z",
			ended_at: "2026-11-04T00:00:01.000Z",
			compacted: false,
			requests: [
				{
					model,
					finish_reason: "stop",
					at: "2026-11-04T00:00:01.000Z",
					input_tokens: 10,
					output_tokens: 5,
					cache_read_tokens: 0,
					cache_write_tokens: 0,
					cost_usd: 0,
				},
			],
			signals: {
				tool_calls: 0,
				tool_errors: options.toolErrors ?? 0,
				unanswered: options.unanswered ?? false,
				error: false,
			},
			email_bodies_dropped: false,
		},
	};
}

describe("training data from live traffic", () => {
	it("keeps Claude's turns only for the models or patterns given", () => {
		const rollouts = [
			turn(0, "a", "A", { model: "claude-haiku-5-5" }),
			turn(1, "b", "B", { model: "claude-sonnet-5-5" }),
			turn(2, "c", "C", { model: "grok-4.3" }),
		];
		expect(trainingRollouts(rollouts).kept.map((r) => r.gbot.turn_index)).toEqual([2]);
		expect(
			trainingRollouts(rollouts, { includeModels: ["claude-haiku-5-5"] }).kept.map((r) => r.gbot.turn_index),
		).toEqual([0, 2]);
		const all = trainingRollouts(rollouts, { includeModels: ["claude-*"] });
		expect(all.kept).toHaveLength(3);
		expect(all.leftOut).toBe(0);
		// A pattern matches whole IDs only, and its dots are literal.
		expect(trainingRollouts(rollouts, { includeModels: ["claude"] }).kept).toHaveLength(1);
		expect(trainingRollouts(rollouts, { includeModels: ["claude-haiku-5.5"] }).kept).toHaveLength(1);
	});

	it("keeps unrated turns with clean signals, drops long ones and duplicates, and counts what it kept", () => {
		const rollouts = [
			turn(0, "When do you open?", "At 9.", { reward: 1 }),
			turn(1, "And close?", "At 5."),
			turn(2, "Weather?", "Error.", { toolErrors: 1 }),
			turn(3, "Hmm", "", { unanswered: true }),
			turn(4, "Wrong", "Sorry.", { reward: 0 }),
			turn(5, "And close?", "At 5."),
			turn(6, "Essay", "x".repeat(4000)),
		];
		expect(rollouts.map(cleanTurn)).toEqual([true, true, false, false, true, true, true]);
		expect(sftExamples(rollouts, 0.8).map((e) => e.metadata.turn_index)).toEqual([0]);
		const examples = sftExamples(rollouts, { unrated: "clean", maxTokens: 500 });
		expect(examples.map((e) => e.metadata.turn_index)).toEqual([0, 1]);
		expect(examples.map((e) => e.metadata.reward_source)).toEqual(["eval", "clean"]);
		expect(examples[1]?.metadata.reward).toBeNull();
		expect(examples[1]?.metadata.session_id).toBe("helper::main");
		expect(examples[0]?.metadata.tokens).toBe(approxTokens(examples[0] as (typeof examples)[0]));
		expect(sftExamples(rollouts, { unrated: "clean", maxTokens: 500, dedupe: false })).toHaveLength(3);
		const stats = trainingStats(examples);
		expect(stats.examples).toBe(2);
		expect(stats.models).toEqual({ "gpt-5.4-mini": 2 });
		expect(stats.sources).toEqual({ eval: 1, clean: 1 });
		expect(stats.tokens.max).toBeGreaterThanOrEqual(stats.tokens.median);
	});

	it("judges only the unrated turns and makes the score their reward", async () => {
		const faux = fauxProvider({ provider: "anthropic", models: [{ id: "claude-sonnet-5-5" }] });
		const verdict = (score: number) =>
			fauxAssistantMessage(JSON.stringify({ criteria: [{ name: "rubric", score, reason: `scored ${score}` }] }));
		faux.setResponses([verdict(0.9), verdict(0.2)]);
		const models = createModels();
		models.setProvider(faux.provider);
		const rollouts = [turn(0, "a", "A", { reward: 1 }), turn(1, "b", "B"), turn(2, "c", "C")];
		const result = await judgeUnrated(rollouts, "Answers well.", models, { concurrency: 1, now: () => 0 });
		expect(result.judged).toBe(2);
		expect(result.rollouts.map((r) => r.reward)).toEqual([1, 0.9, 0.2]);
		expect(result.rollouts[1]?.gbot.reward?.source).toBe("judge");
		expect(result.rollouts[1]?.gbot.reward?.signals[0]?.note).toBe("rubric 0.9: scored 0.9");
		expect(result.rollouts[0]).toBe(rollouts[0]);
		const examples = sftExamples(result.rollouts, 0.8);
		expect(examples.map((e) => [e.metadata.turn_index, e.metadata.reward_source])).toEqual([
			[0, "eval"],
			[1, "judge"],
		]);
	});
});
