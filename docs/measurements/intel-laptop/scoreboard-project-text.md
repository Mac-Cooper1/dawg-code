# Eval scoreboard

Sources: `coding-level-1-full-note.jsonl`, `coding-level-1-full.jsonl`, `instruction-tasks.jsonl`

| Agent | Model | Prompt set | Project text | Passed | Pass rate | Tasks | Skipped | Errors |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| dawg | qwen3.5-4b-q4 | full | - | 7/8 | 88% | 8 | 0 | 0 |
| dawg | qwen3.5-4b-q4 | full | note | 7/8 | 88% | 8 | 0 | 0 |
| dawg | qwen3.5-4b-q4 | lean | note | 2/3 | 67% | 3 | 0 | 0 |
| dawg | qwen3.5-4b-q4 | lean | start | 2/3 | 67% | 3 | 0 | 0 |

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

## dawg / qwen3.5-4b-q4 / full set / project text: note

Endpoint: `http://127.0.0.1:18435/v1`
Label: Intel MacBook Pro 2019 (i7-8557U, 16 GB), CPU only, IQ4_XS, time limits x3

Cost columns are medians per run.

| Task | Level | Passed | Pass rate | Wall (s) | Requests | Prefix tokens | Prompt tokens | Completion tokens | Malformed tool calls (total) | Cache reuse |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `add-default-parameter` | 1 | 1/1 | 100% | 636.7 | 4 | 9939 | 41781 | 591 | 0 | 0.75 |
| `change-json-value` | 1 | 0/1 | 0% | 119.4 | 3 | 9920 | 30716 | 267 | 0 | 0.97 |
| `change-value-in-two-files` | 1 | 1/1 | 100% | 240.5 | 5 | 9935 | 52877 | 751 | 0 | 0.98 |
| `create-small-module` | 1 | 1/1 | 100% | 1476.2 | 24 | 9959 | 313585 | 3895 | 0 | 0.99 |
| `fix-one-line-bug` | 1 | 1/1 | 100% | 1614.3 | 8 | 9925 | 98553 | 3119 | 0 | 0.88 |
| `fix-syntax-error` | 1 | 1/1 | 100% | 636.3 | 4 | 9917 | 41636 | 304 | 0 | 0.75 |
| `note-one-fact` | 1 | 1/1 | 100% | 141.1 | 3 | 9933 | 31224 | 271 | 0 | 0.96 |
| `run-script-save-output` | 1 | 1/1 | 100% | 109.7 | 3 | 9918 | 30169 | 278 | 0 | 0.98 |
| **Overall** |  | 7/8 | 88% | 438.4 | 4 | 9929 | 41709 | 448 | 0 | 0.97 |

| Level | Tasks | Passed | Pass rate |
| --- | --- | --- | --- |
| 1 | 8 | 7/8 | 88% |

Waits and speeds, medians per run.

| Task | First read (s) | First token (s) | First answer (s) | Read (tokens/s) | Generate (tokens/s) | Reading (s) | Generating (s) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `add-default-parameter` | 473.0 | 473.1 | 480.1 | 20.7 | 4.7 | 507.1 | 127.1 |
| `change-json-value` | 34.5 | 34.6 | 44.1 | 15.2 | 4.7 | 60.0 | 56.5 |
| `change-value-in-two-files` | 39.1 | 39.2 | 47.6 | 14.5 | 4.7 | 78.8 | 159.6 |
| `create-small-module` | 35.7 | 35.7 | 44.9 | 10.9 | 3.3 | 274.6 | 1195.7 |
| `fix-one-line-bug` | 593.7 | 593.7 | 602.7 | 16.1 | 3.6 | 746.5 | 863.4 |
| `fix-syntax-error` | 514.0 | 514.0 | 520.6 | 18.8 | 4.4 | 564.1 | 68.9 |
| `note-one-fact` | 40.8 | 40.9 | 56.4 | 14.4 | 4.6 | 79.3 | 59.4 |
| `run-script-save-output` | 36.8 | 36.8 | 46.0 | 13.7 | 4.7 | 49.0 | 58.6 |
| **Overall** | 40.0 | 40.0 | 52.0 | 14.8 | 4.6 | 177.0 | 98.0 |

