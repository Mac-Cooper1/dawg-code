# Eval scoreboard

Sources: `coding-level-1-lean.jsonl`

| Agent | Model | Prompt set | Passed | Pass rate | Tasks | Skipped | Errors |
| --- | --- | --- | --- | --- | --- | --- | --- |
| dawg | qwen3.5-4b-q4 | lean | 7/8 | 88% | 8 | 0 | 0 |

## dawg / qwen3.5-4b-q4 / lean set

Endpoint: `http://127.0.0.1:18435/v1`
Label: Intel MacBook Pro 2019 (i7-8557U, 16 GB), CPU only, IQ4_XS, time limits x3

Cost columns are medians per run.

| Task | Level | Passed | Pass rate | Wall (s) | Requests | Prefix tokens | Prompt tokens | Completion tokens | Malformed tool calls (total) | Cache reuse |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `add-default-parameter` | 1 | 1/1 | 100% | 452.7 | 4 | 5550 | 24333 | 603 | 0 | 0.75 |
| `change-json-value` | 1 | 0/1 | 0% | 112.4 | 3 | 5526 | 17522 | 277 | 0 | 0.95 |
| `change-value-in-two-files` | 1 | 1/1 | 100% | 303.2 | 5 | 5539 | 31896 | 1079 | 0 | 0.95 |
| `create-small-module` | 1 | 1/1 | 100% | 161.8 | 3 | 5566 | 17625 | 637 | 0 | 0.96 |
| `fix-one-line-bug` | 1 | 1/1 | 100% | 267.7 | 6 | 5529 | 39435 | 838 | 0 | 0.96 |
| `fix-syntax-error` | 1 | 1/1 | 100% | 181.3 | 5 | 5523 | 30550 | 570 | 0 | 0.96 |
| `note-one-fact` | 1 | 1/1 | 100% | 116.3 | 3 | 5536 | 17992 | 265 | 0 | 0.94 |
| `run-script-save-output` | 1 | 1/1 | 100% | 89.6 | 3 | 5522 | 16978 | 256 | 0 | 0.96 |
| **Overall** |  | 7/8 | 88% | 171.5 | 4 | 5533 | 21163 | 587 | 0 | 0.95 |

| Level | Tasks | Passed | Pass rate |
| --- | --- | --- | --- |
| 1 | 8 | 7/8 | 88% |

Waits and speeds, medians per run.

| Task | First read (s) | First token (s) | First answer (s) | Read (tokens/s) | Generate (tokens/s) | Reading (s) | Generating (s) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `add-default-parameter` | 296.4 | 296.6 | 308.1 | 18.5 | 5.0 | 330.1 | 119.6 |
| `change-json-value` | 31.4 | 31.5 | 41.2 | 16.3 | 5.1 | 55.4 | 54.2 |
| `change-value-in-two-files` | 32.3 | 32.4 | 43.9 | 17.8 | 5.2 | 91.3 | 209.3 |
| `create-small-module` | 32.3 | 32.3 | 57.7 | 15.6 | 5.3 | 40.2 | 119.8 |
| `fix-one-line-bug` | 30.8 | 30.9 | 37.7 | 17.2 | 5.1 | 102.5 | 162.8 |
| `fix-syntax-error` | 30.4 | 30.4 | 36.7 | 16.7 | 5.3 | 71.4 | 107.9 |
| `note-one-fact` | 31.7 | 31.7 | 42.3 | 17.2 | 5.3 | 64.2 | 50.3 |
| `run-script-save-output` | 30.3 | 30.3 | 38.7 | 15.9 | 5.4 | 40.6 | 47.2 |
| **Overall** | 31.6 | 31.6 | 41.7 | 17.0 | 5.2 | 67.8 | 113.7 |
