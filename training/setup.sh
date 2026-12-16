#!/usr/bin/env bash
# Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
#
# Set up gbot's trainer on a GPU machine: run it there, from a gbot checkout. It makes two virtualenvs with uv and
# builds llama.cpp, all under GBOT_TRAIN_HOME (default ~/gbot-train), and changes nothing outside it.
#
#   training/setup.sh [--dry-run] check     what is there: GPU, driver, nvcc, uv, the venvs, llama.cpp
#   training/setup.sh [--dry-run] train     the training venv (CUDA): torch cu126, Unsloth, TRL, peft, the kernels
#   training/setup.sh [--dry-run] convert   the converter's venv (CPU) for convert_hf_to_gguf.py
#   training/setup.sh [--dry-run] llama     llama.cpp at a pinned commit, with llama-server built for CUDA
#   training/setup.sh [--dry-run] all       train, convert and llama
#
# It needs uv (https://docs.astral.sh/uv/), git and cmake. causal-conv1d comes as a prebuilt wheel when one matches
# torch and CUDA; otherwise it compiles, with a CUDA 12 nvcc (found on PATH, in $CUDA_HOME or /usr/local/cuda-12*).
# About 15 GB of disk; the base model downloads on first use (19 GB for Qwen3.5-9B).
#
# A machine with venvs made by hand needs none of this: point round.sh at them with GBOT_TRAIN_VENV,
# GBOT_CONVERT_VENV and GBOT_LLAMA_CPP.
#
# Settings, from the environment:
#   GBOT_TRAIN_HOME     where it all goes                    ~/gbot-train
#   GBOT_TORCH_INDEX    PyTorch's wheel index                https://download.pytorch.org/whl/cu126
#   GBOT_LLAMA_COMMIT   the llama.cpp commit                 e358d59178377be4c58ba567925e05faadbccb57 (build 11340)
set -euo pipefail

HOME_DIR="${GBOT_TRAIN_HOME:-$HOME/gbot-train}"
TORCH_INDEX="${GBOT_TORCH_INDEX:-https://download.pytorch.org/whl/cu126}"
LLAMA_COMMIT="${GBOT_LLAMA_COMMIT:-e358d59178377be4c58ba567925e05faadbccb57}"
HERE="$(cd "$(dirname "$0")" && pwd)"
# uv's installer puts it in ~/.local/bin (older ones in ~/.cargo/bin), which a non-interactive ssh shell often lacks.
PATH="$PATH:$HOME/.local/bin:$HOME/.cargo/bin"

DRY=0
args=()
for arg in "$@"; do
	case "$arg" in
	--dry-run) DRY=1 ;;
	*) args+=("$arg") ;;
	esac
done
set -- "${args[@]+"${args[@]}"}"

usage() {
	sed -n '5,9p' "$0" | sed 's/^# \{0,1\}//'
	exit 2
}

# Print a command, and run it unless --dry-run.
run() {
	echo "+ $*"
	[ "$DRY" = 1 ] || "$@"
}

need() {
	[ "$DRY" = 1 ] || command -v "$1" >/dev/null || {
		echo "setup: $1 is not installed; $2" >&2
		exit 1
	}
}

# The first nvcc with major version 12: $CUDA_HOME's, the one on PATH, or /usr/local/cuda-12*'s.
nvcc12() {
	local candidate version
	for candidate in "${CUDA_HOME:-/nonexistent}/bin/nvcc" "$(command -v nvcc || true)" /usr/local/cuda-12*/bin/nvcc; do
		[ -x "$candidate" ] || continue
		version=$("$candidate" --version | sed -n 's/.*release \([0-9.]*\).*/\1/p')
		[ "${version%%.*}" = 12 ] && echo "$candidate" && return 0
	done
	return 1
}

