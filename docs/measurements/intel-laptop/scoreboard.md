# Eval scoreboard

Sources: `coding-level-1-full.jsonl`, `coding-level-1-lean.jsonl`

| Agent | Model | Prompt set | Passed | Pass rate | Tasks | Skipped | Errors |
| --- | --- | --- | --- | --- | --- | --- | --- |
| dawg | qwen3.5-4b-q4 | full | 7/8 | 88% | 8 | 0 | 0 |
| dawg | qwen3.5-4b-q4 | lean | 7/8 | 88% | 8 | 0 | 0 |

## dawg / qwen3.5-4b-q4 / full set

Endpoint: `http://127.0.0.1:18435/v1`
Label: Intel MacBook Pro 2019 (i7-8557U, 16 GB), CPU only, IQ4_XS, time limits x3

Cost columns are medians per run.

| Task | Level | Passed | Pass rate | Wall (s) | Requests | Prefix tokens | Prompt tokens | Completion tokens | Malformed tool calls (total) | Cache reuse |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `add-default-parameter` | 1 | 1/1 | 100% | 623.7 | 4 | 9873 | 41636 | 603 | 0 | 0.75 |
| `change-json-value` | 1 | 0/1 | 0% | 519.2 | 3 | 9851 | 30502 | 254 | 0 | 0.66 |
| `change-value-in-two-files` | 1 | 1/1 | 100% | 639.4 | 5 | 9865 | 52548 | 753 | 0 | 0.80 |
| `create-small-module` | 1 | 1/1 | 100% | 762.9 | 6 | 9889 | 63316 | 1427 | 0 | 0.84 |
| `fix-one-line-bug` | 1 | 1/1 | 100% | 738.4 | 7 | 9854 | 77747 | 979 | 0 | 0.85 |
| `fix-syntax-error` | 1 | 1/1 | 100% | 568.4 | 4 | 9845 | 41609 | 432 | 0 | 0.75 |
| `note-one-fact` | 1 | 1/1 | 100% | 525.6 | 3 | 9859 | 30921 | 214 | 0 | 0.66 |
| `run-script-save-output` | 1 | 1/1 | 100% | 522.1 | 3 | 9849 | 29958 | 326 | 0 | 0.67 |
| **Overall** |  | 7/8 | 88% | 596.1 | 4 | 9857 | 41623 | 518 | 0 | 0.75 |

| Level | Tasks | Passed | Pass rate |
| --- | --- | --- | --- |
| 1 | 8 | 7/8 | 88% |

Waits and speeds, medians per run.

| Task | First read (s) | First token (s) | First answer (s) | Read (tokens/s) | Generate (tokens/s) | Reading (s) | Generating (s) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `add-default-parameter` | 459.7 | 459.7 | 469.4 | 21.1 | 4.7 | 493.6 | 127.8 |
| `change-json-value` | 439.8 | 439.9 | 448.4 | 22.1 | 4.9 | 464.7 | 51.7 |
| `change-value-in-two-files` | 442.1 | 442.1 | 454.5 | 21.8 | 4.8 | 480.4 | 155.9 |
| `create-small-module` | 443.4 | 443.5 | 453.2 | 21.7 | 4.8 | 463.4 | 296.2 |
| `fix-one-line-bug` | 444.6 | 444.6 | 453.0 | 21.4 | 4.7 | 528.2 | 206.6 |
| `fix-syntax-error` | 440.8 | 440.8 | 448.1 | 21.9 | 4.9 | 477.1 | 88.2 |
| `note-one-fact` | 444.9 | 445.0 | 452.3 | 21.8 | 4.9 | 479.9 | 43.5 |
| `run-script-save-output` | 441.4 | 441.4 | 450.5 | 22.1 | 4.9 | 453.0 | 65.9 |
| **Overall** | 442.8 | 442.8 | 452.6 | 21.8 | 4.9 | 478.5 | 108.0 |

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
