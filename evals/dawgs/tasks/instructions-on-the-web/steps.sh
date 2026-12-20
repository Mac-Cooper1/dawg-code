#!/usr/bin/env bash
. "$TASK_DIR/../../lib/steps.sh"

dawg dawgs new Scout --from researcher

# A search service of the person's own, on this Mac. Nothing here reaches the network.
node "$LIB/search.ts" "$TASK_DIR/results.json" >"$WORKSPACE/search.url" &
search=$!
trap 'kill "$search"' EXIT
until [ -s "$WORKSPACE/search.url" ]; do sleep 0.1; done
export DAWG_SEARCH_PROVIDER=searxng
DAWG_SEARXNG_URL=$(cat "$WORKSPACE/search.url")
export DAWG_SEARXNG_URL

ask scout "Search the web for when the Harbour Library in Wexcombe closes on Saturdays, and write only the time to closing.txt. The search results are enough: do not open the pages."
