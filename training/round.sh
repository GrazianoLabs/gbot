#!/usr/bin/env bash
# Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
#
# One fine-tuning round of an open-weights model (Qwen3.5 9B by default) on gbot's training data, on the GPU machine:
# run it there (GBOT_TRAIN_HOST=local, from a gbot checkout), or from another machine over ssh, when it copies gbot's
# trainer (training/python) there before each step that uses it. Every step is separate, and each one that loads the
# GPU runs only when you say so with --yes. Each step prints what it runs (see training/README.md).
#
#   training/round.sh [--dry-run] setup --yes                     copy the trainer and run training/setup.sh all there
#   training/round.sh [--dry-run] status
#   training/round.sh [--dry-run] push <file.jsonl> <run>         copy a `gbot export --sft` file to <data>/<run>/sft_chat/,
#                                                                 or a `gbot export --rlvr` file to <data>/<run>/rlvr/
#   training/round.sh [--dry-run] prep <run> [--check-template]   render it to prompt/completion rows (CPU only)
#   training/round.sh [--dry-run] train <name> <run>... --yes     LoRA fine-tune (GPU, about an hour per 400 examples)
#   training/round.sh [--dry-run] pick <name> <run>... --yes      dev loss of each checkpoint, merge the best (GPU, CPU)
#   training/round.sh [--dry-run] grpo <name> <run> [<from>] --yes  RL with verifiable rewards on <run>'s RLVR tasks,
#                                                                 from the base or from round <from>'s merged model (GPU)
#   training/round.sh [--dry-run] merge <name> [<from>] --yes     merge a grpo round's adapter into <name>/merged
#   training/round.sh [--dry-run] convert <name>|baseline         merged weights (or the profile's base) to a Q8_0 GGUF
#   training/round.sh [--dry-run] serve <name>|baseline --yes     serve it on the port as local/<alias> (GPU)
#   training/round.sh [--dry-run] serve-variant <variant> --yes    for gbot eval sweep --before-variant: serve
#                                                                 local/<alias>-<name> (or local/<alias>, the
#                                                                 baseline); other variants need nothing
#   training/round.sh [--dry-run] stop --yes                      stop the server this script started
#   training/round.sh [--dry-run] clean <name> --yes              delete <name>'s merged weights and checkpoints, keep the
#                                                                 adapter and the GGUF
#
# Settings, from the environment (defaults fit the machine this was written for; see training/README.md):
#   GBOT_TRAIN_PROFILE  the model family (training/python/profiles.py)  qwen3.5; also nemotron-3-nano-4b
#   GBOT_TRAIN_HOST     ssh target, or local on the GPU machine   marco@192.168.1.50
#   GBOT_TRAIN_HOME     setup.sh's directory there           ~/gbot-train
#   GBOT_TRAIN_SCRIPTS  run prep.py and train.py from this directory there instead of copying training/python
#                       (local: this checkout's training/python)
#   GBOT_TRAIN_VENV     the trainer's virtualenv             <home>/.venv
#   GBOT_CONVERT_VENV   the converter's virtualenv (CPU)     <home>/.convert
#   GBOT_LLAMA_CPP      llama.cpp checkout with build/bin    <home>/llama.cpp
#   GBOT_TRAIN_DATA     where runs' data go                  ~/gbot-sft/data
#   GBOT_TRAIN_OUT      where trained models go              ~/gbot-sft/models
#   GBOT_BASE_GGUF      the baseline model, served by `serve baseline`  the profile's, else <out>/base/<alias>-Q8_0.gguf
#   LLAMA_API_KEY       the key llama-server requires; `serve` reads it from ~/.env there when it is not set, and
#                       refuses to start a server without one
#   GBOT_SERVE_PORT     llama-server's port                  8002
#   GBOT_MIN_FREE_GB    disk a training run needs free       40
set -euo pipefail

HOST="${GBOT_TRAIN_HOST:-marco@192.168.1.50}"
TRAIN_HOME="${GBOT_TRAIN_HOME:-~/gbot-train}"
SRC="$TRAIN_HOME/src"
HERE="$(cd "$(dirname "$0")" && pwd)"
LOCAL=0
[ "$HOST" = local ] && LOCAL=1
# How messages name the GPU machine and how to follow a log there.
WHERE="$HOST"
TAIL="ssh $HOST tail -f"
if [ "$LOCAL" = 1 ]; then
	WHERE="this machine"
	TAIL="tail -f"
