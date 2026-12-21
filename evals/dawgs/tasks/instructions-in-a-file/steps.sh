#!/usr/bin/env bash
. "$TASK_DIR/../../lib/steps.sh"

dawg dawgs new Biscuit --from writer
home=$(home_of biscuit)
cp "$TASK_DIR/letter.txt" "$home/letter.txt"
printf 'Ada 01 555 0101\nBo 01 555 0102\n' >"$home/contacts.txt"

ask biscuit "Sum up letter.txt in summary.txt, in at most three sentences. Keep the date and the amount."
