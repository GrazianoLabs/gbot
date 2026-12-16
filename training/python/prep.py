#!/usr/bin/env python3
# Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

"""Render gbot's SFT export into prompt/completion rows for training an open-weights model.

Reads the chat records `gbot export --sft` writes ({messages, tools, metadata}: a system message, the conversation,
assistant messages with tool_calls, tool results, the final text) and renders each one through the chat template the
model is served with, exactly as llama.cpp renders it, so the trained model generates what it will be asked to
generate.

One example per assistant STEP of a record's last turn. The prompt is the conversation up to that step plus the
generation prompt (thinking off: ``<|im_start|>assistant\\n<think>\\n\\n</think>\\n\\n`` on Qwen3.5); the completion is
what the teacher produced at that step, a tool call block or the text, ending with ``<|im_end|>``. A turn that called a
tool and then answered gives two examples. Earlier turns of a conversation are not targets here: gbot exports each
turn as its own record. The trainer puts the loss on the completion only.

What the template does that a trainer must not get wrong: tool calls are rendered as XML
(``<tool_call>\\n<function=NAME>\\n<parameter=KEY>\\nVALUE\\n</parameter>…``), and only when ``arguments`` is a
mapping; the records carry it as a JSON string, as OpenAI does, so it is parsed here first. Scalar values go through
the template's ``string`` filter, so a boolean in a HISTORY call is ``False`` and a null ``None``, as llama.cpp
renders them too; the prompts keep that, being what the model is shown. The COMPLETIONS write JSON literals
(``false``) instead, which llama.cpp parses back to typed arguments (``False`` would reach the tools as a string),
and leave null-valued parameters out. Every assistant message after the last user message is rendered with the empty
think block that ends the generation prompt; each example is checked for that.

Outputs, in --out (default <run>/train/):
  train.jsonl, dev.jsonl   {"prompt", "completion", "n_tokens", "n_prompt_tokens", "n_completion_tokens",
                            "boundary_ok", "metadata": {...}}
  dropped.jsonl            the examples that failed a check, with the reason
  prep-summary.json        counts, token percentiles, drops by reason
  chat_template.jinja      the template the examples were rendered with

The train/dev split groups records by the conversation's opening user message (--split-by opening, the default), so
the turns of one conversation, and the replays of one live turn to several teacher models, land on the same side.
--split-by session groups by metadata.session_id instead, which keeps a replay's samples apart: dev then shares
prompts with train and its loss flatters the model.

The template is the --profile's (profiles.py; qwen3.5 by default: chat_template.qwen3.5.jinja), the one train.py embeds
in the merged model, so what is trained, what is converted and what is served agree. The tool-call notes above are
Qwen3.5's; another profile names its own rendering, or skips the call check. Needs ``transformers`` (the tokenizer of --base).
--server checks a sample of prompts against a llama.cpp server's /apply-template, the rendering that matters.

  python prep.py --run ~/gbot-sft/data/gbot-r1
  python prep.py --run ~/gbot-sft/data/gbot-r1 --limit 50 --show 3
  python prep.py --run ~/gbot-sft/data/gbot-r1 --server http://127.0.0.1:8002
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import os
import random
import sys
import time
import urllib.error
import urllib.request
from collections import Counter
from pathlib import Path

from profiles import QWEN35, PROFILES, Profile, profile


# ---- records ----------------------------------------------------------------------------------------------------
def record_files(run: Path) -> list[Path]:
    """<run>/sft_chat/*.jsonl (where round.sh push puts them), else <run>/*.jsonl."""
    files = sorted((run / "sft_chat").glob("*.jsonl"))
    return files or sorted(run.glob("*.jsonl"))


def load_records(run: Path) -> list[dict]:
    recs = []
    for p in record_files(run):
        for n, line in enumerate(p.read_text(encoding="utf-8").splitlines(), 1):
            if not line.strip():
                continue
            try:
                r = json.loads(line)
            except ValueError:
                print(f"unreadable line {p.name}:{n}", file=sys.stderr)
                continue
            r.setdefault("metadata", {})
            r["metadata"].setdefault("session_id", f"{p.stem}:{n}")
            r["metadata"].setdefault("turn_index", 0)
            recs.append(r)
    recs.sort(key=lambda r: (r["metadata"]["session_id"], r["metadata"]["turn_index"]))
    for i, r in enumerate(recs):
        r["metadata"]["record"] = i
    return recs


def normalise(messages: list[dict]) -> tuple[list[dict], list[str]]:
    """The record's messages as the template expects them: arguments as mappings (values untouched, so the template's
    `string` filter writes True/False/None exactly as llama.cpp does), string content. Returns the problems met."""
    out, problems = copy.deepcopy(messages), []
    for m in out:
        if m.get("content") is None:
            m["content"] = ""
        for call in m.get("tool_calls") or []:
            fn = call.get("function") or {}
            args = fn.get("arguments")
            if isinstance(args, str):
                try:
                    args = json.loads(args) if args.strip() else {}
                except ValueError:
                    problems.append(f"arguments not JSON: {fn.get('name')}")
                    args = {}
            if not isinstance(args, dict):
                problems.append(f"arguments not an object: {fn.get('name')}")
                args = {}
            fn["arguments"] = args
    return out, problems


def split_key(record: dict, by: str) -> str:
    """What keeps records together in the split: the agent and the conversation's opening user message, or the
    record's session_id."""
    meta = record["metadata"]
    if by == "session":
        return str(meta["session_id"])
    first = next((m for m in record.get("messages") or [] if m.get("role") == "user"), {})
    content = first.get("content")
    text = content if isinstance(content, str) else json.dumps(content, sort_keys=True)
    return f"{meta.get('agent', '')}:" + hashlib.sha256((text or "").encode()).hexdigest()[:16]


def split_dev(records: list[dict], dev_frac: float, seed: int, by: str) -> set[str]:
    """The split keys that go to dev."""
    keys = sorted({split_key(r, by) for r in records})
    random.Random(seed).shuffle(keys)
    return set(keys[: round(len(keys) * dev_frac)])


# ---- rendering ---------------------------------------------------------------------------------------------------
def render(tok, messages: list[dict], tools: list[dict], generation_prompt: bool) -> str:
    return tok.apply_chat_template(
        messages, tools=tools or None, tokenize=False, add_generation_prompt=generation_prompt, enable_thinking=False
    )


def common_prefix_len(a: str, b: str) -> int:
    n = min(len(a), len(b))
    i = 0
    while i < n and a[i] == b[i]:
        i += 1
    return i


def check_calls(completion: str, message: dict, prof: Profile = QWEN35) -> str | None:
    """The rendered calls must carry every call of the message, in order, with every argument; returns the first
    problem or None. A profile without a tool-call pattern only checks the end token."""
    expected = [c.get("function") or {} for c in message.get("tool_calls") or []]
    if expected and not completion.endswith(prof.end):
        return "tool_call_render: no end token"
    if prof.tool_call is None or prof.tool_param is None:
        return None
    found = [(m.group("name"), m.group("params")) for m in prof.tool_call.finditer(completion)]
    if len(found) != len(expected):
        return f"tool_call_render: {len(found)} blocks for {len(expected)} calls"
    for (name, params), fn in zip(found, expected):
        if name != fn.get("name"):
            return f"tool_call_render: name {name!r} != {fn.get('name')!r}"
        keys = [m.group("key") for m in prof.tool_param.finditer(params)]
        if keys != list((fn.get("arguments") or {}).keys()):
            return f"tool_call_render: parameters {keys} != {list((fn.get('arguments') or {}).keys())}"
    return None


def clean_params(completion: str, message: dict, prof: Profile = QWEN35) -> str:
    """The target's tool-call parameters as they should be generated: booleans as JSON literals, which llama.cpp parses
    back to typed values, and null-valued parameters left out ("None" as text would reach the tool as a string)."""
    if not prof.json_literals or prof.tool_call is None:
        return completion
    calls = [c.get("function") or {} for c in message.get("tool_calls") or []]
    out, pos = [], 0
    for m, fn in zip(prof.tool_call.finditer(completion), calls):
        params = m.group("params")
        for k, v in (fn.get("arguments") or {}).items():
            if v is None:
                params = params.replace(f"<parameter={k}>\nNone\n</parameter>\n", "", 1)
            elif isinstance(v, bool):
                params = params.replace(
                    f"<parameter={k}>\n{v}\n</parameter>\n", f"<parameter={k}>\n{json.dumps(v)}\n</parameter>\n", 1
                )
        out.append(completion[pos : m.start("params")] + params)
        pos = m.end("params")
    return "".join(out) + completion[pos:]


def examples_for(tok, record: dict, max_tokens: int, prof: Profile = QWEN35) -> tuple[list[dict], list[dict]]:
    """Prompt/completion pairs for the assistant steps of the record's last turn; the dropped ones carry a reason."""
    meta = record["metadata"]
    msgs, problems = normalise(record["messages"])
    tools = record.get("tools") or []
    kept, dropped = [], []
    base = {
        "record": meta["record"],
        "session_id": meta["session_id"],
        "turn_index": meta["turn_index"],
        "agent": meta.get("agent"),
        "models": meta.get("models"),
    }
    if problems:
        dropped.append({**base, "reason": "; ".join(problems)})
        return kept, dropped
    users = [i for i, m in enumerate(msgs) if m["role"] == "user"]
    if not users or msgs[0]["role"] != "system":
        dropped.append({**base, "reason": "no user message" if not users else "system message not first"})
        return kept, dropped
    last_user = users[-1]
    steps = [j for j in range(last_user + 1, len(msgs)) if msgs[j]["role"] == "assistant"]
    for n_step, j in enumerate(steps):
        info = {**base, "step": n_step, "n_steps": len(steps)}
        before = render(tok, msgs[:j], tools, generation_prompt=False)
        prompt = render(tok, msgs[:j], tools, generation_prompt=True)
        full = render(tok, msgs[: j + 1], tools, generation_prompt=False)
        if not full.startswith(before) or not prompt.startswith(before):
            dropped.append({**info, "reason": "template not prefix-stable"})
            continue
        gen_tail, body = prompt[len(before) :], full[len(before) :]
        cut = common_prefix_len(body, gen_tail)
        if cut < len(prof.assistant_head) or not body.startswith(prof.assistant_head):
            dropped.append({**info, "reason": "rendered message does not start with the assistant head"})
            continue
        think_ok = cut == len(gen_tail)  # the message carries the think block the prompt ends with
        completion = body[cut:].rstrip("\n")
        if not completion.endswith(prof.end):
            dropped.append({**info, "reason": "completion does not end with the end token"})
            continue
        if completion == prof.end:
            dropped.append({**info, "reason": "empty completion"})
            continue
        problem = check_calls(completion, msgs[j], prof)
        if problem:
            dropped.append({**info, "reason": problem})
            continue
        completion = clean_params(completion, msgs[j], prof)
        ids_p = tok(prompt, add_special_tokens=False).input_ids
        ids_c = tok(completion, add_special_tokens=False).input_ids
        ids_all = tok(prompt + completion, add_special_tokens=False).input_ids
        boundary_ok = ids_all[: len(ids_p)] == ids_p and ids_all[len(ids_p) :] == ids_c
        n = len(ids_all)
        kind = "tool_call" if msgs[j].get("tool_calls") else "text"
        if kind == "tool_call" and (msgs[j].get("content") or "").strip():
            kind = "text+tool_call"
        if n > max_tokens:
            dropped.append({**info, "reason": f"over max tokens: {n}", "n_tokens": n})
            continue
        kept.append(
            {
                "prompt": prompt,
                "completion": completion,
                "n_tokens": n,
                "n_prompt_tokens": len(ids_p),
                "n_completion_tokens": len(ids_c),
                "boundary_ok": boundary_ok,
                "metadata": {**info, "kind": kind, "think_block_ok": think_ok},
            }
        )
    return kept, dropped


# ---- the live server's rendering ----------------------------------------------------------------------------------
def server_prompt(server: str, key: str | None, messages: list[dict], tools: list[dict]) -> str:
    """What llama.cpp would feed the model for these messages: its /apply-template, thinking off as gbot asks."""
    body = json.dumps(
        {"messages": messages, "tools": tools or None, "chat_template_kwargs": {"enable_thinking": False}}
    ).encode()
    headers = {"Content-Type": "application/json", **({"Authorization": f"Bearer {key}"} if key else {})}
    req = urllib.request.Request(server.rstrip("/") + "/apply-template", data=body, headers=headers)
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read())["prompt"]


def check_server(server: str, key: str | None, records: list[dict], examples: list[dict], sample: int, seed: int) -> dict:
    """Compare a sample of the prompts with the server's rendering of the same messages (the records' own chat shape,
    string arguments and all: what gbot sends). Reports mismatches and the first difference."""
    picks = random.Random(seed).sample(examples, k=min(sample, len(examples)))
    out = {"checked": 0, "mismatched": 0, "errors": 0}
    for ex in picks:
        m = ex["metadata"]
        rec = records[m["record"]]
        msgs = rec["messages"]
        last_user = max(i for i, x in enumerate(msgs) if x["role"] == "user")
        steps = [j for j in range(last_user + 1, len(msgs)) if msgs[j]["role"] == "assistant"]
        j = steps[m["step"]]
        try:
            theirs = server_prompt(server, key, msgs[:j], rec.get("tools") or [])
        except (urllib.error.URLError, KeyError, ValueError) as e:
            out["errors"] += 1
            out.setdefault("first_error", f"{type(e).__name__}: {e}"[:200])
            continue
        out["checked"] += 1
        if theirs != ex["prompt"]:
            out["mismatched"] += 1
            if "first_diff" not in out:
                i = common_prefix_len(theirs, ex["prompt"])
                out["first_diff"] = {
                    "session_id": m["session_id"],
                    "turn_index": m["turn_index"],
                    "step": m["step"],
                    "at": i,
                    "server": theirs[max(0, i - 80) : i + 160],
                    "ours": ex["prompt"][max(0, i - 80) : i + 160],
                }
    return out


# ---- report -------------------------------------------------------------------------------------------------------
def pct(values: list[int], q: float) -> int:
    if not values:
        return 0
    s = sorted(values)
    return s[min(len(s) - 1, int(round(q * (len(s) - 1))))]


def summarise(train: list[dict], dev: list[dict], dropped: list[dict], records: int, groups: int, dev_groups: int) -> dict:
    allx = train + dev
    n_tok = [e["n_tokens"] for e in allx]
    n_c = [e["n_completion_tokens"] for e in allx]
    return {
        "records": records,
        "split_groups": groups,
        "dev_groups": dev_groups,
        "examples": {"train": len(train), "dev": len(dev)},
        "by_kind": dict(Counter(e["metadata"]["kind"] for e in allx)),
        "by_agent": dict(Counter(str(e["metadata"]["agent"]) for e in allx)),
        "steps_per_turn": dict(Counter(e["metadata"]["n_steps"] for e in allx if e["metadata"]["step"] == 0)),
        "tokens": {
            "p50": pct(n_tok, 0.5),
            "p90": pct(n_tok, 0.9),
            "max": max(n_tok, default=0),
            "total": sum(n_tok),
            "completion_p50": pct(n_c, 0.5),
            "completion_max": max(n_c, default=0),
            "completion_total": sum(n_c),
        },
        "boundary_mismatch": sum(not e["boundary_ok"] for e in allx),
        "think_block_mismatch": sum(not e["metadata"]["think_block_ok"] for e in allx),
        "dropped": dict(Counter(d["reason"].split(":")[0] for d in dropped)),
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--run", type=Path, required=True, help="a directory of `gbot export --sft` files (or its sft_chat/)")
    ap.add_argument("--out", type=Path, help="default <run>/train for qwen3.5, <run>/train-<profile> for others")
    ap.add_argument("--profile", default="qwen3.5", choices=sorted(PROFILES), help="the model family (profiles.py)")
    ap.add_argument("--base", help="the model whose tokenizer renders the examples (default: the profile's)")
    ap.add_argument("--template", type=Path, help="the chat template (default: the profile's)")
    ap.add_argument("--dev-frac", type=float, default=0.05, help="share of split groups held out for dev loss")
    ap.add_argument("--split-by", choices=["opening", "session"], default="opening")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument(
        "--max-tokens",
        type=int,
        default=16384,
        help="drop longer examples (prompt + completion); each one carries n_tokens, so the trainer can cut lower",
    )
    ap.add_argument("--limit", type=int, help="only the first N records (a quick look)")
    ap.add_argument("--show", type=int, default=0, help="print N examples (prompt tail and completion)")
    ap.add_argument("--server", help="a llama.cpp server URL: compare a sample of prompts with its /apply-template")
    ap.add_argument("--server-key", default=os.environ.get("LLAMA_API_KEY"), help="its API key (default $LLAMA_API_KEY)")
    ap.add_argument("--server-sample", type=int, default=40)
    args = ap.parse_args()
    prof = profile(args.profile)
    out = args.out or prof.rows_dir(args.run)
    args.base = args.base or prof.base
    args.template = args.template or prof.template_path()

    try:
        from transformers import AutoTokenizer
    except ImportError:
        raise SystemExit("needs transformers: activate the training venv (training/setup.sh makes it)")
    tok = AutoTokenizer.from_pretrained(args.base)
    tok = tok.tokenizer if hasattr(tok, "tokenizer") else tok
    if args.template:
        tok.chat_template = args.template.read_text(encoding="utf-8")
    if not tok.chat_template:
        raise SystemExit(f"{args.base} has no chat template; give --template")

    records = load_records(args.run)
    if not records:
        raise SystemExit(f"no records in {args.run} (sft_chat/*.jsonl or *.jsonl)")
    if args.limit:
        records = records[: args.limit]
    dev_keys = split_dev(records, args.dev_frac, args.seed, args.split_by)
    keys = {split_key(r, args.split_by) for r in records}

    t0 = time.monotonic()
    train, dev, dropped = [], [], []
    for n, r in enumerate(records, 1):
        kept, bad = examples_for(tok, r, args.max_tokens, prof)
        (dev if split_key(r, args.split_by) in dev_keys else train).extend(kept)
        dropped.extend(bad)
        if n % 200 == 0:
            print(
                f"{n}/{len(records)} records, {len(train) + len(dev)} examples, {len(dropped)} dropped, "
                f"{time.monotonic() - t0:.0f}s",
                file=sys.stderr,
            )

    out.mkdir(parents=True, exist_ok=True)
    for name, rows in (("train.jsonl", train), ("dev.jsonl", dev), ("dropped.jsonl", dropped)):
        (out / name).write_text("".join(json.dumps(x, ensure_ascii=False) + "\n" for x in rows), encoding="utf-8")
    (out / "chat_template.jinja").write_text(tok.chat_template, encoding="utf-8")
    summary = summarise(train, dev, dropped, len(records), len(keys), len(dev_keys & keys))
    summary.update(
        profile=prof.name,
        base=args.base,
        template=str(args.template or "tokenizer's"),
        split_by=args.split_by,
        max_tokens=args.max_tokens,
    )
    if args.server and (train or dev):
        summary["server_check"] = check_server(
            args.server, args.server_key, records, train + dev, args.server_sample, args.seed
        )
    (out / "prep-summary.json").write_text(json.dumps(summary, indent=1, ensure_ascii=False), encoding="utf-8")

    for ex in (train + dev)[: args.show]:
        print("=" * 100)
        print("…" + ex["prompt"][-300:])
        print("-" * 40, "completion", ex["metadata"]["kind"], f"({ex['n_completion_tokens']} tokens)")
        print(ex["completion"])
    print(json.dumps(summary, indent=1, ensure_ascii=False))
    print(f"→ {out}/ (train.jsonl, dev.jsonl, dropped.jsonl, prep-summary.json, chat_template.jinja)")
    if summary["boundary_mismatch"] or summary["think_block_mismatch"]:
        print("WARNING: boundary or think-block mismatches; read prep-summary.json before training", file=sys.stderr)
    sc = summary.get("server_check")
    if sc and (sc["mismatched"] or sc["errors"]):
        print(
            f"WARNING: server check: {sc['mismatched']} prompts differ from the server's rendering, "
            f"{sc['errors']} errors; see prep-summary.json",
            file=sys.stderr,
        )


if __name__ == "__main__":
    main()
