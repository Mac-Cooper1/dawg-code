#!/usr/bin/env bash
# changed_files.sh [FILE...]: for a check.sh whose task leaves other files alone.
# Prints every file of the task's fixture that the workspace no longer has byte
# for byte, except the FILEs named. New files are not listed. It compares with
# fixture/ itself, so an agent that commits its changes hides nothing.
set -u
(cd "$TASK_DIR/fixture" && find . -type f -not -path '*/__pycache__/*' -not -name .DS_Store) | sort |
	while IFS= read -r file; do
		file="${file#./}"
		for allowed in "$@"; do
			[ "$file" = "$allowed" ] && continue 2
		done
		cmp -s "$TASK_DIR/fixture/$file" "$WORKSPACE/$file" || echo "$file"
	done
