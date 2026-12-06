<p align="center">
  <img src="./client/memory-icon.svg" width="88" height="88" alt="DSH Memory Bond 标志">
</p>
<h1 align="center">DSH Memory Bond</h1>
<p align="center">DeepSeek Harness 的本地优先记忆插件，让助手在新对话中自动召回相关约定，按需查找历史细节。</p>
<p align="center">
  <a href="https://www.npmjs.com/package/dsh-memory-bond"><img src="https://img.shields.io/npm/v/dsh-memory-bond.svg" alt="npm 版本"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT 许可证"></a>
  <a href="https://github.com/PersistentJZH/dsh-memory-bond/actions/workflows/test.yml"><img src="https://github.com/PersistentJZH/dsh-memory-bond/actions/workflows/test.yml/badge.svg" alt="构建与测试状态"></a>
</p>
<p align="center"><a href="./README.md">English</a> · <a href="#快速安装">安装</a> · <a href="#核心特性">核心特性</a> · <a href="#常用命令">常用命令</a> · <a href="#数据与隐私">隐私</a> · <a href="./docs/development/README.zh-CN.md">开发与发布规范</a></p>

Memory Bond 让你的 DeepSeek Harness 更聪明，也更懂你。它将个人偏好与项目约定保存在本机，在新会话中自动召回适用约定、按需检索细节，减少重复说明。

记忆可追溯、可修订，支持周期备份与加密跨设备迁移。交接卡记录未完成任务的进展、依据和下一步，便于在同一项目的新会话中继续工作。

[![演示：在一个项目中保存偏好，在另一个项目中回忆该偏好](./docs/media/memory-bond-name-zh.gif)](./docs/media/memory-bond-name-zh.mp4)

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

<a id="功能"></a>

## 核心特性

