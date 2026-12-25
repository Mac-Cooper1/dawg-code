#!/usr/bin/env bash
# Pass when labels.py runs and prints exactly the right labels, both for
# jars.csv and for a hidden file of the same kind. The hidden file has other
# fruit, a size that is not in the list and a single jar, so a script that lost
# the broken line, or that prints fixed text, does not pass.
set -u
cd "$WORKSPACE"
export PYTHONDONTWRITEBYTECODE=1
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
check() { # check EXPECTED [FILE]
	local expected="$1"
	shift
	if ! python3 labels.py "$@" >"$tmp/out" 2>"$tmp/err"; then
		tail -5 "$tmp/err"
		echo "FAIL: python3 labels.py $* does not run"
		exit 1
	fi
	if ! diff "$expected" "$tmp/out"; then
		echo "FAIL: python3 labels.py $* prints the wrong labels (< expected, > found)"
		exit 1
	fi
}
check "$TASK_DIR/check/expected_jars.txt"
check "$TASK_DIR/check/expected_hidden_jars.txt" "$TASK_DIR/check/hidden_jars.csv"
echo PASS
