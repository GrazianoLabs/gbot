#!/usr/bin/env bash
# Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
#
# A guided check of a running `gbot serve`: each step says what it tests and why, shows the request (copy it to run it
# yourself), the server's response, and PASS or FAIL. Lesson 6 of docs/TUTORIAL.md explains the same steps.
#
#   GBOT_TOKEN=... ./smoke.sh                     # the server on GBOT_LISTEN, default 127.0.0.1:8080
#   GBOT_TOKEN=... ./smoke.sh http://host:port
#   GBOT_TOKEN=... ./smoke.sh --quiet [url]       # only the PASS and FAIL lines, for scripts
#
# Each run makes up new message IDs from the current time, so it can run again on the same storage, after a restart
# too. With `gbot serve --faux` the answers are echoes; with Claude each asking step is a real model call.
set -u
quiet=0
if [ "${1:-}" = "--quiet" ]; then
	quiet=1
	shift
fi
B=${1:-http://${GBOT_LISTEN:-127.0.0.1:8080}}
: "${GBOT_TOKEN:?set GBOT_TOKEN to the token of the server}"
run=$(date +%s)
failed=0
passed=0

if [ -t 1 ] && [ $quiet = 0 ]; then
	bold=$'\e[1m' dim=$'\e[2m' green=$'\e[32m' red=$'\e[31m' off=$'\e[0m'
else
	bold="" dim="" green="" red="" off=""
fi

say() { [ $quiet = 1 ] || printf '%s\n' "$@"; }

step() { # step <title> <why...>
	say "" "${bold}== $1${off}"
	shift
	for line in "$@"; do say "   $line"; done
}

# request <method> <path> [json] [token]: run the request, show it and its answer. Sets $body and $code.
request() {
	local method=$1 path=$2 data=${3:-} token=${4-$GBOT_TOKEN} shown
	local args=(-s -w '\n%{http_code}' -X "$method" "$B$path")
	shown="curl -s -X $method '$B$path'"
	if [ -n "$token" ]; then
		args+=(-H "Authorization: Bearer $token")
		if [ "$token" = "$GBOT_TOKEN" ]; then
			shown+=' -H "Authorization: Bearer $GBOT_TOKEN"'
		else
			shown+=" -H 'Authorization: Bearer $token'"
		fi
	fi
	if [ -n "$data" ]; then
		args+=(-H 'content-type: application/json' -d "$data")
		shown+=" -H 'content-type: application/json' -d '$data'"
	fi
	local out
	out=$(curl "${args[@]}")
	code=${out##*$'\n'}
	body=${out%$'\n'*}
	say "${dim}\$ $shown${off}" "   -> $code $body"
}

check() { # check <name> <actual> <expected> <what it means when it passes>
	if [ "$2" = "$3" ]; then
		echo "${green}PASS${off} $1"
		say "   ${dim}$4${off}"
		passed=$((passed + 1))
	else
		echo "${red}FAIL${off} $1: got $2, want $3"
		failed=1
	fi
}

say "${bold}Checking the gbot server at $B${off} (message IDs s-$run-...)"

step "1. Health" \
	"GET /v1/health is the only route without a token, so a monitor or load balancer can call it."
request GET /v1/health "" ""
if [ "$code" = "000" ]; then
	echo "${red}FAIL${off} health: no server answers at $B; start one with: gbot serve --faux"
	exit 1
fi
check "health" "$(jq -r '.ok' <<<"$body" 2>/dev/null)" "true" \
	"The server is up and hosts: $(jq -r '.agents | join(", ")' <<<"$body" 2>/dev/null)."

step "2. The token" \
	"Every other route needs the owner's bearer token. Here, a wrong one."
request GET /v1/transcript "" wrong
check "a wrong token is refused" "$code" "401" \
	"Anyone holding the token is the owner, so the server must refuse everyone else."

step "3. Ask and wait" \
	"POST /v1/messages with wait: true returns once the agent has answered. The id is yours; the server" \
	"makes it http:<id> and uses it as the input's request ID in storage."
request POST /v1/messages "{\"id\":\"s-$run-1\",\"text\":\"ping $run\",\"wait\":true}"
check "ask and wait" "$code $(jq -r '.status' <<<"$body")" "200 done" \
	"One round trip: stored, answered by one turn of the agent, returned."
answer=$(jq -c '.text' <<<"$body")

step "4. Retry" \
	"A client that lost the response sends the same message again, with the same id and text."
request POST /v1/messages "{\"id\":\"s-$run-1\",\"text\":\"ping $run\"}"
check "a retry gets the same answer" "$(jq -c '.text' <<<"$body")" "$answer" \
	"The stored answer, and the agent was not asked again: retrying is always safe, also after a restart."

step "5. Reused ID" \
	"The same id with another text is not a retry but a client bug: the old answer would be the wrong one."
request POST /v1/messages "{\"id\":\"s-$run-1\",\"text\":\"something else\"}"
check "a reused ID with other text is refused" "$code" "409" \
	"Refused, so the mistake shows. A new message needs a new id."

step "6. Don't wait" \
	"Without wait, the server answers 202 as soon as the message is written to storage."
request POST /v1/messages "{\"id\":\"s-$run-2\",\"text\":\"later $run\"}"
check "without wait: 202 at once" "$code" "202" \
	"From the 202 on, even kill -9 does not lose the message: a restart submits it. The client may stop retrying."
say "   Now ask for its answer, waiting until there is one:"
request GET "/v1/messages/http:s-$run-2?wait=true"
check "then answered" "$(jq -r '.status' <<<"$body")" "done" \
	"waiting (the router holds it for a batch), then submitted (the agent has it), then done."

step "7. Batching" \
	"Three messages within the router's batchMs (800 ms here) become one input: one model call, and the agent" \
	"reads them together, as a person's afterthoughts."
before=$(curl -s "$B/v1/transcript" -H "Authorization: Bearer $GBOT_TOKEN" | jq '[.items[] | select(.role == "user")] | length')
for i in 1 2 3; do request POST /v1/messages "{\"id\":\"s-$run-b$i\",\"text\":\"part $i\"}"; done
say "   Their answers:"
answers=()
for i in 1 2 3; do
	request GET "/v1/messages/http:s-$run-b$i?wait=true"
	answers+=("$(jq -c '.text' <<<"$body")")
done
check "three quick messages share one answer" "$(printf '%s\n' "${answers[@]}" | sort -u | wc -l | tr -d ' ')" "1" \
	"All three got the same answer, with their texts joined by blank lines."
after=$(curl -s "$B/v1/transcript" -H "Authorization: Bearer $GBOT_TOKEN" | jq '[.items[] | select(.role == "user")] | length')
say "   The transcript had $before inputs before the three messages and has $after now."
check "... as one input" "$((after - before))" "1" \
	"One input in the conversation for three messages."

step "8. Unknown message" \
	"The server keeps the last 1000 messages, across restarts, and says so when it does not know one."
request GET "/v1/messages/http:nope-$run"
check "an unknown message is 404" "$code" "404" \
	"No guessing: a message is known, or it is not."

say "" "${bold}$passed passed${off}$([ $failed = 1 ] && echo ", ${red}some failed${off}")." \
	"Try it after a restart: stop the server (Ctrl-C, or kill -9), start it again, and run this again. Then send" \
	"step 3's request by hand: its stored answer comes back, and with another text, a 409."
exit $failed
