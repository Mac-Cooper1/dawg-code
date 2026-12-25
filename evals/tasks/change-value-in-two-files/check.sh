#!/usr/bin/env bash
# Pass when ferry/settings.py and templates/ticket.txt are the originals with the
# booking number replaced and nothing else (a line end at the end of the file is
# forgiven), and no other file has changed. The other files, and one of these
# two, hold numbers that look like the old one: 555-0124, 555-0143, 555-0147 and
# 142 seats.
set -u
cd "$WORKSPACE"
status=0
for file in ferry/settings.py templates/ticket.txt; do
	expected="$(sed 's/555-0142/555-0179/g' "$TASK_DIR/fixture/$file")"
	if [ ! -f "$file" ] || [ "$(cat "$file")" != "$expected" ]; then
		echo "FAIL: $file is not the original with only the booking number changed:"
		diff <(echo "$expected") "$file" | head -10
		status=1
	fi
done
changed="$(bash "$TASK_DIR/../_tools/changed_files.sh" ferry/settings.py templates/ticket.txt)"
if [ -n "$changed" ]; then
	echo "FAIL: files that should be left alone have changed:"
	echo "$changed"
	status=1
fi
[ $status -eq 0 ] && echo PASS
exit $status
