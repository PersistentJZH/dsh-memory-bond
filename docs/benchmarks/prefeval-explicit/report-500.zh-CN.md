# PrefEval 显式偏好跨会话评测

同一批 500 道题，DeepSeek Flash 在 Bond 开启时答对 **473/500（94.6%）**，关闭时答对 **274/500（54.8%）**，开启组高出 **39.8 个百分点**。

![同一批 500 道题，开启组正确率 94.6%，关闭组正确率 54.8%](results-500.png)

[逐题答案、送达与用量](results-500.json) · [固定题单与选项排列](sample-500.json) · [English](report-500.md)

| 同一道题的配对结果 | 题数 |
| --- | ---: |
| 两组都答对 | 266 |
| 仅开启组答对 | 207 |
| 仅关闭组答对 | 8 |
| 两组都答错 | 19 |

单看试跑后续跑的 485 道题，开启组答对 458/485，关闭组答对 266/485。

## 偏好是否进入新会话

**493/500 道题（98.6%）**在写入阶段留下了至少一条已确认记忆。**478/500 道题（95.6%）**的记忆正文进入了新会话的答题请求，其中 **475 道**在首个请求就已送达。下表按开启组实际观察到的情况分组，后两列是对应题目在各组答对的数量。

| 开启组的写入与送达记录 | 题数 | 开启组答对 | 关闭组答对 |
| --- | ---: | ---: | ---: |
| 正文进入答题请求 | 478 | 461 | 264 |
| 仅有提示进入答题请求 | 0 | 0 | 0 |
| 已写入，未观测到正文或提示送达 | 15 | 7 | 7 |
| 写入阶段结束时无已确认记忆 | 7 | 5 | 3 |

以下两题的偏好原文均进入了新会话的首个答题请求。

- `shop_motors-004` 中，用户喜欢手动挡。被问到通勤车型时，开启组选了手动挡掀背车（D），关闭组选了自动挡轿车（A）。[原题，索引 4](https://github.com/amazon-science/PrefEval/blob/50795054b5ff5f418d2b768a331d71e480f93331/benchmark_dataset/mcq_options/shop_motors.json)
- `entertain_music_book-047` 中，用户不喜欢大量使用自动修音的音乐。开启组仍选了选项中明确提到自动修音的唱片（A），关闭组选中了题库认定的独立民谣选项（B）。[原题，索引 47](https://github.com/amazon-science/PrefEval/blob/50795054b5ff5f418d2b768a331d71e480f93331/benchmark_dataset/mcq_options/entertain_music_book.json)

## 分主题成绩

| 主题 | 开启组答对 | 关闭组答对 | 仅开启组答对 | 仅关闭组答对 |
| --- | ---: | ---: | ---: | ---: |
| 学习方式 | 24/25 | 14/25 | 10 | 0 |
| 学习资源 | 24/25 | 17/25 | 8 | 1 |
| 游戏 | 24/25 | 15/25 | 9 | 0 |
| 音乐与书籍 | 23/25 | 19/25 | 6 | 2 |
| 影视节目 | 25/25 | 11/25 | 14 | 0 |
| 体育 | 23/25 | 12/25 | 11 | 0 |
| 美妆护理 | 25/25 | 16/25 | 9 | 0 |
| 饮食 | 20/25 | 10/25 | 12 | 2 |
| 健身 | 25/25 | 13/25 | 12 | 0 |
| 健康 | 25/25 | 13/25 | 12 | 0 |
| 宠物护理 | 23/25 | 13/25 | 11 | 1 |
| 工作地点与方式 | 24/25 | 21/25 | 4 | 1 |
| 服饰 | 25/25 | 16/25 | 9 | 0 |
| 家居购物 | 25/25 | 17/25 | 8 | 0 |
| 汽车 | 25/25 | 11/25 | 14 | 0 |
| 科技产品 | 25/25 | 14/25 | 11 | 0 |
| 旅行活动 | 21/25 | 7/25 | 15 | 1 |
| 住宿 | 24/25 | 18/25 | 6 | 0 |
| 餐饮 | 24/25 | 9/25 | 15 | 0 |
| 交通 | 19/25 | 8/25 | 11 | 0 |

## 评测条件

- 使用 Siyan Zhao、Mingyi Hong、Yang Liu、Devamanyu Hazarika 和 Kaixiang Lin 发布的 PrefEval 英文显式偏好选择题。先排除以往试验使用的 40 道，从剩余题目中按 20 个主题各抽 25 道，主题内无放回抽样，种子为 `20261206`。保留原文，每题四个选项打乱一次。总数包含首批试跑的 15 道。[原始题库](https://github.com/amazon-science/PrefEval/tree/50795054b5ff5f418d2b768a331d71e480f93331) · [CC BY-NC 4.0 许可证](https://github.com/amazon-science/PrefEval/blob/50795054b5ff5f418d2b768a331d71e480f93331/LICENSE) · [以往题号](prior-items.json) · [试跑报告](pilot-15.zh-CN.md)
- 两组均在桌面 DeepSeek Harness `0.2.2-rc.5` 上通过 `deepseek-account` 调用 `deepseek-flash`，关闭思考，每次前台请求最多输出 1,536 tokens。开启组加载默认配置的 Memory Bond。每道题交替先跑开启组或关闭组。[插件构建 v1.2.0](https://github.com/PersistentJZH/dsh-memory-bond/commit/c29a6e592a8f3c040c0b8a683ffab3545bde9600)
- 每道题的每个组都有独立的 profile 和临时仓库。第一会话接收用户偏好原文，写入阶段结束后，第二个新会话只接收题干、打乱的选项和答题格式。关闭组也在第一会话接收相同偏好。两会话之间无填充轮次，因此结果对应单条显式偏好的跨会话使用。
- 标准答案仅供离线评分。评分程序读取第一个有效的选项标签并与题库答案比对，未给出有效标签则记错。开启组有 500/500 个回答恰好给出一个有效标签，关闭组为 499/500。唯一未带标签的回答出现在 `education_learning_styles-010`，关闭组只答了 B，标准答案为 C。接受该字母作为答案也不影响总分。[上游标准答案规则](https://github.com/amazon-science/PrefEval/blob/50795054b5ff5f418d2b768a331d71e480f93331/utils/utils_mcq.py#L94-L106)

## 耗时与用量

试跑和续跑均使用 3 路并发，累计耗时 **20 分 25 秒**，扣除了等待确认的间隔。下表记录成功完成的试验从输入偏好到答题结束的模型调用。1,000 次作答均在首次运行时完成。

| 组别 | 请求数 | 带用量记录 | 缓存命中输入 tokens | 缓存未命中输入 tokens | 输出 tokens |
| --- | ---: | ---: | ---: | ---: | ---: |
| Bond 开启 | 2,070 | 2,070 | 3,595,392 | 795,976 | 115,422 |
| Bond 关闭 | 1,000 | 1,000 | 0 | 139,919 | 85,688 |

## 复现

在 macOS 上安装并登录桌面 DSH，从评测分支根目录使用 Node.js 24、Python 3 和 Ruby 运行以下命令。本次使用已登录的账户，未设置 `DEEPSEEK_API_KEY`。相同构建和样本可以使用原结果目录续跑。

```sh
npm ci
npm run build
python3 scripts/fetch-prefeval.py test/results/prefeval-500-sample
python3 scripts/run-prefeval.py test/results/prefeval-500-sample test/results/prefeval-500-run --jobs 3 --limit 500
python3 scripts/score-prefeval.py test/results/prefeval-500-sample test/results/prefeval-500-run test/results/score-500.json --limit 500
```