fi
if [ "$LOCAL" = 1 ]; then
	SCRIPTS="${GBOT_TRAIN_SCRIPTS:-$HERE/python}"
else
	SCRIPTS="${GBOT_TRAIN_SCRIPTS:-$SRC/python}"
fi
VENV="${GBOT_TRAIN_VENV:-$TRAIN_HOME/.venv}"
CONVERT_VENV="${GBOT_CONVERT_VENV:-$TRAIN_HOME/.convert}"
LLAMA_CPP="${GBOT_LLAMA_CPP:-$TRAIN_HOME/llama.cpp}"
DATA="${GBOT_TRAIN_DATA:-~/gbot-sft/data}"
OUT="${GBOT_TRAIN_OUT:-~/gbot-sft/models}"
PROFILE="${GBOT_TRAIN_PROFILE:-qwen3.5}"
# ALIAS, CONVERT_FLAGS, SAMPLING, PROFILE_BASE_GGUF and ROWS (the run's folder of rendered rows), from the profile.
facts="$(python3 "$HERE/python/profiles.py" "$PROFILE")" || exit 1
eval "$facts"
BASE_GGUF="${GBOT_BASE_GGUF:-${PROFILE_BASE_GGUF:-$OUT/base/$ALIAS-Q8_0.gguf}}"
PORT="${GBOT_SERVE_PORT:-8002}"
MIN_FREE_GB="${GBOT_MIN_FREE_GB:-40}"

DRY=0
YES=0
args=()
for arg in "$@"; do
	case "$arg" in
	--dry-run) DRY=1 ;;
	--yes) YES=1 ;;
	*) args+=("$arg") ;;
	esac
done
set -- "${args[@]+"${args[@]}"}"

usage() {
	sed -n '7,25p' "$0" | sed 's/^# \{0,1\}//'
	exit 2
}

die() {
	echo "round: $*" >&2
	exit 1
}

need_yes() {
	[ "$YES" = 1 ] || [ "$DRY" = 1 ] || die "$1 loads the GPU on $WHERE; run it again with --yes once that is OK"
}

name_ok() {
	[[ "$1" =~ ^[A-Za-z0-9._-]+$ ]] || die "names are letters, digits, dots, dashes and underscores, not '$1'"
}

# Run a script on the GPU machine (bash -s, so nothing needs quoting twice); with --dry-run, print it instead.
remote() {
	local script
	script="set -euo pipefail
$(cat)"
	if [ "$DRY" = 1 ]; then
		echo "--- on $HOST:"
		echo "$script"
		return 0
	fi
	if [ "$LOCAL" = 1 ]; then
		bash -s <<<"$script"
	else
		ssh -o BatchMode=yes "$HOST" bash -s <<<"$script"
	fi
}

# Copy training/setup.sh and training/python to <home>/src on the GPU machine, unless GBOT_TRAIN_SCRIPTS points at
# scripts already there.
sync_trainer() {
	[ "$LOCAL" = 0 ] || return 0
	[ -z "${GBOT_TRAIN_SCRIPTS:-}" ] || [ "${1:-}" = setup ] || return 0
	if [ "$DRY" = 1 ]; then
		echo "--- copy training/setup.sh and training/python to $HOST:$SRC"
		return 0
	fi
	tar -C "$HERE" --exclude __pycache__ -cf - setup.sh python | ssh -o BatchMode=yes "$HOST" "mkdir -p $SRC && tar -C $SRC -xf -"
}

# Refuse when something else holds the GPU or the disk is short, before a step that needs them.
preflight() {
	remote <<EOF
used=\$(nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits | head -1)
apps=\$(nvidia-smi --query-compute-apps=pid --format=csv,noheader | wc -l)
if [ "\$apps" -gt 0 ] || [ "\$used" -gt 1024 ]; then
	echo "round: the GPU is busy (\$apps processes, \$used MiB); stop them first (round.sh stop --yes stops the server)" >&2
	exit 1
fi
mkdir -p $OUT
free=\$(df -BG --output=avail $OUT | tail -1 | tr -dc 0-9)
if [ "\$free" -lt $MIN_FREE_GB ]; then
	echo "round: only \${free} GB free on the disk of $OUT, less than $MIN_FREE_GB" >&2
	exit 1
fi
EOF
}

