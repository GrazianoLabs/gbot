# Fine-tuning rounds

gbot ships a trainer for open-weights models, in `training/python`. What it needs to know about a model family is a
profile in `profiles.py`: the base model, the served chat template, the LoRA target modules, how tool calls render, the
converter's flags and llama-server's alias and sampling. There are two:

| Profile | Base | Notes |
|---|---|---|
| `qwen3.5` (default) | `Qwen/Qwen3.5-9B` | Loads as image-text; LoRA on the gated-delta and attention layers and the MLPs; served with Unsloth's template (`chat_template.qwen3.5.jinja`); converts with `--no-nextn` |
| `nemotron-3-nano-4b` | `nvidia/NVIDIA-Nemotron-3-Nano-4B-BF16` | A Mamba-2 hybrid (`nemotron_h`): LoRA on the Mamba `in_proj` (its `out_proj` feeds a fused kernel that bypasses adapters), the four attention layers and the MLPs; trains as 16-bit LoRA (the BF16 base does not load in 4 bits), about 12.4 GB on a 16 GB GPU; the repo's own template; NVIDIA Nemotron Open Model License. Without `mamba-ssm` in the venv the Mamba layers train on slower PyTorch code |

`prep.py` and `train.py` take `--profile`; `round.sh` reads `GBOT_TRAIN_PROFILE`. Adding a family is adding a
`Profile` (and its template file, if the repo's own is not the served one).


- `prep.py` renders `gbot export --sft` records (`messages`, `tools`, `metadata`) into prompt and completion text
  with the chat template the model is served with, one example per assistant step of
  each record's last turn. It splits train and dev by the conversation's opening message, so the replays of one live
  turn to several teachers stay on one side. With `--server` it checks the rendering against llama-server.
- `train.py` runs QLoRA with Unsloth and TRL (`check`, `dry-run`, `train`), then, each in a process of its own,
  scores the checkpoints on dev loss and merges the best (`pick --merge`) or merges one adapter (`merge`). The
  merged model carries the same chat template, so what is trained, converted and served agree. Each family renders
  the same records differently, so `prep.py` writes a profile's rows to a folder of its own (`<run>/train` for
  `qwen3.5`, `<run>/train-<profile>` for the others), and `train.py` reads that folder. Checkpoints are saved about
  eight times per run (`--save-steps 0`, the default), so `pick` has something to choose from in a short run too.
- llama.cpp's `convert_hf_to_gguf.py` converts the merged model (with the profile's flags), and `llama-server` serves it.

`setup.sh`, run on the GPU machine, makes what they need under `~/gbot-train`: a training venv (torch for CUDA 12.6,
Unsloth, TRL, peft and the linear-attention kernels, versions pinned in `python/requirements-train.txt`), a CPU venv
for the converter, and llama.cpp at a pinned commit with llama-server built for CUDA. It needs uv, git, cmake and the
CUDA toolkit's nvcc.

```bash
git clone https://github.com/marcoeg/gbot && cd gbot
training/setup.sh check          # GPU, driver, nvcc, uv, what is installed
training/setup.sh all            # about 15 GB; the base model (19 GB) downloads on first use
```

`round.sh` runs a round step by step. On the GPU machine, from a gbot checkout, set `GBOT_TRAIN_HOST=local` and it
runs each step there with this checkout's trainer. From another machine it reaches the GPU machine over ssh
(`GBOT_TRAIN_HOST`, default `marco@192.168.1.50`) and copies `training/setup.sh` and `training/python` to
`~/gbot-train/src` there before each step that uses them. Either way it prints every command it runs. A machine set
up by hand can keep its own venvs and llama.cpp: set `GBOT_TRAIN_VENV`, `GBOT_CONVERT_VENV` and `GBOT_LLAMA_CPP`
(genai has a converter venv in `~/sft/.convert` and llama.cpp in `~/Development/voice-agent/llama.cpp`). The
`GBOT_TRAIN_*` variables are listed at the top of `round.sh`.

The sweeps (`gbot eval sweep`) need Node 22 and pnpm where they run. genai's system Node is older, so it has Node 22
in `~/.local/node22` (the linux-x64 tarball from nodejs.org): put `~/.local/node22/bin` first on `PATH` for them.

## A round

