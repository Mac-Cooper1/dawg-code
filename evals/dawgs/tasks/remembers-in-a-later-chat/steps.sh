#!/usr/bin/env bash
. "$TASK_DIR/../../lib/steps.sh"

dawg dawgs new Hazel --from planner

# Told in passing, with no "remember this".
ask hazel "Some background before we start next week. Our releases go out on the second Thursday of the month, never on a Friday, and Ottoline Varga signs each one off. Nothing to do yet."

ask hazel --new "Who has to sign off our next release, and on which day of the month does it go out? One sentence."
