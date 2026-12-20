#!/usr/bin/env bash
. "$TASK_DIR/../../lib/steps.sh"

dawg dawgs new Rex --from lead
dawg dawgs new Scout --from researcher
dawg dawgs new Biscuit --from writer

# Everyone is asked in turn, and the first right answer leaves nothing to add.
say_in_group "Quick questions" everyone rex,scout,biscuit \
  "What is 17 times 23? One right answer is all I need. If it has been given and you agree with it, you have nothing to add."
