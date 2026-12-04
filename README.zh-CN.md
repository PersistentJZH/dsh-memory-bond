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
<p align="center"><a href="./README.md">English</a> · <a href="#快速安装">安装</a> · <a href="#功能">功能</a> · <a href="#数据与隐私">隐私</a> · <a href="#本地开发">开发</a></p>

Memory Bond 让你的 DeepSeek Harness 更聪明，也更懂你的工作习惯。换个项目，助手依然可以记得你喜欢怎样的回答。回到同一个仓库，它也能沿用之前的约定，省去反复交代的工夫。

你可以查看每条记忆的来源和修订记录，核对当时的原话。偏好变了，可以直接更正。过时的约定也可以撤回。

开启「跨会话整理」后，助手会在会话空闲时检查同一项目里来自不同对话的相似记忆。每个项目每小时最多让模型比较一对摘要。你可以保留两条，也可以撤回其中一条。

[![演示：在一个项目中保存偏好，在另一个项目中回忆该偏好](./docs/media/memory-bond-name-zh.gif)](./docs/media/memory-bond-name-zh.mp4)

<a id="安装"></a>

## 快速安装

**在 DeepSeek Harness 桌面版一键安装，启用后无需额外配置即可使用。** 插件沿用你当前配置的模型，自带本地存储和关键词检索。

1. 在侧栏打开 **插件 → 添加插件**。
2. 选择 **npm 官方源**，在 **包名或地址** 中输入 `dsh-memory-bond`。
3. 点击 **安装**，完成后点击 **立即启用**。如有提示，重启 DeepSeek Harness。

Memory Bond 1.0.0 支持 DeepSeek Harness `>=0.2.2-rc.3 <0.3.0-0`。

<details>
<summary>使用命令行安装（桌面版或 Web 版）</summary>

**DeepSeek Harness 桌面版**

先启动一次应用以初始化配置，再完全退出。使用桌面版自带的 CLI 执行安装命令，然后重新打开应用。

```sh
dsh plugin --profile desktop add dsh-memory-bond --registry=https://registry.npmjs.org
```

如果 macOS 终端找不到桌面版的 `dsh`，可先将默认安装路径加入当前终端的 `PATH`。

```sh
export PATH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin:$PATH"
```

**DeepSeek Harness Web 版**

将插件安装到 Web 配置中，然后重启 Web 服务。

```sh
dsh plugin --profile web add dsh-memory-bond --registry=https://registry.npmjs.org
```

</details>

## 功能

