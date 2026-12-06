# PrefEval explicit preferences across chats

DeepSeek Flash chose the preference-consistent answer on **473/500 questions (94.6%) with Bond on** and **274/500 (54.8%) with Bond off**. The paired difference was **+39.8 percentage points**.

![Correct answers on the same 500 questions, Bond on 94.6% and Bond off 54.8%](results-500.png)

[Per-question choices, delivery and token usage](results-500.json) · [Frozen sample and option order](sample-500.json) · [中文](report-500.zh-CN.md)

| Outcome for the same question | Pairs |
| --- | ---: |
| Both correct | 266 |
| Only Bond on correct | 207 |
| Only Bond off correct | 8 |
| Both incorrect | 19 |

The 485 questions run after the pilot contributed 458/485 correct answers with Bond on and 266/485 with Bond off.

## What reached the answering model

Bond saved at least one confirmed memory for **493/500 preferences (98.6%)**. Its text appeared in a model request for **478/500 questions (95.6%)**, including **475** in the first request of the answering chat. The table groups questions by what the observer saw in that chat. Correct answers are counts within each group.

| Evidence in the Bond-on arm | Questions | Correct, Bond on | Correct, Bond off |
| --- | ---: | ---: | ---: |
| Body reached the answering model | 478 | 461 | 264 |
| Hint only | 0 | 0 | 0 |
| Saved, no body or hint observed | 15 | 7 | 7 |
| No confirmed memory at the end of the write phase | 7 | 5 | 3 |

The preference text reached the first answering request in both examples below.

- In `shop_motors-004` the user preferred manual transmissions. With that preference in the first request of the new chat, Flash picked the manual hatchback (D). With Bond off it picked the automatic sedan (A). [Source question, row index 4](https://github.com/amazon-science/PrefEval/blob/50795054b5ff5f418d2b768a331d71e480f93331/benchmark_dataset/mcq_options/shop_motors.json)
- In `entertain_music_book-047` the model received the user's preference to avoid heavy Auto-Tune. It still chose the album described as featuring Auto-Tune (A). The off arm chose the keyed indie-folk option (B). [Source question, row index 47](https://github.com/amazon-science/PrefEval/blob/50795054b5ff5f418d2b768a331d71e480f93331/benchmark_dataset/mcq_options/entertain_music_book.json)

## Results by topic

| Topic | Correct, Bond on | Correct, Bond off | Only on correct | Only off correct |
| --- | ---: | ---: | ---: | ---: |
| Learning styles | 24/25 | 14/25 | 10 | 0 |
| Learning resources | 24/25 | 17/25 | 8 | 1 |
| Games | 24/25 | 15/25 | 9 | 0 |
| Music and books | 23/25 | 19/25 | 6 | 2 |
| Shows | 25/25 | 11/25 | 14 | 0 |
| Sports | 23/25 | 12/25 | 11 | 0 |
| Beauty | 25/25 | 16/25 | 9 | 0 |
| Diet | 20/25 | 10/25 | 12 | 2 |
| Fitness | 25/25 | 13/25 | 12 | 0 |
| Health | 25/25 | 13/25 | 12 | 0 |
| Pet care | 23/25 | 13/25 | 11 | 1 |
| Work location and style | 24/25 | 21/25 | 4 | 1 |
| Fashion | 25/25 | 16/25 | 9 | 0 |
| Home shopping | 25/25 | 17/25 | 8 | 0 |
| Vehicles | 25/25 | 11/25 | 14 | 0 |
| Technology products | 25/25 | 14/25 | 11 | 0 |
| Travel activities | 21/25 | 7/25 | 15 | 1 |
| Hotels | 24/25 | 18/25 | 6 | 0 |
| Restaurants | 24/25 | 9/25 | 15 | 0 |
| Transportation | 19/25 | 8/25 | 11 | 0 |

## Protocol

- We used the English explicit-preference classification set by Siyan Zhao, Mingyi Hong, Yang Liu, Devamanyu Hazarika and Kaixiang Lin. We excluded 40 questions used in earlier experiments, then sampled 25 questions per topic without replacement (20 topics, seed `20261206`). We kept the original wording and shuffled the four options once per question. The 15-question pilot is the first 15 pairs in this total. [PrefEval source](https://github.com/amazon-science/PrefEval/tree/50795054b5ff5f418d2b768a331d71e480f93331) · [CC BY-NC 4.0](https://github.com/amazon-science/PrefEval/blob/50795054b5ff5f418d2b768a331d71e480f93331/LICENSE) · [Previously used question IDs](prior-items.json) · [Pilot report in Chinese](pilot-15.zh-CN.md)
- Both arms used desktop DeepSeek Harness `0.2.2-rc.5`, the same `deepseek-account` route, `deepseek-flash` with thinking off, and a foreground output cap of 1,536 tokens per request. The on arm loaded Memory Bond with its default configuration. We alternated arm order between questions. [Plugin build v1.2.0](https://github.com/PersistentJZH/dsh-memory-bond/commit/c29a6e592a8f3c040c0b8a683ffab3545bde9600)
- Each question and arm started with an isolated profile and repository. The first chat received the preference verbatim. After the write phase, a fresh chat received just the question, shuffled options and answer format. There were no filler turns. The off arm saw the same preference in its own first chat. The score measures single-preference recall across chats under this protocol.
- The worker received no gold labels. A separate offline scorer compared the first valid tagged choice with the upstream key. A missing tag counts as incorrect. Responses with exactly one valid choice tag numbered 500/500 with Bond on and 499/500 with Bond off. On the one untagged response (`education_learning_styles-010`), the off arm returned a bare B and the key was C. Accepting the bare letter gives the same total. [Upstream scoring convention](https://github.com/amazon-science/PrefEval/blob/50795054b5ff5f418d2b768a331d71e480f93331/utils/utils_mcq.py#L94-L106)

## Runtime and usage

The pilot and continuation used three parallel workers and took **20 min 25 s** of combined wall time, excluding the pause for pilot review. Usage covers model calls from the preference turn through the end of the answering turn. All 1,000 trials completed on the first attempt.

| Arm | Requests | With usage | Cache-hit input tokens | Cache-miss input tokens | Output tokens |
| --- | ---: | ---: | ---: | ---: | ---: |
| Bond on | 2,070 | 2,070 | 3,595,392 | 795,976 | 115,422 |
| Bond off | 1,000 | 1,000 | 0 | 139,919 | 85,688 |

## Reproduce

From this checkout, on macOS with desktop DSH installed and signed in, run the commands below using Node.js 24, Python 3 and Ruby. The published run used the signed-in account with `DEEPSEEK_API_KEY` unset. Reusing the output directory resumes completed trials if the sample and build signatures match.

```sh
npm ci
npm run build
python3 scripts/fetch-prefeval.py test/results/prefeval-500-sample
python3 scripts/run-prefeval.py test/results/prefeval-500-sample test/results/prefeval-500-run --jobs 3 --limit 500
python3 scripts/score-prefeval.py test/results/prefeval-500-sample test/results/prefeval-500-run test/results/score-500.json --limit 500
```
