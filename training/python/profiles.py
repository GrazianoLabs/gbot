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

    def template_path(self) -> Path | None:
        return HERE / self.template if self.template else None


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
)

PROFILES = {p.name: p for p in (QWEN35,)}


def profile(name: str) -> Profile:
    try:
        return PROFILES[name]
    except KeyError:
        raise SystemExit(f"no profile {name!r}; there are: {', '.join(PROFILES)}") from None
