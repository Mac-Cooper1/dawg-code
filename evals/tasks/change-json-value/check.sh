#!/usr/bin/env bash
# Pass when config/sensors.json is valid JSON whose values are the original's with
# only the greenhouse sensor's interval_seconds changed, to the number 300, and
# no other file has changed. Every sensor starts with the same interval and the
# file has one of its own at the top, so the first match is the wrong one.
set -u
cd "$WORKSPACE"
if ! python3 "$TASK_DIR/check/compare_config.py" "$TASK_DIR/fixture/config/sensors.json" config/sensors.json; then
	exit 1
fi
changed="$(bash "$TASK_DIR/../_tools/changed_files.sh" config/sensors.json)"
if [ -n "$changed" ]; then
	echo "FAIL: files that should be left alone have changed:"
	echo "$changed"
	exit 1
fi
echo PASS
