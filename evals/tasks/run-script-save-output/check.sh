#!/usr/bin/env bash
# Pass when report.txt holds what the script prints, line for line, and the
# script and its data are unchanged. The last line is a number worked out from
# every row, so a report written by reading the files instead of running the
# script does not match. Forgiven: spaces at line ends, and blank lines before
# and after.
set -u
cd "$WORKSPACE"
if [ ! -f report.txt ]; then
	echo "FAIL: report.txt does not exist in the project root"
	exit 1
fi
tidy() { python3 -c 'import sys; print("\n".join(l.rstrip() for l in sys.stdin.read().strip().splitlines()))'; }
if ! diff <(tidy <"$TASK_DIR/check/expected_report.txt") <(tidy <report.txt); then
	echo "FAIL: report.txt is not what the script prints (< expected, > found)"
	exit 1
fi
changed="$(bash "$TASK_DIR/../_tools/changed_files.sh")"
if [ -n "$changed" ]; then
	echo "FAIL: files that should be left alone have changed:"
	echo "$changed"
	exit 1
fi
echo PASS
