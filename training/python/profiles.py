# Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

"""What the trainer needs to know about a model family, in one place: prep.py and train.py take --profile.

A profile names the base model, the chat template the model is served with (the one prep.py renders through and
merge embeds), the modules LoRA goes on, how the model loads, how its tool calls are rendered (so prep.py can check
each completion carries every call), and the converter's flags. Adding a family is adding a Profile here and its
template file next to this one.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path

HERE = Path(__file__).resolve().parent


@dataclass(frozen=True)
class Profile:
    name: str
    #: The Hugging Face model trained from.
    base: str
    #: The served chat template, a file next to this one; None renders with the tokenizer's own.
    template: str | None
    #: A regex that peft matches in full against module names.
    target_modules: str
    #: "image-text" loads with AutoModelForImageTextToText (a vision tower plus the language model), "causal" with
    #: AutoModelForCausalLM.
    model_class: str
    #: The text that ends each turn; every completion must end with it.
    end: str
    #: The start of an assistant message as the template renders it.
    assistant_head: str
    #: One tool call block as the template renders it, with groups `name` and `params`; None skips the check.
    tool_call: re.Pattern | None = None
    #: One parameter inside `params`, with group `key`.
    tool_param: re.Pattern | None = None
    #: Rewrite rendered tool-call parameters to JSON literals (True -> true, drop None), for templates that write
    #: Python reprs through a `string` filter.
    json_literals: bool = False
    #: The model's alias prefix on llama-server (local/<alias>-<name>).
    alias: str = ""
    #: Flags for llama.cpp's convert_hf_to_gguf.py.
    convert_flags: tuple[str, ...] = ()
    #: Files copied from the base repo into the merged model.
    base_files: tuple[str, ...] = field(default=())
    #: Sampling flags for llama-server, from the model card's non-thinking recommendations.
    sampling: tuple[str, ...] = ()
    #: The base model's GGUF on the GPU machine, served by round.sh's `serve baseline`; empty means set GBOT_BASE_GGUF.
    base_gguf: str = ""
    #: The folder under a run that holds this profile's rendered rows (prep.py writes it, train.py reads it); each
    #: family renders the same records differently, so each has its own. Empty means train-<name>.
    rows: str = ""

    def template_path(self) -> Path | None:
        return HERE / self.template if self.template else None

    def rows_dir(self, run: Path) -> Path:
        return run / (self.rows or f"train-{self.name}")


QWEN35 = Profile(
    name="qwen3.5",
    base="Qwen/Qwen3.5-9B",
    template="chat_template.qwen3.5.jinja",
    # Qwen3_5ForConditionalGeneration: 24 gated-delta linear-attention layers (in_proj_qkv, in_proj_z, out_proj) and
    # 8 full-attention layers (q/k/v/o_proj), MLPs everywhere, inside model.language_model. The vision tower and the
    # MTP head stay frozen; in_proj_a and in_proj_b are tiny gate projections, left alone. The usual q,k,v,o list
    # would miss three quarters of the attention layers.
    target_modules=(
        r"model\.language_model\.layers\.\d+\."
        r"(self_attn\.(q_proj|k_proj|v_proj|o_proj)"
        r"|linear_attn\.(in_proj_qkv|in_proj_z|out_proj)"
        r"|mlp\.(gate_proj|up_proj|down_proj))"
    ),
    model_class="image-text",
    end="<|im_end|>",
    assistant_head="<|im_start|>assistant\n",
    tool_call=re.compile(
        r"<tool_call>\n<function=(?P<name>[^>\n]+)>\n(?P<params>.*?)</function>\n</tool_call>", re.S
    ),
    tool_param=re.compile(r"<parameter=(?P<key>[^>\n]+)>\n(?P<value>.*?)\n</parameter>\n", re.S),
    json_literals=True,
    alias="qwen3.5-9b",
    # Qwen3.5 carries an MTP head that the merged model has no weights for; without --no-nextn the GGUF expects
    # them and llama-server refuses it.
    convert_flags=("--no-nextn",),
    base_files=("preprocessor_config.json", "video_preprocessor_config.json"),
    sampling=("--temp", "0.7", "--top-p", "0.8", "--top-k", "20", "--min-p", "0", "--presence-penalty", "1.5"),
    base_gguf="~/unsloth/Qwen3.5-9B-GGUF/Qwen3.5-9B-UD-Q8_K_XL.gguf",
    rows="train",  # the first family, before there were others
)

NEMOTRON3_NANO_4B = Profile(
    name="nemotron-3-nano-4b",
    base="nvidia/NVIDIA-Nemotron-3-Nano-4B-BF16",
    # The repo's own template is the served one: merge leaves it in place and the converter carries it into the GGUF.
    template=None,
    # NemotronHForCausalLM (nemotron_h, built into transformers 5): 42 blocks, each a single `mixer`, laid out by
    # hybrid_override_pattern as 21 Mamba-2, 4 attention (q/k/v/o_proj) and 17 MLP (up_proj, down_proj; relu2, no
    # gate). transformers 5 names them model.layers.N (the checkpoint says backbone.layers.N). On the Mamba layers
    # only in_proj takes LoRA: the fused mamba_ssm kernel reads out_proj.weight directly, so peft refuses an adapter
    # there. conv1d, A_log, D, dt_bias and the norms stay frozen.
    target_modules=(
        r"(?:backbone|model)\.layers\.\d+\.mixer\.(q_proj|k_proj|v_proj|o_proj|in_proj|up_proj|down_proj)"
    ),
    model_class="causal",
    end="<|im_end|>",
    # Thinking off, the generation prompt ends with an empty `<think></think>` (no newlines), so a tool-call completion
    # starts with "\n<tool_call>" and a text one with the text.
    assistant_head="<|im_start|>assistant\n",
    # The same XML tool calls as Qwen3.5 (vLLM's qwen3_coder parser), with Python reprs through `| string`.
    tool_call=QWEN35.tool_call,
    tool_param=QWEN35.tool_param,
    json_literals=True,
    alias="nemotron-3-nano-4b",
    sampling=("--temp", "0.6", "--top-p", "0.95"),
    # The base's own files over what transformers 5 saves, for llama.cpp's converter (transformers 4): its config.json
    # keeps hybrid_override_pattern (transformers 5 writes layers_block_type, and the converter then takes every layer
    # for Mamba), and its tokenizer files are ones transformers 4 can read. The weights' names and shapes are the same.
    base_files=("config.json", "tokenizer_config.json", "special_tokens_map.json"),
)

PROFILES = {p.name: p for p in (QWEN35, NEMOTRON3_NANO_4B)}


def profile(name: str) -> Profile:
    try:
        return PROFILES[name]
    except KeyError:
        raise SystemExit(f"no profile {name!r}; there are: {', '.join(PROFILES)}") from None


if __name__ == "__main__":  # round.sh reads a profile's serving facts as shell assignments
    import shlex
    import sys

    prof = profile(sys.argv[1] if len(sys.argv) > 1 else "qwen3.5")
    for key, value in {
        "ALIAS": prof.alias,
        "CONVERT_FLAGS": " ".join(prof.convert_flags),
        "SAMPLING": " ".join(prof.sampling),
        "PROFILE_BASE_GGUF": prof.base_gguf,
        "ROWS": prof.rows or f"train-{prof.name}",
        "PROFILE_HF_BASE": prof.base,
    }.items():
        print(f"{key}={shlex.quote(value)}")
