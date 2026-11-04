# Fine-tuning rounds

`round.sh` runs one round of fine-tuning an open-weights Qwen3.5 model on gbot's training data, on a GPU machine
reached over ssh. gbot does not ship a trainer: the script drives a toolchain already on that machine.

- A prep script, `sft_train_prep.py`, renders chat records (`messages`, `tools`, `metadata`) into prompt and
  completion text with the model's own chat template, and can check the rendering against llama-server.
- A trainer, `sft_train.py`, runs QLoRA with Unsloth and TRL. It picks the best checkpoint by dev loss and merges it.
- llama.cpp's `convert_hf_to_gguf.py` converts the merged model, and `llama-server` serves it.

The defaults fit the machine this was written for (`genai`). Set the `GBOT_TRAIN_*` variables listed at the top of
`round.sh` to use another one.

## A round

Run it from a machine with ssh access to the GPU machine, such as the one `gbot serve` runs on:

```bash
gbot export --until 2026-11-25 --sft --include-model 'claude-*' --unrated judge --max-tokens 12000 --out live.jsonl
gbot eval replay --until 2026-11-25 --variants claude-sonnet-5-5,openai/gpt-5.4-mini --k 4
gbot export --from .eval/<agent>-replay-matrix-<time>/<variant>/rollouts.jsonl --sft --include-model 'claude-*' --out replay.jsonl
cat live.jsonl replay.jsonl > round1.jsonl

training/round.sh push round1.jsonl gbot-r1     # copies it to <data>/gbot-r1/sft_chat/shard-0.jsonl
training/round.sh prep gbot-r1                  # renders train.jsonl and dev.jsonl (CPU)
training/round.sh status                        # GPU, disk, what serves the port
training/round.sh train r1 gbot-r1 --yes        # about an hour on the GPU, in the background
training/round.sh pick r1 gbot-r1 --yes         # once it has finished: dev loss per checkpoint, merge the best
training/round.sh convert r1                    # merged weights to qwen3.5-9b-r1-Q8_0.gguf (CPU)
training/round.sh serve r1 --yes                # serves local/qwen3.5-9b-r1 on port 8002
gbot eval sweep evals/*.ts --replay --since 2026-11-25 --variants local/qwen3.5-9b-r1,claude-haiku-5-5
training/round.sh serve baseline --yes          # the base model, for its column of the sweep
training/round.sh clean r1 --yes                # frees the merged weights and checkpoints, keeps the adapter and GGUF
```

- The sweep reaches the served model through `providers` in `gbot.config.ts`: a `local` server at
  `http://192.168.1.50:8002/v1` listing the aliases `qwen3.5-9b` (the baseline) and `qwen3.5-9b-r1`.
  [examples/live-agent-evals/sweep.config.ts](../examples/live-agent-evals/sweep.config.ts) is one. llama-server
  reads `LLAMA_API_KEY` from its environment and then refuses requests without it, so when the GPU machine's shell
  sets it, set the same `LLAMA_API_KEY` where the sweep runs.
- Two 9B models do not fit on a 16 GB card together, so the sweep runs once per served model. `serve` replaces only a
  server that `round.sh` started (it keeps a pid file) and refuses when something else serves the port.
- `train`, `serve` and `stop` load the GPU, so they need `--yes`. `train` also refuses while anything else uses the
  GPU, or when less than `GBOT_MIN_FREE_GB` (default 40) is free on the disk. A round needs about 28 GB: 18 GB for
  the merged weights and 9.5 GB for the GGUF.
- `--dry-run` prints the commands each step would run on the GPU machine, without ssh.
- The prep script trains the last turn of each record, which is how `gbot export --sft` writes them: one record per
  turn, with the conversation before it as the prompt. `metadata.session_id` keeps a conversation's turns, or an eval
  sample's, on the same side of the train/dev split.
- `prep gbot-r1 --check-template` also compares a sample of the rendered prompts with what the model on the port
  renders. Serve the baseline first.

See "Training an open-weights model" in [docs/PROGRAMMERS_MANUAL.md](../docs/PROGRAMMERS_MANUAL.md).
