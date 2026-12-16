# Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

"""Tests of rlvr.py's verifier (no transformers needed): python3 -m unittest discover -s training/python"""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

import rlvr
from profiles import NEMOTRON3_NANO_4B


def call(name: str, **params) -> str:
    body = "".join(f"<parameter={k}>\n{v}\n</parameter>\n" for k, v in params.items())
    return f"<tool_call>\n<function={name}>\n{body}</function>\n</tool_call>"


SEARCH = {"tool_calls": [{"name": "search", "arguments": {"query": "Lisbon weather", "limit": 3}}]}


class ScoreTest(unittest.TestCase):
    def test_the_same_call_scores_one(self):
        self.assertEqual(rlvr.score(call("search", query="Lisbon weather", limit=3), SEARCH), 1.0)

    def test_strings_fold_case_and_space_and_numbers_compare_by_value(self):
        self.assertEqual(rlvr.score(call("search", query="  lisbon   Weather", limit="3.0"), SEARCH), 1.0)

    def test_another_value_gets_a_quarter_credit_for_that_argument(self):
        self.assertEqual(rlvr.score(call("search", query="weather in Lisbon", limit=3), SEARCH), 0.8125)

    def test_a_missing_argument_gets_none(self):
        self.assertEqual(rlvr.score(call("search", query="Lisbon weather"), SEARCH), 0.75)

    def test_the_wrong_tool_or_no_call_scores_zero(self):
        self.assertEqual(rlvr.score(call("send_email", to="a@b.c"), SEARCH), 0.0)
        self.assertEqual(rlvr.score("It is sunny in Lisbon.", SEARCH), 0.0)

    def test_extra_calls_scale_the_score_down(self):
        both = call("search", query="Lisbon weather", limit=3) + "\n" + call("search", query="Porto", limit=3)
        self.assertEqual(rlvr.score(both, SEARCH), 0.5)

    def test_a_text_reference_wants_a_text_answer(self):
        ref = {"content": "It is sunny."}
        self.assertEqual(rlvr.score("Sunny, 24 °C.<|im_end|>", ref), 1.0)
        self.assertEqual(rlvr.score(call("search", query="x", limit=1), ref), 0.0)
        self.assertEqual(rlvr.score("<|im_end|>", ref), 0.0)

    def test_a_think_block_is_skipped_and_json_values_are_parsed(self):
        ref = {"tool_calls": [{"name": "set", "arguments": {"on": True, "tags": ["a", "b"]}}]}
        text = "<think>\nmaybe set\n</think>\n\n" + call("set", on="true", tags='["a", "b"]')
        self.assertEqual(rlvr.parse_calls(text), [{"name": "set", "arguments": {"on": True, "tags": ["a", "b"]}}])
        self.assertEqual(rlvr.score(text, ref, NEMOTRON3_NANO_4B), 1.0)

    def test_the_reward_function_reads_the_reference_column(self):
        f = rlvr.reward_func(NEMOTRON3_NANO_4B)
        scores = f(["p", "p"], [call("search", query="Lisbon weather", limit=3), "no"], [json.dumps(SEARCH)] * 2)
        self.assertEqual(scores, [1.0, 0.0])

    def test_load_tasks_reads_files_and_directories(self):
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "rlvr").mkdir()
            line = json.dumps({"messages": [], "tools": [], "reference": SEARCH, "metadata": {}})
            (Path(d) / "rlvr" / "a.jsonl").write_text(line + "\n" + line + "\n")
            (Path(d) / "sft.jsonl").write_text(json.dumps({"messages": [], "tools": []}) + "\n")
            self.assertEqual(len(rlvr.load_tasks([Path(d)])), 2)


class GrpoSettingsTest(unittest.TestCase):
    def test_a_micro_batch_is_one_prompts_group_and_lr_defaults_low(self):
        import train

        args = train.parser().parse_args(["grpo", "--tasks", "t.jsonl", "--out", "o", "--group", "6"])
        args.lora_alpha, args.lr = None, None
        args.command = "grpo"
        args.lr = args.lr or (5e-6 if args.command == "grpo" else 2e-4)
        kw = train.grpo_kwargs(args, Path("o"), 160)
        self.assertEqual((kw["per_device_train_batch_size"], kw["num_generations"]), (6, 6))
        self.assertEqual(kw["beta"], 0.0)
        self.assertEqual(kw["learning_rate"], 5e-6)
        self.assertEqual(kw["save_steps"], 5)  # 160 tasks / 8 = 20 steps, eight checkpoints at least 5 apart

    def test_grpo_config_maps_renamed_settings_and_drops_optional_ones(self):
        import dataclasses

        import train

        @dataclasses.dataclass
        class GRPOConfig:  # transformers 5: warmup_steps only, and no max_prompt_length
            warmup_steps: float = 0
            beta: float = 0.04
            mask_truncated_completions: bool = False

        cfg = train.grpo_config(GRPOConfig, warmup_ratio=0.05, beta=0.0)
        self.assertEqual((cfg.warmup_steps, cfg.beta, cfg.mask_truncated_completions), (0.05, 0.0, True))
        with self.assertRaises(SystemExit):
            train.grpo_config(GRPOConfig, no_such_setting=1)


if __name__ == "__main__":
    unittest.main()