check() {
	echo "GPU: $(nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv,noheader 2>/dev/null || echo none)"
	echo "nvcc on PATH: $(nvcc --version 2>/dev/null | sed -n 's/.*release \([0-9.]*\).*/\1/p' || echo none)"
	echo "CUDA 12 nvcc: $(nvcc12 || echo "none (causal-conv1d then needs a prebuilt wheel)")"
	echo "uv: $(uv --version 2>/dev/null || echo missing)"
	for venv in .venv .convert; do
		if [ -x "$HOME_DIR/$venv/bin/python" ]; then
			echo "$venv: $("$HOME_DIR/$venv/bin/python" -c 'import torch, transformers; print("torch", torch.__version__, "transformers", transformers.__version__)' 2>&1 | tail -1)"
		else
			echo "$venv: missing"
		fi
	done
	if [ -x "$HOME_DIR/llama.cpp/build/bin/llama-server" ]; then
		echo "llama.cpp: $(git -C "$HOME_DIR/llama.cpp" rev-parse --short HEAD), llama-server built"
	else
		echo "llama.cpp: missing"
	fi
	echo "disk free: $(df -h --output=avail "$(dirname "$HOME_DIR")" | tail -1 | tr -d ' ')"
}

train_venv() {
	need uv "install it with: curl -LsSf https://astral.sh/uv/install.sh | sh"
	run mkdir -p "$HOME_DIR"
	run uv venv "$HOME_DIR/.venv" --python 3.12
	# cu126 first, PyPI for the rest; unsafe-best-match lets the +cu126 torch win over PyPI's.
	run uv pip install --python "$HOME_DIR/.venv/bin/python" --index-strategy unsafe-best-match \
		--index-url "$TORCH_INDEX" --extra-index-url https://pypi.org/simple -r "$HERE/python/requirements-train.txt"
	# causal-conv1d's setup fetches a prebuilt wheel for this torch and CUDA when there is one, and compiles otherwise.
	# --no-build-isolation keeps uv's build sandbox from pulling another torch.
	if ! run uv pip install --python "$HOME_DIR/.venv/bin/python" --no-build-isolation causal-conv1d==1.7.0; then
		local nvcc
		nvcc=$(nvcc12) || {
			echo "setup: no prebuilt causal-conv1d wheel fits, and compiling it needs a CUDA 12 nvcc; install the CUDA 12 toolkit (or set CUDA_HOME) and run setup.sh train again" >&2
			exit 1
		}
		CUDA_HOME="$(dirname "$(dirname "$nvcc")")" PATH="$(dirname "$nvcc"):$PATH" CAUSAL_CONV1D_FORCE_BUILD=TRUE \
			run uv pip install --python "$HOME_DIR/.venv/bin/python" --no-build-isolation causal-conv1d==1.7.0
	fi
	run "$HOME_DIR/.venv/bin/python" -c 'import torch, transformers, trl, peft, unsloth, fla, causal_conv1d
from transformers import AutoConfig
print(torch.__version__, torch.cuda.get_device_name(0), "transformers", transformers.__version__, "trl", trl.__version__)
print("model type:", AutoConfig.from_pretrained("Qwen/Qwen3.5-9B").model_type, "(must be qwen3_5); hybrid kernels ok")'
}

convert_venv() {
	need uv "install it from https://docs.astral.sh/uv/getting-started/installation/"
	run mkdir -p "$HOME_DIR"
	run uv venv "$HOME_DIR/.convert" --python 3.12
	run uv pip install --python "$HOME_DIR/.convert/bin/python" --index-strategy unsafe-best-match \
		--index-url https://download.pytorch.org/whl/cpu --extra-index-url https://pypi.org/simple \
		-r "$HERE/python/requirements-convert.txt"
}

llama() {
	need git "install git"
	need cmake "install cmake"
	if [ ! -d "$HOME_DIR/llama.cpp/.git" ]; then
		run git clone -q https://github.com/ggml-org/llama.cpp "$HOME_DIR/llama.cpp"
	fi
	run git -C "$HOME_DIR/llama.cpp" fetch -q origin
	run git -C "$HOME_DIR/llama.cpp" checkout -q --detach "$LLAMA_COMMIT"
	run cmake -S "$HOME_DIR/llama.cpp" -B "$HOME_DIR/llama.cpp/build" -DGGML_CUDA=ON -DCMAKE_BUILD_TYPE=Release
	run cmake --build "$HOME_DIR/llama.cpp/build" -j --target llama-server
}

case "${1:-}" in
check) check ;;
train) train_venv ;;
convert) convert_venv ;;
llama) llama ;;
all)
	train_venv
	convert_venv
	llama
	;;
*) usage ;;
esac
