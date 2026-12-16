#!/usr/bin/env python3
# Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

"""Verifiable rewards for RL on gbot's tasks: score a model's completion against what a verified turn did.

`gbot export --rlvr` writes one task per step of a turn that passed its checks (reward 1 by default): {messages,
tools, reference, metadata}, where reference is {"tool_calls": [{"name", "arguments"}]} or {"content": text}.
`train.py grpo` renders each task's messages as the prompt, samples a group of completions, and rewards each with
score() below; GRPO then moves the policy toward the completions that scored above their group's mean.

The reward is a program, not a judge, so it is cheap and the same every time:
  - a tool-call reference: 0 without a call; per reference call, in order, 0.5 for the right tool and up to 0.5 more
    for its arguments (each argument 1 when equal, 0.25 when present with another value, 0 when missing); extra calls
    scale the score down; a call where a text answer was expected scores 0.
  - a text reference: 1 for a text answer without a tool call (its wording is not checked: the eval's graders judged
    the answer, and the policy should not be pushed toward one phrasing), 0 for a tool call or an empty answer.

Free-text arguments (a search query, an email body) rarely match exactly; the small credit for a present argument
keeps those steps from scoring like a wrong tool. Strings compare after trimming and folding case and runs of whitespace; numbers by value.

The completion is the text the model generated after the generation prompt, as TRL decodes it (special tokens such as
<|im_end|> skipped). Tool calls are read with the profile's pattern (Qwen3.5's and Nemotron's XML), and a parameter's
value is parsed as JSON when it is JSON, as llama.cpp does.

  python rlvr.py score tasks.jsonl completions.jsonl   # score saved completions: one {"completion"} per task line
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

from profiles import QWEN35, Profile


def parse_calls(completion: str, prof: Profile = QWEN35) -> list[dict]:
    """The tool calls in a completion, as [{"name", "arguments"}], values parsed as JSON where they are JSON."""
    if prof.tool_call is None or prof.tool_param is None:
        return []
    calls = []
    for m in prof.tool_call.finditer(answer_part(completion)):
        args = {}
        for p in prof.tool_param.finditer(m.group("params")):
            value = p.group("value")
            try:
                args[p.group("key")] = json.loads(value)
            except ValueError:
                args[p.group("key")] = value
        calls.append({"name": m.group("name").strip(), "arguments": args})
    return calls


def answer_part(completion: str) -> str:
    """The completion after any think block (a model with thinking on writes one first)."""
    return completion.rsplit("</think>", 1)[-1]


def _norm(value):
    if isinstance(value, str):
        return re.sub(r"\s+", " ", value.strip()).casefold()
    if isinstance(value, bool) or value is None:
        return value
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, list):
        return [_norm(v) for v in value]
    if isinstance(value, dict):
        return {k: _norm(v) for k, v in value.items()}
    return value


def _same(a, b) -> bool:
    # A string parameter that holds a number ("3") equals the number 3: the template writes both the same way.
    if isinstance(a, str) and isinstance(b, (int, float)) and not isinstance(b, bool):
        try:
            return float(a) == float(b)
        except ValueError:
            return False
    if isinstance(b, str) and isinstance(a, (int, float)) and not isinstance(a, bool):
        return _same(b, a)
    return _norm(a) == _norm(b)


def call_score(found: dict, expected: dict) -> float:
    if found["name"] != expected["name"]:
        return 0.0
    want = expected.get("arguments") or {}
    if not want:
        return 1.0 if not found["arguments"] else 0.75
    got = found["arguments"]
    parts = [1.0 if k in got and _same(got[k], v) else 0.25 if k in got else 0.0 for k, v in want.items()]
    return 0.5 + 0.5 * sum(parts) / len(parts)


def score(completion: str, reference: dict, prof: Profile = QWEN35) -> float:
    """From 0 to 1: how well a completion matches the reference step. See the module docstring."""
    calls = parse_calls(completion, prof)
    expected = reference.get("tool_calls")
    if expected:
        if not calls:
            return 0.0
        total = sum(call_score(f, e) for f, e in zip(calls, expected)) / len(expected)
        return total * min(1.0, len(expected) / len(calls))
    text = answer_part(completion)
    if calls or (prof.tool_call is not None and "<tool_call>" in text):
        return 0.0
    return 1.0 if text.replace(prof.end, "").strip() else 0.0


def reward_func(prof: Profile):
    """A TRL reward function: (prompts, completions, reference=[...]) -> [float]. The dataset's `reference` column
    holds each task's reference as JSON text."""

    def rlvr_reward(prompts, completions, reference, **_):
        out = []
        for completion, ref in zip(completions, reference):
            text = completion if isinstance(completion, str) else (completion[-1].get("content") or "")
            out.append(score(text, json.loads(ref) if isinstance(ref, str) else ref, prof))
        return out

    return rlvr_reward


def load_tasks(paths: list[Path]) -> list[dict]:
    """The tasks in `gbot export --rlvr` files (or directories of them: *.jsonl, rlvr/*.jsonl)."""
    tasks = []
    for path in paths:
        files = sorted([*path.glob("*.jsonl"), *path.glob("rlvr/*.jsonl")]) if path.is_dir() else [path]
        for file in files:
            for line in file.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    task = json.loads(line)
                    if "reference" in task and "messages" in task:
                        tasks.append(task)
    return tasks


def main() -> None:
    if len(sys.argv) != 4 or sys.argv[1] != "score":
        raise SystemExit("usage: rlvr.py score TASKS.jsonl COMPLETIONS.jsonl")
    tasks = load_tasks([Path(sys.argv[2])])
    completions = [json.loads(line)["completion"] for line in Path(sys.argv[3]).read_text().splitlines() if line]
    scores = [score(c, t["reference"]) for c, t in zip(completions, tasks)]
    for s in scores:
        print(f"{s:.3f}")
    print(f"mean {sum(scores) / max(1, len(scores)):.3f} over {len(scores)}", file=sys.stderr)


if __name__ == "__main__":
    main()
