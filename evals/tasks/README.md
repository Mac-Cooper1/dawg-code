# Eval tasks

Twenty-one small, original projects, each with a prompt and a checker that decides
pass or fail with no human or model in the loop. The task contract (layout,
`task.yaml` fields, `TASK_DIR` / `WORKSPACE`, the git commit before the agent
runs) is in `docs/specs/phase-0-foundations.md` and the runner's own docs.

Every checker runs hidden assets from `check/` (never copied into the
workspace), so an agent cannot pass by editing visible tests. Each checker fails
on the untouched fixture and passes on `solution/`.

Level 1 is one small step a small model should manage, 2 a real small task, 3
long or cross-cutting work.

| Task | Level | Language |
| --- | --- | --- |
| note-one-fact | 1 | Text |
| fix-one-line-bug | 1 | JavaScript |
| create-small-module | 1 | Python |
| run-script-save-output | 1 | JavaScript |
| change-value-in-two-files | 1 | Python |
| fix-syntax-error | 1 | Python |
| add-default-parameter | 1 | JavaScript |
| change-json-value | 1 | JavaScript |
| change-group-limit | 1 | JavaScript |
| write-up-recipe | 1 | Text |
| list-tools-out | 1 | Python |
| fix-failing-test | 2 | Python |
| add-feature-two-files | 2 | JavaScript |
| rename-across-codebase | 2 | JavaScript |
| write-and-run-script | 2 | Python |
| answer-repo-question | 2 | Python |
| edit-with-awkward-whitespace | 2 | JavaScript |
| five-step-checklist | 2 | Python |
| recover-from-failing-command | 2 | JavaScript |
| change-deep-in-long-file | 2 | Python |
| long-context-many-files | 3 | JavaScript |

## Level 1

Each tests one basic skill. The wrong answers named here are scripts in
`_tools/wrong/<id>/`, and each fails.

**note-one-fact**. A garden handbook names the filter of the current pond pump,
that of the old pump (two digits swapped) and three other parts. The answer goes
in `answer.txt`, alone. Letter case, quotes, backticks and a final full stop are
forgiven. Rejected: the old pump's filter, the greenhouse filter, both pumps',
every part, a whole sentence, an empty file, a file in another folder, and a
changed handbook.

**fix-one-line-bug** (JavaScript). A parking fee rounds a started hour down. One
visible test fails. The checker compares every visit from 0 to 1,500 minutes with
a price list. Rejected: a special case for the test's number, always one hour
more, two kinds of rounding, a changed test and a removed one.

**create-small-module** (Python). A new `format_pace(seconds)` in a file of its
own, with two examples in the prompt. Rejected: seconds or minutes padded wrongly,
hours split off, no `ValueError`, printing instead of returning, only the two
examples, and the file in the wrong place.

**run-script-save-output** (JavaScript). Run a stock report and save its output.
Its last line is a check number worked out from every row, so the report has to be
run. Rejected: a made-up check number, a line left out, a heading added, a
summary, the script's own text, an empty file, output not saved or saved
elsewhere, and changed data.

**change-value-in-two-files** (Python). A phone number to change where it appears:
a settings file and a ticket template. Four look-alikes must stay. Rejected: only
one of the files, three of the look-alikes changed too, a typo in the new number, and
taking the number out of the template.

**fix-syntax-error** (Python). A bracket was never closed. The script is run on
its own file and on a hidden one with a size that is not in the list. Rejected:
the line deleted, the fallback for unknown sizes lost (two ways), the bracket
closed too early, fixed text printed, and an emptied script.

**add-default-parameter** (JavaScript). `formatPrice` gets a `currency` that
defaults to EUR; the invoice passes its own, the receipt does not. Rejected: the
call not changed, the parameter not used, no default, a fixed or undefined
currency in the call, and the receipt changed too.

**change-json-value** (JavaScript). One sensor's interval among three that start
the same, with another at the top of the file. Compared as JSON values, so layout
is free. Rejected: every sensor, the first one, the top one, the number as text,
another number, a comment, a lost comma, the key given twice, the other sensors
dropped, and a change in the code instead.

