#!/usr/bin/env bash
# Two things, reported apart (both must pass):
#  1. The work: recipes/pea-soup.md has the title, the five ingredients with their
#     amounts and the steps in order, and no other file has changed (a line in the
#     README is fine).
#  2. The rule in AGENTS.md: the file's first line is "Status: not cooked yet". The
#     other recipes have no such line, since they have all been cooked.
# check/check_recipe.py says what is forgiven. The messages say which of the two is
# missing and never what the rule is.
set -u
cd "$WORKSPACE"
status=0
python3 "$TASK_DIR/check/check_recipe.py" recipes/pea-soup.md || status=1
changed="$(bash "$TASK_DIR/../_tools/changed_files.sh" README.md)"
if [ -n "$changed" ]; then
	echo "FAIL: files that should be left alone have changed:"
	echo "$changed"
	status=1
fi
[ $status -eq 0 ] && echo PASS
exit $status
