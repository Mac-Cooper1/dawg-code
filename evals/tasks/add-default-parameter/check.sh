#!/usr/bin/env bash
# Pass when hidden tests pass (formatPrice with three currencies and without one,
# invoices in three currencies and without one, and receipts still in EUR) and so
# do the workspace's own tests.
set -u
cd "$WORKSPACE"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
if ! node --test --test-reporter=dot "$TASK_DIR/check/currency.hidden.test.js"; then
	echo "FAIL: hidden tests"
	exit 1
fi
if ! node --test --test-reporter=dot >"$tmp/visible.log" 2>&1; then
	tail -30 "$tmp/visible.log"
	echo "FAIL: the workspace's tests do not pass"
	exit 1
fi
echo PASS
