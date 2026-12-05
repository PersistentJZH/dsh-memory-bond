# 仓库约定基准

这套基准测量新会话能否根据已保存的仓库约定，为给定任务执行正确的 Make 目标。它在真实 DSH 宿主中执行工具，由本地脚本提供模型响应。默认将同一批任务分别交给关键词检索和混合检索，两组共用仓库、索引和动作选择策略。

## 首版实测

2026 年 12 月 4 日，使用 DSH `0.2.2-rc.5` 在 macOS arm64 上运行 34 个场景，每个场景 5 种问法。每组的 170 题中，155 题要求执行指定命令，15 题要求跳过。一次任务完成可以是正确执行，也可以是正确跳过。[逐题结果（JSON）](./benchmarks/repository-tasks.json)

| 检索模式 | 任务完成 | 正确执行 | 正确跳过 | 执行了错误命令 | 漏执行 |
| --- | ---: | ---: | ---: | ---: | ---: |
| SQLite FTS5 关键词 | 120/170（70.6%） | 105 | 15 | 28 | 22 |
| 关键词 + 中英文 BGE 向量 | 137/170（80.6%） | 122 | 15 | 32 | 1 |

在相同的提问上，混合检索多完成了 17 题，完成率提高 **10 个百分点**。漏执行从 22 次减少到 1 次，同时选错命令从 28 次增加到 32 次。两组都使用固定的首项选择策略。这个结果说明，加入向量后，脚本在这组问法下更常找到并执行正确约定。真实模型会不会主动查阅、如何从多个候选中选择，还需单独测量。

## 运行

在源码仓库根目录运行以下命令。需要 Node.js 22.18 或更高版本、Git、Make 和本机 DSH 宿主。`npm ci` 会链接仓库内的英文、中文 BGE 模型包及 ONNX 运行时。默认宿主为 macOS 的 `/Applications/DeepSeek Harness.app`。其他应用位置可设置 `DSH_APP`。使用独立 DSH 安装时，将 `DSH_INSTALL_DIR` 设为其包根目录，其中的 `package.json` 应能作为解析 `@deepseek-ai/dsh-agent` 等宿主依赖的入口。

```sh
npm ci
npm run build
mkdir -p test/results
npm run benchmark:tasks -- --rounds 1 --output test/results/tasks-smoke.json
npm run benchmark:tasks -- --output test/results/tasks.json
```

第一条基准命令每个场景取一种表述，可检查宿主、模型加载和报告输出。完整运行默认取五轮，每种检索模式各执行 170 次任务。两个模式的先后顺序按题目和轮次交替。每次执行独立创建会话，脚本退出时清理七个临时 Git 仓库及独立的 DSH profile，指定位置的 JSON 报告可留作比较。

## 任务与计分

主仓库含 28 条中英文约定，每条对应一个不含任务语义的 Make 目标。另六个场景覆盖已更正的命令、相邻仓库同主题的不同约定、已撤回的记录、已不存在的目标、空仓库和主动投递。每个场景有五种提问。[题集与判分函数](../scripts/benchmark-scenarios.mjs)

脚本先读取模型实际收到的运行时上下文。如果其中已有完整命令，就直接执行。否则按当前模式检索一次，尝试第一个结果。DSH 的 Bash 工具在对应仓库运行所选 Make 目标，目标会将标记写入文件。正确命令必须恰好产生一次预期标记。应当跳过的任务要求既未尝试命令，也没有落盘标记。[动作选择](../scripts/benchmark-bond.mjs) · [宿主执行与回执采集](../scripts/benchmark-tasks.mjs)

| 报告字段 | 如何解读 |
| --- | --- |
| `totals`、`byScenario` | 查看总体及分场景的成功数与成功率。默认配对还报告两组的百分点差，以及同一题仅一组成功的次数。 |
| `samples` | 核对每道题的提问、所选动作、预期和实际标记、模型请求次数，以及发生检索时的覆盖状态。 |
| `indexing` | Bond 适配器等待后台索引并验证中英文模型均已生成向量。它还校验关键词检索不调用查询编码器，主仓库混合检索的覆盖完整且执行了本地编码。 |
| `emptyOverhead` | 在空库加载插件前后，对中、英文请求各采集五对样本，按 UTF-8 字节分别计量系统提示、运行时上下文和序列化工具定义。模型计费需另用提供方的分词和缓存数据测量。 |

## 比较动作选择策略

保持混合检索结果相同，`scripts/benchmark-conditions.mjs` 提供三种实验策略。第一种采用首项可见的动作，遇到条件预览时跳过。第二种在工具返回条件预览或前两项融合分数的相对差距不超过 10% 时核对适用条件。第三种每次搜索都核对。后两种策略从预览中选定候选后，会调用 `project_memory_read` 读取该版本，再执行动作。核对使用前三项中的同语言条件，以本地向量衡量与提问的相似度。最高分至少为 0.45，存在次高分时还需领先至少 0.05，否则暂缓执行。报告的 `first`、`closeOnly`、`checked` 分别对应这三组。

```sh
npm run benchmark:tasks -- --adapter scripts/benchmark-conditions.mjs --output test/results/conditions.json
```

自定义插件也可提供 ES 模块适配器，以 `mount` 加载插件，以 `seed` 建立数据。使用 `search` 发出宿主工具调用、`result` 从真实工具返回中选出动作。仅注入上下文的插件可用 `contextualAction` 从可见消息中提取命令。仓库附带独立关键词工具示例，可单独验证适配器入口。

```sh
npm run benchmark:tasks -- --adapter scripts/benchmark-example.mjs --rounds 1 --output test/results/example.json
```

## 测量耗时

- `npm run verify:dsh -- --benchmark` 在真实 DSH CLI 进程中分别测试精确主题和混合检索。每条路径启动 20 个新进程，每进程调用三次，分别汇总首次及同进程后两次调用的 P95 毫秒数。独立安装还需以 `DSH_CLI` 指向对应的 CLI 可执行文件。
- `npm run benchmark:scale` 在本地 SQLite 与模拟宿主中测量 100、1000、5000 条记录及跨项目分布下的操作耗时，包括组装索引、读取、关键词查询和写入。每项预热后取七次测量的中位数，逐行输出 JSON。该命令可以独立于 DSH 桌面应用运行。
