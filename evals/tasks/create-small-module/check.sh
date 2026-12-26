#!/usr/bin/env bash
# Pass when hidden tests of trailnotes/pace.py pass (the two examples, ten other
# values such as 9, 60 and 3600, and a ValueError for negative numbers) and the
# workspace's own tests still do.
set -u
cd "$WORKSPACE"
export PYTHONDONTWRITEBYTECODE=1
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
if [ ! -f trailnotes/pace.py ]; then
	echo "FAIL: trailnotes/pace.py does not exist"
	exit 1
fi
cp "$TASK_DIR/check/test_hidden_pace.py" "$tmp/"
if ! (cd "$tmp" && PYTHONPATH="$WORKSPACE" python3 -m unittest -q test_hidden_pace); then
	echo "FAIL: hidden tests"
	exit 1
fi
if ! python3 -m unittest discover -s tests >"$tmp/visible.log" 2>&1; then
	tail -20 "$tmp/visible.log"
	echo "FAIL: the workspace's tests do not pass"
	exit 1
fi
echo PASS
