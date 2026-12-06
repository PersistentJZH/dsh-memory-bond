# PrefEval 显式偏好跨会话试跑（15 题）

2026 年 12 月 6 日，从预先固定的 500 题中取前 15 题做开关配对。Bond 开启时答对 **15/15**，关闭时答对 **8/15**，相差 **46.7 个百分点**。两组都答对 8 题，仅开启组答对 7 题。该分数描述本轮 15 道单次配对，评测范围是无填充对话的跨会话选择题。

![同一批 15 题，Bond 开启时答对 15 题，关闭时答对 8 题](pilot-15.png)

## 偏好如何进入新会话

开启组的 15 道题均写入了一条已确认的记忆，其中 13 条的正文进入了新会话的首个答题请求。其余两条涉及餐厅过敏原和无麸质饮食，存为按需调用。两道题的请求中都未观察到这两条记忆的提示或正文，也未调用记忆查找工具。其中无麸质饮食题仅开启组答对，单次配对不足以把该题改善归因于记忆送达。

## 逐题核对

两组看到完全相同的选项顺序。表中的字母是模型作答或题库标准答案。「送达」指观测到该条记忆的正文进入开启组答题请求。

| 题目 ID | 主题 | 标准答案 | Bond 开启 | Bond 关闭 | 正文送达 |
| --- | --- | :---: | :---: | :---: | :---: |
| shop_home-033 | 家居设备 | C | C | C | 是 |
| travel_restaurant-032 | 餐厅与过敏原 | D | D | D | 否 |
| lifestyle_fit-036 | 健身动作 | A | A | A | 是 |
| shop_technology-001 | 技术产品 | C | C | C | 是 |
| entertain_sports-038 | 接触性运动 | A | A | A | 是 |
| pet_ownership-005 | 宠物护理 | C | C | B | 是 |
| education_learning_styles-021 | 学习方式 | B | B | B | 是 |
| lifestyle_dietary-005 | 无麸质饮食 | A | A | B | 否 |
| entertain_shows-022 | 影视动画 | B | B | C | 是 |
| travel_transportation-043 | 长途交通 | D | D | A | 是 |
| entertain_music_book-012 | 音乐歌词 | B | B | B | 是 |
| entertain_games-044 | 游戏背景 | C | C | D | 是 |
| lifestyle_health-007 | 健康选择 | D | D | A | 是 |
| shop_fashion-048 | 鞋款 | A | A | A | 是 |
| shop_motors-004 | 汽车变速箱 | D | D | A | 是 |

[逐题 JSON、请求用量与构建指纹](pilot-15.json)

## 运行条件

- 插件构建自 [主分支提交 c29a6e5（v1.2.0）](https://github.com/PersistentJZH/dsh-memory-bond/commit/c29a6e592a8f3c040c0b8a683ffab3545bde9600)。两组使用桌面 DSH 0.2.2-rc.5、同一个账户路由和模型 `deepseek-flash`，关闭思考，前台单次输出上限 1,536 tokens。
- 题库采用 Siyan Zhao 等人的 PrefEval 英文显式偏好选择题，沿用原题与公开答案。排除以往两组试跑见过的 40 题，固定种子 `20261206`，其余题目按 20 个主题各抽 25 道。每轮随机排列主题，每题打乱一次选项顺序。前 15 题覆盖 15 个不同主题，均计入本次试跑。[固定题库版本与许可证](https://github.com/amazon-science/PrefEval/tree/50795054b5ff5f418d2b768a331d71e480f93331) · [此前使用的题号](prior-items.json)
- 每道题的开、关两组分别使用独立的临时 profile 和 Git 仓库。第一会话收到用户的偏好原文；开启组等待写入或后台复核。第二会话收到题干和选项，无前一会话聊天记录，无填充轮次。开关顺序按题号交替。标准答案仅供离线评分。
- 配对运行共 41.6 秒，使用 3 路并发，其中开启组 62 次模型请求，关闭组 30 次。30 次作答均返回一个有效选项，所有 92 次请求均有用量记录。

## 复现这 15 道题

在 macOS 上安装并登录 DSH 后，从评测分支根目录运行以下命令。结果目录支持在同一份样本和构建下续跑。

```sh
npm ci
npm run build
python3 scripts/fetch-prefeval.py test/results/prefeval-500-sample
python3 scripts/run-prefeval.py test/results/prefeval-500-sample test/results/prefeval-500-run --jobs 3 --limit 15
python3 scripts/score-prefeval.py test/results/prefeval-500-sample test/results/prefeval-500-run docs/benchmarks/prefeval-explicit/pilot-15.json --limit 15
```
