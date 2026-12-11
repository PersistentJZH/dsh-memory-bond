<p align="center">
  <img src="./client/memory-icon.svg" width="88" height="88" alt="DSH Memory Bond 标志">
</p>
<h1 align="center">DSH Memory Bond</h1>
<p align="center"><strong>让 DeepSeek Harness拥有长期记忆，更懂你，也能更高效完成工作。</strong></p>
<p align="center">
  <a href="https://www.npmjs.com/package/dsh-memory-bond"><img src="https://img.shields.io/npm/v/dsh-memory-bond.svg" alt="npm 版本"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT 许可证"></a>
  <a href="https://github.com/PersistentJZH/dsh-memory-bond/actions/workflows/test.yml"><img src="https://github.com/PersistentJZH/dsh-memory-bond/actions/workflows/test.yml/badge.svg" alt="构建与测试状态"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX%20DO-community-1c1c1e.svg" alt="LINUX DO 社区"></a>
</p>
<p align="center"><a href="./README.md">English</a> · <a href="#快速安装">安装</a> · <a href="#核心特性">核心特性</a> · <a href="#常用命令">常用命令</a> · <a href="#数据与隐私">隐私</a> · <a href="./docs/development/README.zh-CN.md">开发与发布规范</a></p>

Memory Bond 是 DeepSeek Harness 的本地优先记忆插件：记住你的长期偏好和项目约定，在新会话中自动带回，也能按需查细节。全局记忆跟随当前配置，项目记忆只在所属项目生效。记忆存在本机，可核对来源、修订和撤回；会话空闲时可整理重复约定，换电脑时用加密记忆包迁移。