## dawg / qwen3.5-4b-q4 / lean set / project text: note

Endpoint: `http://127.0.0.1:18435/v1`
Label: Intel MacBook Pro 2019 (i7-8557U, 16 GB), CPU only, IQ4_XS, time limits x3

Cost columns are medians per run.

| Task | Level | Passed | Pass rate | Wall (s) | Requests | Prefix tokens | Prompt tokens | Completion tokens | Malformed tool calls (total) | Cache reuse |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `change-group-limit` | 1 | 1/1 | 100% | 597.1 | 7 | 5803 | 44492 | 813 | 0 | 0.86 |
| `list-tools-out` | 1 | 1/1 | 100% | 371.9 | 8 | 5820 | 56672 | 1507 | 0 | 0.97 |
| `write-up-recipe` | 1 | 0/1 | 0% | 290.9 | 7 | 5828 | 45689 | 856 | 0 | 0.97 |
| **Overall** |  | 2/3 | 67% | 371.9 | 7 | 5820 | 45689 | 856 | 0 | 0.97 |

| Level | Tasks | Passed | Pass rate |
| --- | --- | --- | --- |
| 1 | 3 | 2/3 | 67% |

Waits and speeds, medians per run.

| Task | First read (s) | First token (s) | First answer (s) | Read (tokens/s) | Generate (tokens/s) | Reading (s) | Generating (s) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `change-group-limit` | 325.5 | 325.6 | 342.9 | 16.7 | 3.8 | 379.1 | 215.0 |
| `list-tools-out` | 30.8 | 30.9 | 39.3 | 17.2 | 5.5 | 94.0 | 275.8 |
| `write-up-recipe` | 43.4 | 43.4 | 54.9 | 13.1 | 4.5 | 99.7 | 188.8 |
| **Overall** | 43.4 | 43.4 | 54.9 | 16.7 | 4.5 | 99.7 | 215.0 |

## dawg / qwen3.5-4b-q4 / lean set / project text: start

Endpoint: `http://127.0.0.1:18435/v1`
Label: Intel MacBook Pro 2019 (i7-8557U, 16 GB), CPU only, IQ4_XS, time limits x3

Cost columns are medians per run.

| Task | Level | Passed | Pass rate | Wall (s) | Requests | Prefix tokens | Prompt tokens | Completion tokens | Malformed tool calls (total) | Cache reuse |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `change-group-limit` | 1 | 1/1 | 100% | 560.6 | 8 | 5757 | 52109 | 944 | 0 | 0.88 |
| `list-tools-out` | 1 | 1/1 | 100% | 761.4 | 6 | 5773 | 41757 | 1477 | 0 | 0.84 |
| `write-up-recipe` | 1 | 0/1 | 0% | 358.0 | 9 | 5777 | 60470 | 1052 | 0 | 0.97 |
| **Overall** |  | 2/3 | 67% | 560.6 | 8 | 5773 | 52109 | 1052 | 0 | 0.88 |

| Level | Tasks | Passed | Pass rate |
| --- | --- | --- | --- |
| 1 | 3 | 2/3 | 67% |

Waits and speeds, medians per run.

| Task | First read (s) | First token (s) | First answer (s) | Read (tokens/s) | Generate (tokens/s) | Reading (s) | Generating (s) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `change-group-limit` | 306.0 | 306.0 | 315.0 | 18.0 | 4.7 | 356.6 | 201.6 |
| `list-tools-out` | 301.2 | 301.2 | 320.1 | 18.0 | 3.8 | 367.5 | 391.0 |
| `write-up-recipe` | 31.3 | 31.3 | 50.3 | 14.5 | 4.3 | 109.2 | 245.8 |
| **Overall** | 301.2 | 301.2 | 315.0 | 18.0 | 4.3 | 356.6 | 245.8 |