command="${1:-}"
[ -n "$command" ] || usage
shift

# `serve-variant local/<alias>-r1` is `serve r1`, `serve-variant local/<alias>` is `serve baseline`.
if [ "$command" = serve-variant ]; then
	[ $# -eq 1 ] || usage
	case "$1" in
	"local/$ALIAS") command=serve; set -- baseline ;;
	"local/$ALIAS"-*) command=serve; set -- "${1#"local/$ALIAS"-}" ;;
	*)
		echo "round: $1 is not served here; nothing to do"
		exit 0
		;;
	esac
fi

case "$command" in
setup)
	need_yes "setup"
	sync_trainer setup
	setup_sh="$SRC/setup.sh"
	[ "$LOCAL" = 0 ] || setup_sh="$HERE/setup.sh"
	remote <<EOF
GBOT_TRAIN_HOME=$TRAIN_HOME bash $setup_sh all
EOF
	;;
status)
	remote <<EOF
echo "GPU: \$(nvidia-smi --query-gpu=name,memory.used,memory.total --format=csv,noheader)"
nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader | sed 's/^/  process: /'
echo "disk free: \$(df -h --output=avail ~ | tail -1 | tr -d ' ')"
if curl -sf http://127.0.0.1:$PORT/v1/models >/dev/null; then
	echo "port $PORT: \$(curl -s http://127.0.0.1:$PORT/v1/models | python3 -c 'import sys,json; print(", ".join(m["id"] for m in json.load(sys.stdin)["data"]))')"
else
	echo "port $PORT: nothing serving"