- **本地优先与隐私控制。** 基于 SQLite 存储记忆、来源与修订历史，关键词检索及可选的向量计算均在本机完成。支持暂停保存与召回，以及清除来源引文和受管备份中的对应副本。[数据与隐私](#数据与隐私)
- **一键安装，即刻启用。** 安装后点击「立即启用」，即可复用 DeepSeek Harness 当前配置的模型，使用记忆保存、自动召回与关键词检索，无需额外配置模型或外部服务。
- **自动记忆提取与作用域管理。** 使用当前会话模型识别对话中的长期偏好、事实与项目约定，保留适用条件和例外。支持全局与项目两级作用域，实现跨项目偏好复用与项目约定独立管理。
- **分层召回与混合检索。** 自动注入适用的长期约定，按需检索历史细节并追溯原始依据。默认提供关键词检索，可通过独立安装的中文、英文向量模型启用本地混合检索。
- **项目规则适用性校验。** 根据当前工作树的路径、分支、Make 或 Just 目标及仓库指令校验规则，将失效条目标记为待复核。检索到适用条件不同的候选操作时，先核对条件，再读取对应版本。
- **跨会话任务交接。** 为未完成任务生成包含目标、进展、阻塞、下一步及代码位置的交接卡，可关联命令执行依据和项目约定。支持内容编辑、Markdown 复制、本地保存及载入新会话，并提示分支或提交变化。
- **记忆版本管理与重复审查。** 支持在对话或设置中修订、撤回记忆，修订沿用稳定 ID 并生成新版本。可选的跨会话审查识别同一项目中的疑似重复条目，由用户决定保留或撤回。
- **来源追溯与请求审计。** 保留可核验的来源引文，并在原会话可访问时提供跳转。「本轮记忆回执」记录保存结果及送达模型的记忆版本，区分检索线索、正文送达、显式引用与命令匹配。
- **快照备份与加密迁移。** 支持全局和项目记忆的手动快照、定期快照及恢复，调度支持按小时、天、周或自定义 cron。跨设备迁移使用密码加密的 `.bondbackup` 文件，支持多项目映射、导入预览、冲突处理和重复版本跳过。
- **仓库知识导入与导出。** 支持扫描 `AGENTS.md`、`CLAUDE.md` 及 Claude Code 项目记忆，经用户审核后导入。已有项目约定可导出到工作树，纳入 Git 版本管理与 PR 审查流程。

## 工作原理

Memory Bond 使用当前会话模型，结合用户原话与已有记忆提取、复核长期偏好、事实和项目约定。插件校验来源与写入结果，将结论、适用条件、来源和修订版本保存到本机 SQLite，并区分全局与项目作用域。

例如，保存「发布说明先写用户能看到的变化」后，后续会话可以通过三层机制使用这条约定：

- **L1 · 自动注入上下文。** 请求「帮我写这次的发布说明」时，适用约定可直接进入模型上下文；其他相关条目也可以先提供简短的查阅线索。
- **L2 · 按需检索与读取。** 需要进一步查询格式细节时，助手通过关键词或可选的本地向量检索，按需读取当前版本的完整内容。
- **L3 · 来源追溯与核验。** 需要核对依据时，可查阅留存原话及其核验状态；原会话可访问时，还可跳转查看完整上下文。

**召回前校验适用性。** 插件核对作用域和当前工作树的路径、分支、命令目标与仓库指令。候选操作的适用条件不同时，助手先核对当前请求与环境，再读取对应版本；条件仍不明确时暂缓采用。

![用户原话经复核后存入本地记忆库，通过 L1 自动上下文、L2 按需读取和 L3 来源核验供后续会话使用。周期快照支持本机恢复，加密记忆包支持跨机迁移，项目交接卡延续未完成任务。](./docs/images/bond-memory-principle-zh.svg)

**修订与审计贯穿记忆生命周期。** 用户可以更正、撤回条目，或开启「跨会话整理」审查疑似重复记忆。修订沿用稳定 ID 并生成新版本，撤回后停止后续召回。「本轮记忆回执」记录保存结果和实际送达模型的记忆版本，并区分查阅线索、正文送达、显式引用及命令匹配。

- **任务上下文延续。** 在项目会话中选择「交接当前任务」，模型会根据用户请求、后续回复与命令结果，为未完成工作生成可编辑的交接卡。卡片独立保存任务目标、进展、阻塞、下一步及所选项目约定，可复制分享或载入同项目的新会话；分支或提交变化时提示重新核验。
- **记忆备份与迁移。** 在「设置 → 记忆 → 快照与传输」创建手动或定期本机快照，或手动导出、导入密码加密的 `.bondbackup` 记忆包。跨设备导入支持项目目录映射、变更预览与冲突处理。新导出的记忆包携带记忆结论和适用条件，留存引文保留在来源设备。

<a id="管理记忆"></a>

## 常用命令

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

<a id="可选语言模型"></a>

## 可选的语义检索

**主插件默认使用关键词检索，语义检索模型需单独安装。** 只装主插件就能保存记忆、自动带入适用的约定。语义检索让助手还能在本机按含义查找记忆。例如，你问「上线前要检查什么？」，也有机会找到措辞不同的「发布前的验证步骤」。

模型文件随 Memory Bond 源码提供。先克隆仓库，进入仓库根目录，用 **Node.js 22.18 或更高版本** 运行 `npm ci`。[源码仓库](https://github.com/PersistentJZH/dsh-memory-bond)

退出 DeepSeek Harness，在同一目录执行所需语言的命令。`$PWD` 是当前仓库根目录，`link:` 将其中的中文或英文模型包链接到主插件所在的 profile。下面以桌面版为例。

```sh
dsh plugin --profile desktop add --offline "link:$PWD/native/embeddings/zh"
dsh plugin --profile desktop add --offline "link:$PWD/native/embeddings/en"
```

使用期间请保留源码目录及其中的 `node_modules`。重启 DeepSeek Harness 后运行 `/project-memory status`，查看 `embeddingLanguages` 中已识别的语言。插件会在后台为已有记忆建立索引。

## PrefEval 跨会话偏好评测

500 道英文选择题中，DeepSeek Flash 开启 Memory Bond 后答对 **473/500（94.6%）**，关闭时答对 **274/500（54.8%）**，提高了 **39.8 个百分点**。用户在一个会话中表达偏好，模型在新会话中作答，中间没有填充对话。两组看到的题目和选项顺序相同。

![同一批 500 道 PrefEval 选择题，开启组正确率 94.6%，关闭组 54.8%](./docs/benchmarks/prefeval-explicit/results-500.png)

[评测方法、配对结果与分主题成绩](docs/benchmarks/prefeval-explicit/report-500.zh-CN.md) · [逐题结果](docs/benchmarks/prefeval-explicit/results-500.json)

<a id="实测结果"></a>

## 仓库任务基准

脚本在 DeepSeek Harness `0.2.2-rc.5` 上驱动助手完成 34 个仓库任务，每个任务换 5 种问法，每次都新开对话。基准按实际运行的 Make 目标判分，每组有 15 题应该跳过执行。

| 检索方式 | 正确完成（含正确跳过） | 执行了错误命令 | 漏执行 |
| --- | ---: | ---: | ---: |
| 关键词 | 120/170（70.6%） | 28 | 22 |
| 关键词 + 中英文向量 | 137/170（80.6%） | 32 | 1 |

脚本在需要检索时固定选取首条结果。在这个条件下，加入向量后多做对了 17 题，也多执行了 4 次错误命令。[逐题结果](./docs/benchmarks/repository-tasks.json) · [评测方法与复现](./docs/benchmark.zh-CN.md)

<a id="常见问题"></a>

## 数据与隐私

- **本机存储与检索。** 记忆、留存的引文和修订历史保存在当前 DeepSeek Harness 配置中。SQLite 数据库 `memory-bond/memory.sqlite` 及其受管备份均未加密。关键词检索和可选的向量计算在本机运行。
- **发送给模型的内容。** DeepSeek Harness 配置的模型提供方会收到本次请求中包含的记忆。复核一条保存建议时，还可能收到你的消息、拟保存的内容、相关记忆和适用的仓库指令。
- **每轮回答后的复核。** 默认情况下，即使你没有明确要求记住，插件也可能将符合条件的用户消息片段和相关的非敏感记忆发给模型提供方复核。将 `turnReviewBudget` 设为 `0` 可关闭轮末复核。用于检查重复条目的「跨会话整理」有独立开关，默认关闭。[数据流与隐私说明](./SECURITY.md)

<a id="高级安装与开发"></a>
<a id="本地开发"></a>
<a id="从源码安装"></a>
<a id="发布主插件"></a>

## 参与贡献

欢迎通过 Pull Request 改进代码、测试或文档。源码安装、测试命令和 PR 标题约定见[开发与发布规范](./docs/development/README.zh-CN.md)。

## 许可证

Memory Bond 主插件采用 [MIT 许可证](./LICENSE)。可选向量模型及其推理运行时的来源和许可见[第三方许可说明](./native/embeddings/NOTICE.md)。
