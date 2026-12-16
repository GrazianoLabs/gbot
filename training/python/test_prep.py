# Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

"""Tests of prep.py's pure parts (no transformers needed): python3 -m unittest discover -s training/python"""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

import prep


def record(session: str, first: str, *, agent: str = "mail-assistant", turn: int = 0) -> dict:
    return {
        "messages": [
            {"role": "system", "content": "You are an agent."},
            {"role": "user", "content": first},
            {"role": "assistant", "content": "ok"},
        ],
        "tools": [],
        "metadata": {"agent": agent, "session_id": session, "turn_index": turn},
    }


class SplitTest(unittest.TestCase):
    def test_replays_of_one_turn_share_a_group(self):
        # gbot eval replay writes one session per sample: <suite>:<case>:<sample>.
        a = record("replay:turn-7:0", "Is the fix in?")
        b = record("replay:turn-7:1", "Is the fix in?")
        c = record("replay:turn-8:0", "What's the weather?")
        self.assertEqual(prep.split_key(a, "opening"), prep.split_key(b, "opening"))
        self.assertNotEqual(prep.split_key(a, "opening"), prep.split_key(c, "opening"))
        self.assertNotEqual(prep.split_key(a, "session"), prep.split_key(b, "session"))

    def test_the_agent_is_part_of_the_group(self):
        a = record("s1", "hello", agent="mail-assistant")
        b = record("s2", "hello", agent="researcher")
        self.assertNotEqual(prep.split_key(a, "opening"), prep.split_key(b, "opening"))

    def test_dev_takes_whole_groups(self):
        records = [record(f"r:{n % 10}:{k}", f"question {n % 10}") for n in range(10) for k in range(4)]
        dev = prep.split_dev(records, 0.2, 0, "opening")
        self.assertEqual(len(dev), 2)
        for key in dev:
            members = [r for r in records if prep.split_key(r, "opening") == key]
            self.assertEqual(len(members), 4)


class RecordsTest(unittest.TestCase):
    def test_load_records_numbers_them_and_reads_sft_chat(self):
        with tempfile.TemporaryDirectory() as dir:
            (Path(dir) / "sft_chat").mkdir()
            lines = [json.dumps(record("b", "two")), json.dumps(record("a", "one")), ""]
            (Path(dir) / "sft_chat" / "shard-0.jsonl").write_text("\n".join(lines))
            recs = prep.load_records(Path(dir))
        self.assertEqual([r["metadata"]["session_id"] for r in recs], ["a", "b"])
        self.assertEqual([r["metadata"]["record"] for r in recs], [0, 1])

    def test_normalise_parses_string_arguments(self):
        msgs = [
            {"role": "assistant", "content": None, "tool_calls": [{"function": {"name": "f", "arguments": '{"x": 1}'}}]},
            {"role": "assistant", "content": "", "tool_calls": [{"function": {"name": "g", "arguments": "nope"}}]},
        ]
        out, problems = prep.normalise(msgs)
        self.assertEqual(out[0]["content"], "")
        self.assertEqual(out[0]["tool_calls"][0]["function"]["arguments"], {"x": 1})
        self.assertEqual(problems, ["arguments not JSON: g"])
        self.assertEqual(msgs[0]["tool_calls"][0]["function"]["arguments"], '{"x": 1}')  # the input is left alone


class ToolCallTest(unittest.TestCase):
    COMPLETION = (
        "<tool_call>\n<function=search>\n<parameter=query>\ntinyparse\n</parameter>\n"
        "<parameter=archived>\nFalse\n</parameter>\n<parameter=limit>\nNone\n</parameter>\n"
        "</function>\n</tool_call><|im_end|>"
    )
    MESSAGE = {"tool_calls": [{"function": {"name": "search", "arguments": {"query": "tinyparse", "archived": False, "limit": None}}}]}

    def test_check_calls_accepts_a_full_render(self):
        self.assertIsNone(prep.check_calls(self.COMPLETION, self.MESSAGE))

    def test_check_calls_names_a_missing_call(self):
        two = {"tool_calls": self.MESSAGE["tool_calls"] * 2}
        self.assertEqual(prep.check_calls(self.COMPLETION, two), "tool_call_render: 1 blocks for 2 calls")

    def test_clean_params_writes_json_literals_and_drops_nulls(self):
        out = prep.clean_params(self.COMPLETION, self.MESSAGE)
        self.assertIn("<parameter=archived>\nfalse\n</parameter>\n", out)
        self.assertNotIn("limit", out)
        self.assertTrue(out.endswith("</tool_call><|im_end|>"))