[![演示封面：大肥鱼举着记忆碗问「大肥鱼，还记得吗？」](./docs/media/memory-bond-demo-poster.jpg)](https://www.bilibili.com/video/BV1vBk9zNEhe/)

[▶ 在 Bilibili 观看完整演示（4 分 41 秒，含中文解说）](https://www.bilibili.com/video/BV1vBk9zNEhe/)

<a id="安装"></a>

## 快速安装

一键安装，无需配置，开箱即用。

### 命令行安装

首次使用 DeepSeek Harness 桌面版时，先打开一次应用以创建配置。完全退出应用后，在终端运行以下命令。

```sh
dsh plugin --profile desktop add dsh-memory-bond --registry=https://registry.npmjs.org
```

安装完成后，重新打开 DeepSeek Harness 即可使用。

> 如果 macOS 终端找不到 `dsh`，在同一终端运行以下命令，再重试安装。
>
> ```sh
> export PATH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin:$PATH"
> ```

### 在桌面应用内安装

1. 在侧栏打开 **插件 → 添加插件**。
2. 选择 **npm 官方源**，在 **包名或地址** 中输入 `dsh-memory-bond`。
3. 点击 **安装**，然后点击 **立即启用**。如有提示，重启应用。

Memory Bond 适用于 DeepSeek Harness `>=0.2.2-rc.3 <0.3.0-0`。各版本的变更见[更新日志](./CHANGELOG.md)。

<a id="可选语言模型"></a>
<a id="可选的语义检索"></a>

<details>
<summary>可选的语义检索：按含义查找记忆</summary>

**主插件默认使用关键词检索，语义检索模型需单独安装。** 只装主插件就能保存记忆、自动带入适用的约定。语义检索让助手还能在本机按含义查找记忆。例如，你问「上线前要检查什么？」，也有机会找到措辞不同的「发布前的验证步骤」。

模型文件随 Memory Bond 源码提供。先克隆仓库，进入仓库根目录，用 **Node.js 22.18 或更高版本** 运行 `npm ci`。[源码仓库](https://github.com/PersistentJZH/dsh-memory-bond)

退出 DeepSeek Harness，在同一目录执行所需语言的命令。`$PWD` 是当前仓库根目录，`link:` 将其中的中文或英文模型包链接到主插件所在的 profile。下面以桌面版为例。

```sh
dsh plugin --profile desktop add --offline "link:$PWD/native/embeddings/zh"
dsh plugin --profile desktop add --offline "link:$PWD/native/embeddings/en"
```

使用期间请保留源码目录及其中的 `node_modules`。重启 DeepSeek Harness 后运行 `/project-memory status`，查看 `embeddingLanguages` 中已识别的语言。插件会在后台为已有记忆建立索引。

</details>

<a id="功能"></a>

## 核心特性

Memory Bond 用插件扩展 DeepSeek Harness 的能力，却不把逻辑藏进看不见的地方——看得见的记忆，守得住的上下文。

- **可核对、可调试。** 每条记忆都有 ID、版本和来源，能回到你的原话；每次请求收到的是线索还是正文、有没有被引用或执行，都记在「本轮记忆回执」里。
- **自动记忆与跨会话召回。** 从对话中识别长期偏好和项目约定，新会话自动带回。临时要求被记住时，在本轮回执里点「只针对这次」即可撤销。在「设置 → 记忆」里打开全局偏好或规则的菜单，选「仅用于当前项目」可缩小范围。
- **项目规则校验。** 召回前核对工作树、分支、构建目标和仓库指令；依赖已失效的版本会被标记待复核。
- **未完成任务交接。** 把进展、依据和下一步整理成交接卡，带到同项目的新会话继续，不必从头解释。
- **从回答跳回原会话。** 追问「我什么时候说过？」时，可以从回答跳回原话；记忆也能按版本修订或撤回。
- **本机存储与检索。** 记忆存在本机 SQLite，默认按关键词检索；按需安装中文或英文向量模型后，还能按含义查找。
- **备份恢复与加密迁移。** 支持手动或定期快照；也能把选中的记忆导出为密码加密的记忆包，换电脑时导入。
- **仓库知识导入与导出。** 从 `AGENTS.md`、`CLAUDE.md` 或 Claude Code 项目记忆导入约定，审核后采纳；需要共享的约定可导回工作树，走 Git 评审。

上下文有硬性预算：插件和记忆再多，也不会自动让每次请求更贵。

## 工作原理

保存发布说明的格式约定时，Memory Bond 用当前会话的模型对照你的原话复核内容，将约定、适用条件和来源按版本存入本机 SQLite。

- **L1 · 自动注入上下文。** 新会话写发布说明时，符合当前项目和工作树条件的约定可直接进入模型请求。
- **L2 · 按需检索与读取。** 需要更多格式细节时，助手可以检索并读取记忆的当前版本。
- **L3 · 来源追溯与核验。** 追问“我什么时候说过？”时，助手会查找出处。点击回答正文中带下划线的时间或对话描述，就能回到当时那条消息，看到高亮的原话。旧回答可通过下方的“回看当时的对话”打开来源。只剩摘录时，可以展开阅读。

「本轮记忆回执」显示模型实际收到的记忆版本。[详细架构与配置](./docs/architecture.zh-CN.md)

![用户原话经复核后存入本地记忆库，通过 L1 自动上下文、L2 按需读取和 L3 来源核验供后续会话使用。周期快照支持本机恢复，加密记忆包支持跨机迁移，项目交接卡延续未完成任务。](./docs/images/bond-memory-principle-zh.svg)

DeepSeek Harness 鼓励「一切皆插件」：工具、界面和后台服务都由插件注册，再按 profile 组合。插件装得多了，问题也会跟着来——每个插件都可能往请求里加内容，上下文越来越长、token 越来越多，而某段内容是谁加的、为什么加、有没有上限，往往看不出来。Memory Bond 按这个前提设计：扩展能力，但把逻辑留在看得见的地方。

- **来源可核对。** 每条记忆有稳定 ID 和版本，保存时定位到你的原话；点击回答中的日期或描述可以回到当时那条消息，旧回答也能通过「回看当时的对话」打开。
- **投递与使用可核对。** 「本轮记忆回执」按模型请求列出实际送达的版本：是线索还是正文、有没有重试、是否被引用或执行，连没有保存成功的原因也记在里面。设置页则汇总一条记忆送达到几个会话、正文被展开过几次、最近一次送达的时间。
- **过程可核对。** 检索和读取是显式工具调用，参数和结果都在会话中。审计只存 `ID@版本`、轮次和步骤这类坐标，不存提示词、原始命令和工具输出。

成本同样有边界。记忆存在本机 SQLite，只有匹配当前任务的内容才会进入请求：运行时上下文有行数和字节预算，超出预算的条目会标记「超出索引预算」；检索默认只返回最相关的少量结果；按需内容只在读取时展开；轮末补查、跨会话整理等后台任务有独立额度，可以关闭。

所以，插件装得更多、记忆存得更多，不会默认让每次请求都更贵。插件数量会增加加载和内存开销，但这笔账不该混进上下文成本：上下文只应随当次真正用得上的内容增长。

<a id="管理记忆"></a>

## 常用命令

<details>
<summary>展开完整命令参考</summary>

在可写的项目对话中输入以下命令。`<…>` 表示需要替换的参数，`[…]` 表示可选参数；记忆的 `ID@版本` 可通过 `status` 查看。

| 命令 | 用途 |
| --- | --- |
| `/project-memory help` | 查看命令语法。 |
| `/project-memory status` | 查看当前条目的 ID 和版本、待复核的条目，以及已识别的向量模型语言。 |
| `/project-memory inbox` | 查看待确认的记忆建议及审核所需参数。 |
| `/project-memory search [模式] <查询>` | 检索记忆。模式可选 `--keyword`、`--semantic` 或 `--hybrid`；语义检索需要安装对应的本地向量模型。 |
| `/project-memory read <ID@版本>` | 读取记忆正文与适用条件。 |
| `/project-memory source <ID@版本>` | 查看可核验的来源与留存引文。 |
| `/project-memory why <ID@版本>` | 查看来源依据和修订、撤回等历史记录。 |
| `/project-memory remember <内容或 JSON>` | 手动保存项目记忆；需要审核的内容进入待确认列表。 |
| `/project-memory revise <ID@版本> <新内容或 JSON>` | 提交项目内普通记忆的修订，确认后生成新版本。全局记忆可在设置中或通过对话更正。 |
| `/project-memory forget <ID@版本>` | 撤回记忆，停止后续召回。 |
| `/project-memory undo <ID@版本>` | 撤销该条记忆的自动保存：有可恢复的旧版本时恢复，否则撤回条目。 |

`read`、`source`、`why` 也可只传入 ID，查询当前版本。`remember` 和 `revise` 接受纯文本，也可用 JSON 指定 `action`（内容）、`when`（适用条件）、`paths`（项目路径）和 `exceptions`（例外）。

<details>
<summary>更多命令：审核、结构化知识、导入导出与维护</summary>

### 审核与召回设置

| 命令 | 用途 |
| --- | --- |
| `/project-memory confirm <提案ID> <卡片版本> <digest> <选择>` | 确认建议。选择可为 `all`，或 JSON 数组，如 `[{"index":0}]`；索引从 0 开始。 |
| `/project-memory reject <提案ID> <卡片版本> <digest>` | 拒绝整张建议卡。 |
| `/project-memory usage <ID@版本> <方式>` | 将普通记忆设为 `proactive`（主动召回）或 `on_demand`（按需查阅）。 |
| `/project-memory pin <ID@版本>` | 置顶已设为 `proactive` 的条目，提高召回优先级。 |
| `/project-memory unpin <ID@版本>` | 取消置顶。 |

审核命令中的提案 ID、卡片版本和 `digest` 使用 `inbox` 返回的 `id`、`revision`、`digest`。

### 结构化知识

| 命令 | 用途 |
| --- | --- |
| `/project-memory fact <JSON>` | 保存项目事实，需提供 `action` 和非空的文件依据 `anchors`。 |
| `/project-memory episode <JSON>` | 保存问题经历或解决经验，需提供 `action`，可通过 `failure` 关联失败命令。 |
| `/project-memory reference <JSON>` | 保存资料索引，需提供 `action` 和 `source`（项目文件路径或 HTTPS 链接）。 |
| `/project-memory runbook <JSON>` | 保存操作手册，需提供 `action`、非空的 `anchors` 及步骤 `steps`。 |
| `/project-memory guard <JSON>` | 设置匹配 Bash 命令的执行拦截，需提供 `action`、匹配条件 `match` 和 `"confirm":true`。 |
| `/project-memory episode-stats <经历ID>` | 查看问题经历的失败复现统计；此处使用 ID，不附带版本。 |

- `anchors` 指向项目内文件，例如 `[{"path":"package.json"}]`，也可用 `symbol` 指定文件中的标识符。
- `failure` 和 `match` 使用命令匹配对象，例如 `{"command":"make check","workdir":"."}`。
- `steps` 包含 `diagnose`、`repair`、`verify`、`basis`，分别说明诊断、修复、验证和依据；可选 `locate` 与 `workdir`。
- 修订时使用原类型的命令，在 JSON 中加入 `"replace":"<ID@版本>"`。除 `guard` 外，可用 `when` 限定适用条件。操作手册在同一会话完成验证后，可在 30 分钟内用对应的 `verificationCallId` 和 `replace` 登记验证结果；内容与文件依据须保持一致。

### 导入与导出

| 命令 | 用途 |
| --- | --- |
| `/project-memory import [来源]` | 扫描仓库文件并生成待审核建议。来源可选 `all`（默认）、`agents`、`claude` 或 `claude-memory`，分别对应全部来源、`AGENTS.md`、`CLAUDE.md` 或 Claude Code 项目记忆。 |
| `/project-memory import list` | 查看文件导入批次。 |
| `/project-memory import undo <批次ID>` | 取消该批次的待确认建议，撤回已导入且未修订、未置顶的条目。 |
| `/project-memory export agents <ID@版本>` | 预览将项目约定写入 `AGENTS.md` 的改动。 |
| `/project-memory export skill <ID@版本> <名称>` | 预览将已通过执行验证的操作手册导出到 `.dsh/skills/<名称>/SKILL.md`。 |
| `/project-memory export apply <预览凭据>` | 应用导出预览。核对差异后，30 分钟内在同一对话运行返回的命令。 |

文件导入后，在设置中逐条选择「记住」或「忽略」；如返回下一页命令，继续执行即可扫描剩余内容。技能名称以小写字母开头，可含小写字母、数字和连字符，最多 63 个字符。

### 历史整理、备份与清理

| 命令 | 用途 |
| --- | --- |
| `/project-memory history [会话ID]` | 整理当前或指定同项目会话中符合条件的历史消息，生成待审核建议。 |
| `/project-memory history import <旧会话ID>` | 显式整理同项目旧会话中可核验归属的历史消息，生成待审核建议。 |
| `/project-memory backup [personal]` | 创建当前项目的本机快照并返回备份 ID；加 `personal` 则备份全局记忆。 |
| `/project-memory restore [personal] <备份ID>` | 从对应作用域的本机快照恢复符合条件的记忆，并报告恢复与跳过数量。 |
| `/project-memory clear-quote <ID@版本>` | 清除该记忆各版本的留存引文及受管备份中的对应引文，保留记忆正文。 |
| `/project-memory clear <ID@版本>` | 清除该记忆各版本的正文与留存来源，并清理受管备份中的对应内容。 |

</details>

</details>

## 评测

### 1. PrefEval 跨会话偏好评测

题目取自 [PrefEval](https://prefeval.github.io/)（Zhao 等，ICLR 2025）的英文显式偏好选择题。500 道题中，DeepSeek Flash 开启 Memory Bond 后答对 **473/500（94.6%）**，关闭时答对 **274/500（54.8%）**，提高了 **39.8 个百分点**。用户在一个会话中表达偏好，模型在新会话中作答，中间没有填充对话。两组看到的题目和选项顺序相同。

![同一批 500 道 PrefEval 选择题，开启组正确率 94.6%，关闭组 54.8%](./docs/benchmarks/prefeval-explicit/results-500.png)

[评测方法、配对结果与分主题成绩](docs/benchmarks/prefeval-explicit/report-500.zh-CN.md) · [逐题结果](docs/benchmarks/prefeval-explicit/results-500.json)

<a id="实测结果"></a>

### 2. 仓库任务基准

脚本在 DeepSeek Harness `0.2.2-rc.5` 上驱动助手完成 34 个仓库任务，每个任务换 5 种问法，每次都新开对话。基准按实际运行的 Make 目标判分，每组有 15 题应该跳过执行。

| 检索方式 | 正确完成（含正确跳过） | 执行了错误命令 | 漏执行 |
| --- | ---: | ---: | ---: |
| 关键词 | 120/170（70.6%） | 28 | 22 |
| 关键词 + 中英文向量 | 137/170（80.6%） | 32 | 1 |

脚本在需要检索时固定选取首条结果。在这个条件下，加入向量后多做对了 17 题，也多执行了 4 次错误命令。[逐题结果](./docs/benchmarks/repository-tasks.json) · [评测方法与复现](./docs/benchmark.zh-CN.md)

<a id="常见问题"></a>
<a id="数据与隐私"></a>

## 常见问题与隐私

**需要额外配置模型或向量服务吗？** 保存与复核使用 Harness 已配置的模型。启用插件即可使用关键词检索，按含义查找时再选装本地中文或英文向量模型。[语义检索安装说明](#可选的语义检索)

**哪些数据保存在本机？** 记忆、留存引文和修订历史保存在 Harness 配置目录中。SQLite 数据库（`memory-bond/memory.sqlite`）及其受管备份均未加密。检索在本机执行，进入模型请求的记忆和引文会发给你配置的模型提供方。[存储与数据流](./SECURITY.md)

**会增加模型调用吗？** 会。复核保存建议时，模型提供方可能收到你的消息、拟保存内容、相关条目和适用的仓库指令。即使你没说「记住」，默认开启的轮末复核也可能发送符合条件的消息片段及相关非敏感记忆。为理解简短答复，这两种复核都可能把同一会话中紧邻的上一条助手消息一并发给当前模型，保存的用户引文仍取自你的答复。将 `turnReviewBudget` 设为 `0` 可关闭轮末复核。跨会话重复审查有独立开关，默认关闭。[后台任务与预算](./docs/architecture.zh-CN.md#后台任务与配置)

**记错了怎么办？** 在 **设置 → 记忆** 查看来源，再修订或撤回。修订生成新版本，撤回后停止后续召回。也可以在设置中暂停保存与召回。

**换电脑后可以继续用吗？** 在 **设置 → 记忆 → 快照与传输** 导出密码加密的 `.bondbackup` 文件。在新电脑上为各项目选择对应目录，核对预览后再导入。新导出的记忆包省略留存的来源引文。[快照与迁移](./SECURITY.md#memory-packages)

**已经有 `AGENTS.md` 怎么配合使用？** 用 `/project-memory import agents` 扫描文件并审核建议。要与团队共享一条已保存的项目约定，可以先预览导出到 `AGENTS.md` 的改动，再通过 Git 评审。[导入与导出命令](#导入与导出)

<a id="高级安装与开发"></a>
<a id="本地开发"></a>
<a id="从源码安装"></a>
<a id="发布主插件"></a>

## 参与贡献

欢迎通过 Pull Request 改进代码、测试或文档。源码安装、测试命令和 PR 标题约定见[开发与发布规范](./docs/development/README.zh-CN.md)。

## 许可证

Memory Bond 主插件采用 [MIT 许可证](./LICENSE)。可选向量模型及其推理运行时的来源和许可见[第三方许可说明](./native/embeddings/NOTICE.md)。

## 社区

本项目在 [LINUX DO](https://linux.do/) 社区分享。
