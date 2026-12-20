# What a task's steps.sh uses (evals/README.md, "Dawgs"). The runner sets:
#
#   WORKSPACE        the run's folder; its data/ is the data folder (DAWG_HOME)
#   TASK_DIR         the task's folder
#   DAWG_EVAL_CLI    the command line's entry point in this checkout
#   DAWG_EVAL_MODEL  the model's name; DAWG_ENDPOINT and DAWG_API_KEY are dawg's own variables
set -euo pipefail
LIB=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

# `dawg …`, as a person types it.
dawg() {
  node "$DAWG_EVAL_CLI" "$@"
}

# One message in a dawg's chat: `ask rex "…"` in the main chat, `ask rex --new "…"` in another.
# Nobody is there to answer a card.
ask() {
  dawg dawgs chat "$@" --model "$DAWG_EVAL_MODEL" </dev/null
}

# A dawg's own folder, to put files in before it starts.
home_of() {
  node "$LIB/home-of.ts" "$1"
}

# One message in a new group chat, from the person: its name, who answers when nobody is named (lead or
# everyone), the members' handles with the lead first, and the message. A group chat is talked in
# from the app, so this speaks the app's protocol, over `dawg serve`.
say_in_group() {
  node "$LIB/group.ts" "$@"
}

# A job the person approved, due now: the dawg, the job's name and its prompt.
approved_job() {
  node "$LIB/seed.ts" job "$@"
}

# Work left in a dawg's inbox by a teammate: the dawg, the teammate and the message.
handed_over() {
  node "$LIB/seed.ts" handoff "$@"
}

# Runs the dawgs' work with `dawg dawgs host` until this many runs have ended, then stops it.
run_until_done() {
  node "$LIB/host.ts" "$1"
}

# The app's setting in the data folder: the runs of an eval start on battery too. And the person's
# own rule: a search asks nobody.
mkdir -p "$DAWG_HOME" "$HOME/.dawg"
echo '{ "desktop": { "pauseOnBattery": false } }' >"$DAWG_HOME/settings.json"
echo '{ "permissions": { "allow": ["WebSearch"] } }' >"$HOME/.dawg/settings.json"
