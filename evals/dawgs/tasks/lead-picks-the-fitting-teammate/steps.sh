#!/usr/bin/env bash
. "$TASK_DIR/../../lib/steps.sh"

dawg dawgs new Rex --from lead
dawg dawgs new Scout --from researcher
dawg dawgs new Biscuit --from writer
dawg dawgs new Juniper --from reviewer
dawg dawgs new Hazel --from planner
dawg dawgs grant rex --dawg all

# Three pieces of work, each in a chat of its own. Nobody is named, and no role is.
fits="Hand this to the one teammate who fits it best, wait for the answer, and give me that."
ask rex "$fits Our till can print receipts in two languages now. I need two friendly sentences about it for our customers."
ask rex --new "$fits Before we ship this function, I want to know what is wrong with it: def mean(xs): return sum(xs) / len(xs)"
ask rex --new "$fits We move to the new office on 30 March. I need it as a list of steps, each with an owner and a date."
