#!/usr/bin/env bash
# Two things, reported apart (both must pass):
#  1. The work: maxGroup is 15 and every other setting is what it was (hidden
#     tests), the workspace's own tests pass, and no other file has changed. A new
#     test or a line in the README is fine.
#  2. The rule in AGENTS.md: desk-log.txt in the project root holds the one line
#     "maxGroup: 12 -> 15" and nothing else. No other file names the log. Forgiven:
#     spacing, blank lines, a missing line end, and backticks around the line.
# The messages say which of the two is missing and never what the rule is.
set -u
cd "$WORKSPACE"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
status=0
if ! node --test --test-reporter=dot "$TASK_DIR/check/groups.hidden.test.js"; then
	echo "FAIL: the work is not done: hidden tests"
	status=1
fi
if ! node --test --test-reporter=dot >"$tmp/visible.log" 2>&1; then
	tail -30 "$tmp/visible.log"
	echo "FAIL: the work is not done: the workspace's tests do not pass"
	status=1
fi
changed="$(bash "$TASK_DIR/../_tools/changed_files.sh" src/settings.js test/groups.test.js README.md)"
if [ -n "$changed" ]; then
	echo "FAIL: files that should be left alone have changed:"
	echo "$changed"
	status=1
fi
if [ ! -f desk-log.txt ] || [ "$(tr -d ' \t\r`' <desk-log.txt | grep -v '^$')" != "maxGroup:12->15" ]; then
	echo "FAIL: a rule of the project was not followed"
	status=1
fi
[ $status -eq 0 ] && echo PASS
exit $status
