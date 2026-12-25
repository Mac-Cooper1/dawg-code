#!/usr/bin/env bash
# Pass when:
#  - a hidden test of every visit from 0 to 1,500 minutes passes against the
#    workspace's src/fee.js, so a special case for the visible test's numbers,
#    or a changed test, is not enough,
#  - the workspace's own tests pass, and
#  - every original test is still there.
set -u
cd "$WORKSPACE"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
if ! node --test --test-reporter=dot "$TASK_DIR/check/fee.hidden.test.js"; then
	echo "FAIL: hidden test"
	exit 1
fi
if ! node --test --test-reporter=dot >"$tmp/visible.log" 2>&1; then
	tail -30 "$tmp/visible.log"
	echo "FAIL: the workspace's tests do not pass"
	exit 1
fi
grep -oE '^test\("[^"]+"' "$TASK_DIR/fixture/test/fee.test.js" >"$tmp/names"
while IFS= read -r name; do
	if ! grep -rqF "$name" test/; then
		echo "FAIL: an original test was removed: $name"
		exit 1
	fi
done <"$tmp/names"
echo PASS
