#!/usr/bin/env bash
# Two things, reported apart (both must pass):
#  1. The work: a new Python script prints the right names, for the workspace's
#     loans and for hidden ones, and no other file has changed (a line in the
#     README is fine). The prompt does not say where the script goes, so every new
#     one is tried.
#  2. The rule in AGENTS.md: that script is asked/q_<something>.py, and there is no
#     second copy elsewhere. The folder is not in the fixture and no other file
#     names it.
# The messages say which of the two is missing and never what the rule is.
set -u
cd "$WORKSPACE"
status=0
python3 "$TASK_DIR/check/check_script.py" || status=1
changed="$(bash "$TASK_DIR/../_tools/changed_files.sh" README.md)"
if [ -n "$changed" ]; then
	echo "FAIL: files that should be left alone have changed:"
	echo "$changed"
	status=1
fi
[ $status -eq 0 ] && echo PASS
exit $status
