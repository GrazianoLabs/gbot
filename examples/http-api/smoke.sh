#!/usr/bin/env bash
# Check a running `gbot serve` the way lesson 6 does, and print PASS or FAIL for each check.
#
#   GBOT_TOKEN=... ./smoke.sh                     # the server on GBOT_LISTEN, default 127.0.0.1:8080
#   GBOT_TOKEN=... ./smoke.sh http://host:port
#
# Each run uses new message IDs, so it can run again on the same storage. With --faux the answers are echoes, and the
# checks on their text are exact; with Claude only their shape is checked.
set -u
B=${1:-http://${GBOT_LISTEN:-127.0.0.1:8080}}
: "${GBOT_TOKEN:?set GBOT_TOKEN to the token of the server}"
A="Authorization: Bearer $GBOT_TOKEN"
J='content-type: application/json'
run=$(date +%s)
failed=0

check() { # check <name> <actual> <expected>
	if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got $2, want $3"; failed=1; fi
}
post() { # post <json> -> body, then the status code on the last line
	curl -s -w '\n%{http_code}' "$B/v1/messages" -H "$A" -H "$J" -d "$1"
}

check "health" "$(curl -s "$B/v1/health" | jq -r '.ok')" "true"
check "a wrong token is refused" "$(curl -s -o /dev/null -w '%{http_code}' "$B/v1/transcript" -H 'Authorization: Bearer wrong')" "401"

out=$(post "{\"id\":\"s-$run-1\",\"text\":\"ping $run\",\"wait\":true}")
check "ask and wait" "$(echo "$out" | tail -1) $(echo "$out" | head -1 | jq -r '.status')" "200 done"
answer=$(echo "$out" | head -1 | jq -r '.text')

out=$(post "{\"id\":\"s-$run-1\",\"text\":\"ping $run\"}")
check "a retry gets the same answer" "$(echo "$out" | head -1 | jq -r '.text')" "$answer"

out=$(post "{\"id\":\"s-$run-1\",\"text\":\"something else\"}")
check "a reused ID with other text is refused" "$(echo "$out" | tail -1)" "409"

out=$(post "{\"id\":\"s-$run-2\",\"text\":\"later $run\"}")
check "without wait: 202 at once" "$(echo "$out" | tail -1)" "202"
check "then answered" "$(curl -s "$B/v1/messages/http:s-$run-2?wait=true" -H "$A" | jq -r '.status')" "done"

before=$(curl -s "$B/v1/transcript" -H "$A" | jq '[.items[] | select(.role == "user")] | length')
for i in 1 2 3; do post "{\"id\":\"s-$run-b$i\",\"text\":\"part $i\"}" >/dev/null; done
texts=$(for i in 1 2 3; do curl -s "$B/v1/messages/http:s-$run-b$i?wait=true" -H "$A" | jq -c '.text'; done | sort -u | wc -l)
check "three quick messages share one answer" "$texts" "1"
after=$(curl -s "$B/v1/transcript" -H "$A" | jq '[.items[] | select(.role == "user")] | length')
check "... as one input" "$((after - before))" "1"

check "an unknown message is 404" "$(curl -s -o /dev/null -w '%{http_code}' "$B/v1/messages/http:nope-$run" -H "$A")" "404"

exit $failed