Export on the machine `gbot serve` runs on (it has the agent's storage), then run the rest on the GPU machine with
`GBOT_TRAIN_HOST=local`, or from the serve machine over ssh:

```bash
gbot export --until 2026-11-25 --sft --include-model 'claude-*' --unrated judge --max-tokens 12000 --out live.jsonl
gbot eval replay --until 2026-11-25 --variants claude-sonnet-5-5,openai/gpt-5.4-mini --k 4
gbot export --from .eval/<agent>-replay-matrix-<time>/<variant>/rollouts.jsonl --sft --include-model 'claude-*' --out replay.jsonl
cat live.jsonl replay.jsonl > round1.jsonl

training/round.sh setup --yes                   # once: or run training/setup.sh all on the GPU machine
training/round.sh push round1.jsonl gbot-r1     # copies it to <data>/gbot-r1/sft_chat/shard-0.jsonl
training/round.sh prep gbot-r1                  # renders train.jsonl and dev.jsonl (CPU)
training/round.sh status                        # GPU, disk, what serves the port
training/round.sh train r1 gbot-r1 --yes        # about an hour on the GPU, in the background
training/round.sh pick r1 gbot-r1 --yes         # once it has finished: dev loss per checkpoint, merge the best
training/round.sh convert r1                    # merged weights to qwen3.5-9b-r1-Q8_0.gguf (CPU)
training/round.sh serve r1 --yes                # serves local/qwen3.5-9b-r1 on port 8002
gbot eval sweep evals/*.ts --replay --since 2026-11-25 --variants local/qwen3.5-9b-r1,claude-haiku-5-5
training/round.sh convert baseline             # the profile's base model to <out>/base/<alias>-Q8_0.gguf (CPU)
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
- `--dry-run` prints the commands each step would run on the GPU machine, without running them.
- `serve` needs `LLAMA_API_KEY` for llama-server. When the shell lacks it (a tmux or ssh shell often does), it takes
  that one line from `~/.env` on the GPU machine, and it refuses to start a server without a key.
- `prep.py` trains the last turn of each record, which is how `gbot export --sft` writes them: one record per turn,
  with the conversation before it as the prompt. Records with the same agent and opening user message share a side
  of the train/dev split: a conversation's turns, and the samples of a replayed turn (`--split-by session` splits by
  `metadata.session_id` instead, which lets dev share prompts with train).
- `prep gbot-r1 --check-template` also compares a sample of the rendered prompts with what the model on the port
  renders (with `LLAMA_API_KEY` from the GPU machine's environment, if the server wants a key).

## By hand on the GPU machine

What `round.sh` runs, typed on the GPU machine from a gbot checkout, with the venvs `setup.sh` made:

```bash
source ~/gbot-train/.venv/bin/activate
python training/python/prep.py --run ~/gbot-sft/data/gbot-r1
python training/python/train.py check --run ~/gbot-sft/data/gbot-r1
python training/python/train.py dry-run --run ~/gbot-sft/data/gbot-r1 --out ~/gbot-sft/models/r1
nohup python training/python/train.py train --run ~/gbot-sft/data/gbot-r1 --out ~/gbot-sft/models/r1 > ~/gbot-sft/models/r1.log 2>&1 &
python training/python/train.py pick ~/gbot-sft/models/r1 --run ~/gbot-sft/data/gbot-r1 --merge
~/gbot-train/.convert/bin/python ~/gbot-train/llama.cpp/convert_hf_to_gguf.py ~/gbot-sft/models/r1/merged \
  --outtype q8_0 --no-nextn --outfile ~/gbot-sft/models/r1/qwen3.5-9b-r1-Q8_0.gguf
~/gbot-train/llama.cpp/build/bin/llama-server -m ~/gbot-sft/models/r1/qwen3.5-9b-r1-Q8_0.gguf --alias qwen3.5-9b-r1 \
  -ngl 99 -c 32768 -np 4 --kv-unified --jinja --reasoning off --port 8002 --host 0.0.0.0
```

- `--kv-unified` lets the four parallel requests share the 32k context; without it each one gets 8k, and a long
  researcher turn overflows.
- `--no-nextn` is required: Qwen3.5 has an MTP head that the merged model carries no weights for, and without the flag
  the GGUF expects them and llama-server refuses it.

## Another model family

`GBOT_TRAIN_PROFILE=nemotron-3-nano-4b` runs the same round on NVIDIA Nemotron 3 Nano 4B; the rows go to
`<run>/train-nemotron-3-nano-4b`, the model is served as `local/nemotron-3-nano-4b-<name>`, and its baseline is
converted with `round.sh convert baseline`. What the first Nemotron round needed:

- **mamba-ssm**, for the fused Mamba-2 kernels (without it the Mamba layers train on slow PyTorch code). Releases up
  to 2.3.2.post1 compile with `-std=c++17`, and torch 2.14's headers need C++20, so build it from the sdist with
  that flag changed, for your GPU's architecture only (about 10 minutes for sm_89 with nvcc 12.2):

  ```bash
  cd ~/gbot-train/src && ~/gbot-train/.venv/bin/pip download --no-deps --no-binary :all: mamba-ssm==2.3.2.post1
  tar xzf mamba_ssm-2.3.2.post1.tar.gz && cd mamba_ssm-2.3.2.post1
  sed -i 's/-std=c++17/-std=c++20/g' setup.py
  CUDA_HOME=/usr/local/cuda-12.2 PATH=/usr/local/cuda-12.2/bin:$PATH MAMBA_FORCE_BUILD=TRUE TORCH_CUDA_ARCH_LIST=8.9 \
    uv pip install --python ~/gbot-train/.venv/bin/python --no-build-isolation .
  ```
- **16-bit LoRA.** Unsloth does not load the BF16 checkpoint in 4 bits, so it trains as LoRA on the 16-bit weights:
  about 12.4 GB on a 16 GB GPU and 33 s per step at round 1's sizes.
- **The merged model as the converter wants it.** transformers 5 saves a `config.json` the converter misreads (every
  layer as Mamba) and tokenizer files it cannot read, so `merge` copies the base's `config.json`,
  `tokenizer_config.json` and `special_tokens_map.json` over them (the profile's `base_files`).

See "Training an open-weights model" in [docs/PROGRAMMERS_MANUAL.md](../docs/PROGRAMMERS_MANUAL.md).