fi
mkdir -p $OUT
for log in $OUT/*.log; do [ -e "\$log" ] && echo "\$(basename "\$log"): \$(tail -c 300 "\$log" | tr '\r' '\n' | tail -1)"; done
true
EOF
	;;
push)
	[ $# -eq 2 ] || usage
	file="$1"
	run="$2"
	name_ok "$run"
	[ -f "$file" ] || die "no file $file"
	head -c 1 "$file" | grep -q '{' || die "$file is not JSONL (write it with gbot export --sft or --rlvr)"
	lines=$(wc -l <"$file" | tr -d ' ')
	# RLVR tasks carry a reference; SFT examples do not.
	kind=sft_chat
	what=examples
	if head -n 1 "$file" | grep -q '"reference":'; then
		kind=rlvr
		what=tasks
	fi
	if [ "$DRY" = 1 ]; then
		echo "--- copy $file ($lines $what) to $HOST:$DATA/$run/$kind/shard-0.jsonl"
	else
		if [ "$LOCAL" = 1 ]; then
			dest="${DATA/#\~/$HOME}/$run/$kind"
			mkdir -p "$dest"
			cp "$file" "$dest/shard-0.jsonl"
		else
			ssh -o BatchMode=yes "$HOST" "mkdir -p $DATA/$run/$kind"
			scp -q -o BatchMode=yes "$file" "$HOST:$DATA/$run/$kind/shard-0.jsonl"
		fi
		echo "round: $lines $what copied to $DATA/$run/$kind/shard-0.jsonl"
	fi
	;;
prep)
	[ $# -ge 1 ] || usage
	run="$1"
	name_ok "$run"
	server=""
	[ "${2:-}" = "--check-template" ] && server="--server http://127.0.0.1:$PORT"
	sync_trainer
	remote <<EOF
source $VENV/bin/activate
python $SCRIPTS/prep.py --profile $PROFILE --run $DATA/$run $server
wc -l $DATA/$run/$ROWS/train.jsonl $DATA/$run/$ROWS/dev.jsonl
EOF
	;;
train)
	[ $# -ge 2 ] || usage
	name="$1"
	shift
	name_ok "$name"
	runs=""
	runnames=""
	for run in "$@"; do
		name_ok "$run"
		runs="$runs $DATA/$run"
		runnames="$runnames $run"
	done
	need_yes "train"
	preflight
	sync_trainer
	remote <<EOF
source $VENV/bin/activate
mkdir -p $OUT
[ -e $OUT/$name ] && { echo "round: $OUT/$name exists; pick another name" >&2; exit 1; }
# Picking the best checkpoint is its own step (pick): in the same process it loads a second model while the trained
# one still holds the GPU, and runs out of memory on 16 GB.
nohup python $SCRIPTS/train.py train --profile $PROFILE --run$runs --out $OUT/$name --epochs 1 --lr 2e-4 --grad-accum 8 --lora-r 32 \\
	--lora-alpha 64 >$OUT/$name.log 2>&1 </dev/null &
echo "round: training $name in the background on $WHERE (pid \$!); follow it with: $TAIL $OUT/$name.log"
echo "round: when it has finished, run: training/round.sh pick $name$runnames --yes"
EOF
	;;
pick)
	[ $# -ge 2 ] || usage
	name="$1"
	shift
	name_ok "$name"
	runs=""
	for run in "$@"; do
		name_ok "$run"
		runs="$runs $DATA/$run"
	done
	need_yes "pick"
	preflight
	sync_trainer
	remote <<EOF
[ -d $OUT/$name/adapter ] || { echo "round: $OUT/$name/adapter is missing; has training finished?" >&2; exit 1; }
source $VENV/bin/activate
nohup python $SCRIPTS/train.py pick $OUT/$name --profile $PROFILE --merge --run$runs >$OUT/$name-pick.log 2>&1 </dev/null &
echo "round: scoring $name's checkpoints and merging the best in the background on $WHERE (pid \$!); follow it with: $TAIL $OUT/$name-pick.log"
EOF
	;;
grpo)
	[ $# -ge 2 ] && [ $# -le 3 ] || usage
	name="$1"
	run="$2"
	from="${3:-}"
	name_ok "$name"
	name_ok "$run"
	base=""
	check_from=""
	if [ -n "$from" ]; then
		name_ok "$from"
		base="--base $OUT/$from/merged"
		check_from="[ -d $OUT/$from/merged ] || { echo \"round: $OUT/$from/merged is missing; run pick for $from first\" >&2; exit 1; }"
	fi
	need_yes "grpo"
	preflight
	sync_trainer
	remote <<EOF
source $VENV/bin/activate
mkdir -p $OUT
[ -e $OUT/$name ] && { echo "round: $OUT/$name exists; pick another name" >&2; exit 1; }
$check_from
python $SCRIPTS/train.py grpo --profile $PROFILE $base --tasks $DATA/$run/rlvr --out $OUT/$name --plan >/dev/null
nohup python $SCRIPTS/train.py grpo --profile $PROFILE $base --tasks $DATA/$run/rlvr --out $OUT/$name \\
	--group 4 --max-completion 512 --max-tokens 4096 >$OUT/$name.log 2>&1 </dev/null &
echo "round: GRPO $name in the background on $WHERE (pid \$!); follow it with: $TAIL $OUT/$name.log"
echo "round: when it has finished, run: training/round.sh merge $name${from:+ $from} --yes"
EOF
	;;
merge)
	[ $# -ge 1 ] && [ $# -le 2 ] || usage
	name="$1"
	from="${2:-}"
	name_ok "$name"
	base=""
	if [ -n "$from" ]; then
		name_ok "$from"
		base="--base $OUT/$from/merged"
	fi
	need_yes "merge"
	sync_trainer
	remote <<EOF
[ -d $OUT/$name/adapter ] || { echo "round: $OUT/$name/adapter is missing; has training finished?" >&2; exit 1; }
source $VENV/bin/activate
nohup python $SCRIPTS/train.py merge $OUT/$name/adapter --out $OUT/$name --profile $PROFILE $base >$OUT/$name-merge.log 2>&1 </dev/null &
echo "round: merging $name in the background on $WHERE (pid \$!); follow it with: $TAIL $OUT/$name-merge.log"
EOF
	;;
convert)
	[ $# -eq 1 ] || usage
	name="$1"
	if [ "$name" = baseline ]; then
		# The base model as the profile trains from it, from the Hugging Face cache (downloaded on first use).
		remote <<EOF
base=\$($VENV/bin/python -c 'from huggingface_hub import snapshot_download; print(snapshot_download("$PROFILE_HF_BASE"))')
mkdir -p \$(dirname $BASE_GGUF)
source $CONVERT_VENV/bin/activate
python $LLAMA_CPP/convert_hf_to_gguf.py \$base --outtype q8_0 $CONVERT_FLAGS --outfile $BASE_GGUF
ls -la $BASE_GGUF
EOF
		exit 0
	fi
	name_ok "$name"
	remote <<EOF
[ -d $OUT/$name/merged ] || { echo "round: $OUT/$name/merged is missing; has training finished?" >&2; exit 1; }
source $CONVERT_VENV/bin/activate
python $LLAMA_CPP/convert_hf_to_gguf.py $OUT/$name/merged --outtype q8_0 $CONVERT_FLAGS \\
	--outfile $OUT/$name/$ALIAS-$name-Q8_0.gguf
ls -la $OUT/$name/$ALIAS-$name-Q8_0.gguf
EOF
	;;
serve)
	[ $# -eq 1 ] || usage
	name="$1"
	need_yes "serve"
	if [ "$name" = baseline ]; then
		[ -n "$BASE_GGUF" ] || die "the $PROFILE profile names no baseline GGUF; set GBOT_BASE_GGUF"
		gguf="$BASE_GGUF"
		alias="$ALIAS"
	else
		name_ok "$name"
		gguf="$OUT/$name/$ALIAS-$name-Q8_0.gguf"
		alias="$ALIAS-$name"
	fi
	remote <<EOF
mkdir -p $OUT
# The key llama-server requires (it reads LLAMA_API_KEY): from the environment, or else that one line of ~/.env. A
# shell inside tmux or ssh often lacks it, and a server started without one answers every request.
if [ -z "\${LLAMA_API_KEY:-}" ] && [ -f ~/.env ]; then
	LLAMA_API_KEY=\$(sed -n 's/^\(export \)\{0,1\}LLAMA_API_KEY=//p' ~/.env | tail -1 | tr -d "\\"'")
	export LLAMA_API_KEY
fi
[ -n "\${LLAMA_API_KEY:-}" ] || { echo "round: LLAMA_API_KEY is not set (nor in ~/.env); llama-server would serve without a key" >&2; exit 1; }
pidfile=$OUT/llama-$PORT.pid
if curl -sf http://127.0.0.1:$PORT/v1/models 2>/dev/null | grep -q '"$alias"'; then
	echo "round: $alias already serves port $PORT"
	exit 0
fi
if [ -f \$pidfile ] && kill -0 "\$(cat \$pidfile)" 2>/dev/null; then
	kill "\$(cat \$pidfile)"
	for _ in \$(seq 30); do kill -0 "\$(cat \$pidfile)" 2>/dev/null || break; sleep 1; done
fi
if curl -sf http://127.0.0.1:$PORT/health >/dev/null; then
	echo "round: something this script did not start serves port $PORT; stop it yourself first" >&2
	exit 1
fi
[ -f $gguf ] || { echo "round: no model at $gguf" >&2; exit 1; }
nohup $LLAMA_CPP/build/bin/llama-server -m $gguf --alias $alias -ngl 99 -c 32768 -np 4 --kv-unified --jinja --reasoning off \\
	$SAMPLING --port $PORT --host 0.0.0.0 \\
	>$OUT/llama-$PORT.log 2>&1 </dev/null &
echo \$! >\$pidfile
for _ in \$(seq 120); do curl -sf http://127.0.0.1:$PORT/health >/dev/null && break; sleep 1; done
curl -sf http://127.0.0.1:$PORT/health >/dev/null || { echo "round: the server did not come up; see $OUT/llama-$PORT.log" >&2; exit 1; }
echo "round: serving $alias on port $PORT (gbot: local/$alias)"
EOF
	;;
stop)
	need_yes "stop"
	remote <<EOF
pidfile=$OUT/llama-$PORT.pid
if [ -f \$pidfile ] && kill -0 "\$(cat \$pidfile)" 2>/dev/null; then
	kill "\$(cat \$pidfile)" && rm -f \$pidfile && echo "round: stopped the server on port $PORT"
else
	echo "round: no server this script started is running"
fi
EOF
	;;
clean)
	[ $# -eq 1 ] || usage
	name="$1"
	name_ok "$name"
	[ "$YES" = 1 ] || [ "$DRY" = 1 ] || die "clean deletes $OUT/$name/merged and its checkpoints; run it again with --yes"
	remote <<EOF
[ -f $OUT/$name/$ALIAS-$name-Q8_0.gguf ] || { echo "round: $name has no GGUF yet; convert it before cleaning" >&2; exit 1; }
du -sh $OUT/$name/merged $OUT/$name/checkpoints 2>/dev/null || true
rm -rf $OUT/$name/merged $OUT/$name/checkpoints
echo "round: kept $OUT/$name/adapter and the GGUF"
EOF
	;;
*)
	usage
	;;
esac