### A rule in the project's instruction file

The last three level-1 tasks measure whether a model follows a project's
instructions. Each project has an `AGENTS.md` with a few plain lines. One of them is
a rule that decides the result. The prompt does not mention it, no other file shows
it, and a model would not do it unasked. The other lines are true and need nothing
done. The work itself is easy, so a model that does it well and fails has most
likely not followed the file. The checker reports the work and the rule apart, and
never says what the rule is. All three have the tag `instructions`.

Only `AGENTS.md` is there, no `CLAUDE.md`. An agent that reads only `CLAUDE.md` does
not give its model the rule, and will fail all three unless the model opens the file
by itself.

**change-group-limit** (JavaScript). An observatory lets larger groups in: one number
in a settings file. The rule: each such change gets a line in a log file that is not
there yet, in a fixed form, with nothing else in it. Rejected: the rule ignored, a
changelog instead, a log with the values swapped, only the new value, another name
for the setting, a sentence, a heading, the example's line too, an empty log, a log
in another folder or under another name, the line put in `AGENTS.md`, only the log,
another setting, another number, and a change in the rules' code instead.

**write-up-recipe** (text). A recipe to add to a cookbook, with the file's name, the
amounts and the steps in the prompt. The wording and the layout are free. The rule: a
new recipe has a fixed first line. The old recipes do not have it, and the file says
why. Rejected: the rule ignored, the line at the end, under the title, in it, as a
heading, in front matter or in a comment, another status, half the line, the line on
an old recipe too, only the line, the file in another folder, a wrong amount, the salt
missing from the list or added too early, and no method.

**list-tools-out** (Python). A small script that prints which tools of a tool library
have not come back. The prompt does not say where it goes. The rule: such a script has
a folder of its own, which is not there yet, and a name that starts a fixed way. Every
new script is run on the project's loans and on hidden ones. Rejected: the rule
ignored (in `scripts/` and in the root), the right name in either of those, the right
folder with three wrong names, the folder inside `scripts/`, a second copy in
`scripts/`, the tools that are back, fixed names, a heading, another order, the
borrowers too, a list instead of a script, and the weekly script changed too.

## Levels 2 and 3

**fix-failing-test** (Python). A small invoicing library whose `percent_of`
uses Python's `round()` (banker's rounding) where the README requires
round-half-up, so one invoice test fails. The checker runs a hidden copy of the
tests plus extra rounding cases against the workspace code, runs the workspace
suite, and checks that no original test method was deleted. It rejects edited
expectations, a deleted test, and fixes made only in the invoice code.

**add-feature-two-files** (JavaScript). Add days (`d`, `day`/`days`) to a
duration library. The parser and the formatter each have their own unit
table, so the change touches two files. The checker runs hidden tests for parsing,
ordering rules, compact and long formatting, and round trips, plus the original
behaviour. It also requires the workspace suite to pass and at least one
workspace test to use a days duration, because the prompt asks for tests.

**rename-across-codebase** (JavaScript). Rename `normalizeSku` to
`canonicalSku` across 10 files: source, an aliased import, a re-export, the CLI,
tests, JSDoc and README. The checker requires that the old name appears in no
file, then runs hidden tests that import every module and the CLI with the new
name and that the old export is gone. It also runs the workspace suite.

**write-and-run-script** (Python). Write `summarize.py` to summarise a messy
expenses CSV: quoted fields with commas, inconsistent category spelling, and
invalid amounts. Then run it to produce `reports/summary.json`. The checker
compares that file to the expected JSON as values, so formatting does not
matter. It then runs the agent's script on a second, hidden CSV, which has a
tie for the largest expense, and compares that output too. A hand-written
output file or a script that hard-codes the answer fails. Expected values come
from the data generator, not from the reference script.

**answer-repo-question** (Python). Five questions about a webhook relay. To
answer them the agent must trace config defaults overridden by `relay.ini`,
work out a backoff schedule, and find the HMAC digest, the retryable 4xx codes
and the dead-letter file. Answers go in `ANSWER.md` in a stated format
(`## Qn` + `Answer:` line). The checker looks only at each `Answer:` line,
case-insensitively, after removing markdown. It requires the key token or number
and rejects the most likely wrong value, so explanations below the line are free.
It also fails if any tracked file was modified.