class ProfileTest(unittest.TestCase):
    def test_qwen_profile_has_its_template_and_targets(self):
        from profiles import profile

        prof = profile("qwen3.5")
        self.assertTrue(prof.template_path().is_file())
        self.assertIn("linear_attn", prof.target_modules)
        self.assertEqual(prof.convert_flags, ("--no-nextn",))

    def test_a_profile_without_a_tool_call_pattern_checks_only_the_end(self):
        import dataclasses

        from profiles import QWEN35

        plain = dataclasses.replace(QWEN35, tool_call=None, tool_param=None, json_literals=False)
        two = {"tool_calls": ToolCallTest.MESSAGE["tool_calls"] * 2}
        self.assertIsNone(prep.check_calls(ToolCallTest.COMPLETION, two, plain))
        self.assertEqual(prep.clean_params(ToolCallTest.COMPLETION, two, plain), ToolCallTest.COMPLETION)
        self.assertEqual(prep.check_calls("<tool_call>…", two, plain), "tool_call_render: no end token")

    def test_nemotron_checks_and_cleans_its_tool_calls(self):
        from profiles import NEMOTRON3_NANO_4B, profile

        prof = profile("nemotron-3-nano-4b")
        self.assertIs(prof, NEMOTRON3_NANO_4B)
        self.assertIsNone(prof.template_path())
        self.assertEqual(prof.model_class, "causal")
        self.assertIn("config.json", prof.base_files)  # the converter needs hybrid_override_pattern
        # Thinking off, the completion follows "<think></think>": a newline, the calls, a newline, the end token.
        completion = "\n" + ToolCallTest.COMPLETION.replace("</tool_call><|im_end|>", "</tool_call>\n<|im_end|>")
        self.assertIsNone(prep.check_calls(completion, ToolCallTest.MESSAGE, prof))
        out = prep.clean_params(completion, ToolCallTest.MESSAGE, prof)
        self.assertIn("<parameter=archived>\nfalse\n</parameter>\n", out)
        self.assertNotIn("limit", out)
        self.assertTrue(out.endswith("</tool_call>\n<|im_end|>"))

    def test_nemotron_targets_the_mixer_projections_lora_can_reach(self):
        import re

        from profiles import NEMOTRON3_NANO_4B

        pattern = re.compile(NEMOTRON3_NANO_4B.target_modules)
        for name in ("in_proj", "q_proj", "o_proj", "up_proj", "down_proj"):
            self.assertTrue(pattern.fullmatch(f"model.layers.12.mixer.{name}"), name)
            self.assertTrue(pattern.fullmatch(f"backbone.layers.12.mixer.{name}"), name)
        # The fused Mamba kernel reads out_proj.weight directly, bypassing any adapter.
        for name in ("model.layers.3.mixer.out_proj", "model.layers.0.mixer.conv1d", "model.embeddings", "lm_head"):
            self.assertFalse(pattern.fullmatch(name), name)


class LayoutTest(unittest.TestCase):
    def test_each_profile_renders_into_its_own_folder(self):
        from profiles import NEMOTRON3_NANO_4B, QWEN35

        run = Path("/data/r1")
        self.assertEqual(QWEN35.rows_dir(run), run / "train")
        self.assertEqual(NEMOTRON3_NANO_4B.rows_dir(run), run / "train-nemotron-3-nano-4b")

    def test_checkpoints_scale_with_the_run(self):
        import argparse

        import train

        args = argparse.Namespace(save_steps=0, grad_accum=8, epochs=1.0)
        self.assertEqual(train.save_steps(args, 396), 7)  # 50 steps: about 8 checkpoints
        self.assertEqual(train.save_steps(args, 80), 5)  # never closer than 5 steps
        self.assertEqual(train.save_steps(argparse.Namespace(save_steps=200, grad_accum=8, epochs=1.0), 396), 200)


if __name__ == "__main__":
    unittest.main()