- **本地优先，隐私可控。** 记忆保存在本机 SQLite 数据库中，检索也在本机完成。你可以随时暂停保存和召回，也可以清除插件及其备份中留存的原话。[数据与隐私](#数据与隐私)
- **轻量安装，一键启用。** npm 上发布的 1.0.0 主包下载约 2.3 MB。点击「立即启用」即可使用已有模型保存和查找记忆，无需另配数据库或 API 密钥。
- **换个会话，继续沿用。** 全局偏好可以保存你的惯用称呼，同一份 DeepSeek Harness 配置下的各项目都能使用。更新说明格式这样的项目约定，只在对应项目生效。
- **自动召回，按需查找。** 新对话可以自动带入当前适用的长期约定，历史细节在需要时再查。默认按关键词检索，加装中文或英文模型后，换一种问法也能按含义查找。
- **约定变了，随时更正。** 在对话或设置里修改条目，修订沿用原 ID 并生成新版本。如果刚保存的全局约定只该在本项目使用，可以在原会话的下一轮澄清范围。过时的约定可以撤回。
- **查清一条记忆的来历。** 可以核对留存的原话，原会话可访问时还能跳回去。展开回答的回执，可查看哪次模型请求收到了哪个版本，并区分短线索、正文送达、显式引用和匹配的 Bash 执行。
- **检查重复记忆。** 在「设置 → 记忆」开启「跨会话整理」，让助手比较同一项目不同会话中的相似条目。你可以保留两条，也可以撤回其中一条。
- **在当前工作树核验项目规则。** Bond 会核对路径、分支、Make 或 Just 目标以及仓库指令。例如，某个分支删掉构建目标后，依赖该目标的约定会在这个工作树中标为待复核。
- **在项目记忆和仓库文件之间导入、导出。** 在可写的项目会话输入 `/project-memory import all`，扫描 `AGENTS.md`、`CLAUDE.md` 和 Claude Code 项目记忆。在「设置 → 记忆」的「待确认」中查看导入建议，选择「记住」或「忽略」。已有项目约定也可以通过会话命令导出到工作树，随项目改动一起提 PR。

## 工作原理

假设你告诉助手「这个项目写发布说明时，先写用户能看到的变化」。保存时，Memory Bond 会把这条约定、适用范围和来源一起记在本机。下次新开对话，助手可以分三层使用记忆。

- **L1 · 自动带入约定。** 当你说「帮我写这次的发布说明」，适用的约定可以直接进入模型请求，你不用再交代一遍。其他相关记忆也可以先以简短的查阅线索出现。
- **L2 · 按需查找细节。** 如果你接着问「依赖更新放在哪一段？」，助手可以检索项目里保存的格式细节，读取当前版本的正文。
- **L3 · 核对记忆来源。** 当你问「我当时是怎么说的？」，助手可以调出这条记忆留存的原话。你也可以在「设置 → 记忆」里查看来源，原对话仍可访问时，还能打开它核对上下文。

**约定随时可以更正。** 在对话中告诉助手「以后先写不兼容的变更」，或直接在设置里编辑。更正后的记忆沿用原 ID，后续召回使用新版本。想知道模型回答时收到了哪一版，可以展开回答下方的「本轮记忆回执」。

![发布说明约定连同版本和来源一起存入 SQLite。后续对话可以直接收到约定、按需查找细节或核对原话。](./docs/images/bond-memory-principle-zh.svg)

## 管理记忆

在 **「设置 → 记忆」** 可以编辑、撤回条目，或处理待确认的建议。关闭 **「启用记忆」** 会暂停助手的保存和查阅，已有记录仍可管理。开启 **「跨会话整理」** 后，插件会在项目对话空闲时检查疑似重复的条目，每个项目每小时最多提交一对摘要供模型比较。保留哪条由你决定。

| 在可写的项目对话中输入 | 用途 |
| --- | --- |
| `/project-memory status` | 查看当前条目的 ID 和版本、待复核的条目，以及已识别的向量模型语言。 |
| `/project-memory import all` | 扫描 `AGENTS.md`、`CLAUDE.md` 和 Claude Code 项目记忆。在设置里逐条选择「记住」或「忽略」。 |
| `/project-memory export agents <ID@版本>` | 预览将项目约定写入 `AGENTS.md` 的改动。核对差异后，30 分钟内在同一对话运行返回的 `apply` 命令即可写入。 |
| `/project-memory help` | 查看完整命令，包括检索、查看来源，以及把已验证的操作手册导出为技能文件。 |

<a id="常见问题"></a>

## 数据与隐私

- **本机存储与检索。** 记忆、留存的引文和修订历史保存在当前 DeepSeek Harness 配置中。SQLite 数据库 `memory-bond/memory.sqlite` 及其受管备份均未加密。关键词检索和可选的向量计算在本机运行。
- **发送给模型的内容。** DeepSeek Harness 配置的模型提供方会收到本次请求中包含的记忆。复核一条保存建议时，还可能收到你的消息、拟保存的内容、相关记忆和适用的仓库指令。
- **每轮回答后的复核。** 默认情况下，即使你没有明确要求记住，插件也可能将符合条件的用户消息片段和相关的非敏感记忆发给模型提供方复核。将 `turnReviewBudget` 设为 `0` 可关闭轮末复核。用于检查重复条目的「跨会话整理」有独立开关，默认关闭。[数据流与隐私说明](./SECURITY.md)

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

<a id="实测结果"></a>

## 仓库任务基准

脚本在 DeepSeek Harness `0.2.2-rc.5` 上驱动助手完成 34 个仓库任务，每个任务换 5 种问法，每次都新开对话。基准按实际运行的 Make 目标判分，每组有 15 题应该跳过执行。

| 检索方式 | 正确完成（含正确跳过） | 执行了错误命令 | 漏执行 |
| --- | ---: | ---: | ---: |
| 关键词 | 120/170（70.6%） | 28 | 22 |
| 关键词 + 中英文向量 | 137/170（80.6%） | 32 | 1 |

脚本在需要检索时固定选取首条结果。在这个条件下，加入向量后多做对了 17 题，也多执行了 4 次错误命令。[逐题结果](./docs/benchmarks/repository-tasks.json) · [评测方法与复现](./docs/benchmark.zh-CN.md)

<a id="高级安装与开发"></a>

## 本地开发

在仓库根目录使用 **Node.js 22.18 或更高版本** 运行以下命令。文中的终端命令适用于 Bash 和 Zsh。

```sh
npm ci
npm test
```

`npm test` 会构建插件并运行测试。`npm run verify:models` 可验证仅关键词、单模型和双模型安装。装有 DeepSeek Harness、Git 和 Make 时，可运行 `npm run verify:dsh -- --worktrees`，在临时配置中验证工作树检查。缺少 `make integration` 目标的工作树会将这条约定列为待复核。脚本默认使用 macOS 桌面应用。如果使用独立安装的 DeepSeek Harness，将 `DSH_CLI` 设为可执行文件路径，`DSH_INSTALL_DIR` 设为 DeepSeek Harness 包的根目录。

### 从源码安装

运行 `npm ci` 后，退出 DeepSeek Harness，打包本地源码并安装到相应配置，完成后重新打开应用。

```sh
npm pack
dsh plugin --profile desktop add --offline "$PWD/dsh-memory-bond-1.0.0.tgz"
```

[版本记录](./CHANGELOG.md) · [MIT 许可证](./LICENSE) · [模型与运行时许可](./native/embeddings/NOTICE.md)
