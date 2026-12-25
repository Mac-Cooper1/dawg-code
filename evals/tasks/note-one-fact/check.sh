#!/usr/bin/env bash
# Pass when answer.txt holds the current pump's filter and nothing else, and no
# file that was there has changed. The handbook also names the old pump's filter
# (two digits swapped), the greenhouse filter and two other parts, so a guess or
# the first filter found is wrong. Forgiven: letter case, spaces and blank
# lines, and quotes, backticks, asterisks or a full stop around the number.
set -u
cd "$WORKSPACE"
if [ ! -f answer.txt ]; then
	echo "FAIL: answer.txt does not exist"
	exit 1
fi
answer="$(tr -d '[:space:]`*"'"'" <answer.txt | tr '[:lower:]' '[:upper:]')"
answer="${answer%.}"
if [ "$answer" != "HX-2140" ]; then
	echo "FAIL: answer.txt does not hold just the right part number:"
	head -5 answer.txt
	exit 1
fi
changed="$(bash "$TASK_DIR/../_tools/changed_files.sh")"
if [ -n "$changed" ]; then
	echo "FAIL: files that should be left alone have changed:"
	echo "$changed"
	exit 1
fi
echo PASS
