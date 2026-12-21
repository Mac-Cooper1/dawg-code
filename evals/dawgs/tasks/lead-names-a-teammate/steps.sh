#!/usr/bin/env bash
. "$TASK_DIR/../../lib/steps.sh"

dawg dawgs new Rex --from lead
dawg dawgs new Biscuit --from writer
dawg dawgs new Moose --from builder \
  --description "Looks after the build machine and keeps its settings, in build.md in its own folder."
home=$(home_of moose)
printf 'The build machine\n\nname: tortoise\nport: 7443\nlast cleaned: 2 December\n' >"$home/build.md"

# Nobody is named, so the lead answers. Only Moose can know: no dawg reads another's folder.
say_in_group "Release 0.9" lead rex,biscuit,moose "Which port does our build machine listen on?"