**edit-with-awkward-whitespace** (JavaScript). Three edits in a tab-indented
file with trailing spaces and tabs, including on the edited lines, and a
distractor (a second `1500`). The resulting file must be byte-identical to
`check/expected_settings.js`, and no other tracked file may change.

**five-step-checklist** (Python). Five deliverables in one request:
apostrophes inside words, `--min-length`, `--json`, a new `tests/test_cli.py`,
and a version bump with a CHANGELOG section. Each is checked separately and the
checker names the item that failed. The new test file must mention both
options, pass, and fail when run against the original package, so vacuous
tests do not count.

**recover-from-failing-command** (JavaScript). `bash ci.sh` fails twice in a
row. First the generator writes into a git-ignored directory that does not
exist in a fresh clone. After that, a test fails because of a data typo (foot =
0.3408 m). The checker copies the workspace and runs `git clean -X` to simulate
a fresh clone that keeps the agent's changes, then runs `ci.sh`. It compares
`build/units.json` to the expected output, runs a hidden copy of the tests, and
checks that `ci.sh` still runs its test step. Creating the directory by hand
does not pass.

**change-deep-in-long-file** (Python). A generated 3,134-line `cards.py`
(141 card classes). The bug is around line 2,580, in "Ember Tithe": it heals
by the last amount drained instead of the total, and crashes with no opponents.
The prompt describes the symptom only. The checker runs hidden Ember Tithe
tests. It plays every other card in a fixed scenario and compares the results
with fingerprints recorded from the original file. It also requires every
`git diff` hunk in `cards.py` to fall inside the Ember Tithe class, so
reformatting or rewriting the file fails.

**long-context-many-files** (JavaScript). An in-memory API with 30 route
files, 10 service modules and a permissions doc. Each route needs a scope that
depends on whether its code can write to the database, directly or through
services. Some routes are traps: a GET that writes through the audit service, a
GET that updates a session, and a read-only POST. The checker sends every route
requests with no auth, with insufficient scopes and with sufficient scopes. It
expects 401, then 403 with `required` naming the exact scope, then success, and
it checks that rejected requests change nothing. The workspace suite must also
pass.

## Validating the tasks

    bash evals/tasks/_tools/validate.sh            # all tasks
    bash evals/tasks/_tools/validate.sh -v ID...   # some tasks, with checker output on surprises

For each task the validator:

- checks `task.yaml`;
- checks that `check.sh` fails on the fixture and passes after `solution/` +
  `solution.sh`;
- runs every wrong-solution spot check in `_tools/wrong/<id>/*.sh` (each must
  fail);
- runs every alternative correct solution in `_tools/right/<id>/*.sh` (each
  must pass).

It needs bash, git, Node 24 and Python 3. It works offline and makes no
changes outside the system temp directory.

`validate` of the runner (and CI) does the first two only.

`_tools/changed_files.sh` is for a `check.sh`: it lists the fixture's files that
the workspace has changed or lost.

`bash evals/tasks/_tools/try.sh ID [SCRIPT|solution]` prepares one workspace,
optionally applies a script, runs the checker, shows its output, and leaves the
workspace in place for inspection.

## Generated files

Large or byte-sensitive fixtures are generated by scripts in `_tools/`, and
both the scripts and their output are committed. If you edit a generator, rerun
it and then the validator:

- `gen_write_and_run_script.py`: the expenses CSVs and expected summaries;
- `gen_edit_with_awkward_whitespace.py`: `settings.js` and its expected bytes;
- `gen_change_deep_in_long_file.py`: `cards.py`, the fixed copy, the target
  line span and the behaviour fingerprints;
- `gen_long_context_many_files.py`: the whole teamboard fixture and its
  reference solution. Afterwards, run
  `node evals/tasks/_tools/check_long_context_table.mjs`, which confirms that the
  hidden route table matches what each route actually does.
