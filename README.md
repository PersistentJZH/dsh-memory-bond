<p align="center">
  <img src="./client/memory-icon.svg" width="88" height="88" alt="DSH Memory Bond logo">
</p>
<h1 align="center">DSH Memory Bond</h1>
<p align="center"><strong>Give DeepSeek Harness long-term memory so it understands you better and helps you work more efficiently.</strong></p>
<p align="center">
  <a href="https://www.npmjs.com/package/dsh-memory-bond"><img src="https://img.shields.io/npm/v/dsh-memory-bond.svg" alt="npm version"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <a href="https://github.com/PersistentJZH/dsh-memory-bond/actions/workflows/test.yml"><img src="https://github.com/PersistentJZH/dsh-memory-bond/actions/workflows/test.yml/badge.svg" alt="Build and test status"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX%20DO-community-1c1c1e.svg" alt="LINUX DO community"></a>
</p>
<p align="center"><a href="./README.zh-CN.md">简体中文</a> · <a href="#quick-install">Install</a> · <a href="#features">Features</a> · <a href="#common-commands">Common commands</a> · <a href="#privacy">Privacy</a> · <a href="./docs/development/README.md">Development and release guide</a></p>

Memory Bond is a local-first memory plugin for DeepSeek Harness: it remembers your lasting preferences and project agreements, brings them into new chats, and looks up details on demand. Global memories follow your current profile, while project memories apply only where they were saved. Memories stay on your machine, where you can check each entry’s source, revise it or withdraw it; when chats are idle, Bond can review duplicate agreements, and an encrypted memory package moves memories to a new computer.

[![Memory Bond demo cover: the 大肥鱼 mascot asking “大肥鱼，还记得吗？”](./docs/media/memory-bond-demo-poster.jpg)](https://www.bilibili.com/video/BV1vBk9zNEhe/)

[▶ Watch the full walkthrough on Bilibili (4 min 41 s, Chinese narration)](https://www.bilibili.com/video/BV1vBk9zNEhe/)

<a id="install"></a>

## Quick install

Install in one click and get started right away, with no extra setup.

### Install from the command line

If you’re new to DeepSeek Harness Desktop, open it once to create your profile. Quit the app completely, then run this command in your terminal.

```sh
dsh plugin --profile desktop add dsh-memory-bond --registry=https://registry.npmjs.org
```

Reopen DeepSeek Harness to start using Memory Bond.

> If your macOS terminal can’t find `dsh`, run this command in the same terminal, then retry the installation.
>
> ```sh
> export PATH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin:$PATH"
> ```

### Install in the desktop app

1. Open **Plugins → Add plugin** from the sidebar.
2. Select **Official npm registry** and enter `dsh-memory-bond` in **Package name or address**.
3. Click **Install**, then **Enable now**. Restart DeepSeek Harness if prompted.

Memory Bond supports DeepSeek Harness `>=0.2.2-rc.3 <0.3.0-0`. For changes in each release, see the [changelog](./CHANGELOG.md).

<a id="optional-language-models"></a>
<a id="optional-semantic-search"></a>

<details>
<summary>Optional semantic search: search by meaning</summary>

**The core plugin uses keyword search by default. Semantic search models are a separate install.** The core plugin can already save memories and bring applicable agreements into new chats. Semantic search adds local matching by meaning. For example, asking “What should I check before shipping?” can surface a memory titled “Release verification steps.”

The model files ship with the Memory Bond source. Clone the repository, change into its root directory and run `npm ci` with Node.js **22.18 or later**. [Source repository](https://github.com/PersistentJZH/dsh-memory-bond)

Quit DeepSeek Harness and run the command for each language you want from that same directory. Here, `$PWD` is the repository root and `link:` links the local language pack into the profile that holds the core plugin. These commands use the Desktop profile.

```sh
dsh plugin --profile desktop add --offline "link:$PWD/native/embeddings/en"
dsh plugin --profile desktop add --offline "link:$PWD/native/embeddings/zh"
```

Keep the checkout and its `node_modules` directory in place. Restart DeepSeek Harness and run `/project-memory status`. `embeddingLanguages` lists the detected languages. Bond indexes existing entries in the background.

</details>

## Features

Memory Bond extends what DeepSeek Harness can do through a plugin without hiding the logic where you cannot see it — visible memory, bounded context.

- **Auditable and debuggable.** Every memory has an ID, a revision and a source you can trace back to your original words; what each request received, a hint or the full text, whether it was cited or executed, is recorded in **Memory receipts for this turn**.
- **Automatic capture and recall.** Bond picks up lasting preferences and project agreements from conversation and brings them into new chats. Select **Only this time** in the turn receipt to undo a one-off save. In **Settings → Memory**, open a global preference or rule’s menu and select **Use only in this project** to narrow its scope.
- **Rules that fit the checkout.** Bond checks the worktree, branch, Make or Just targets and repository instructions before recall; revisions whose evidence no longer holds are flagged for review.
- **Handoffs for unfinished tasks.** Capture progress, evidence and next steps in an editable card and continue in a new chat in the same project without re-explaining.
- **Jump from an answer to the original chat.** Ask “When did I say that?” and follow the link to your original words; revise or withdraw a memory by revision.
- **Local storage and search.** Memories live in local SQLite and search by keyword; install the English or Chinese embedding model to also find related wording by meaning.
- **Backups and transfers.** Restore a manual or scheduled snapshot, or move selected memories to another computer in a passphrase-encrypted package.
- **Repository knowledge.** Import conventions from `AGENTS.md`, `CLAUDE.md` or Claude Code project memory after review; export shared agreements to the worktree for Git review.

Context has hard budgets, so more plugins and memories do not automatically make every request more expensive.

## How it works

When you save a release note format, Memory Bond uses the current chat’s model to check the convention against your original wording. It stores each revision in a local SQLite database along with its source and the conditions under which it applies.

- **L1 · Automatic context.** When you ask for release notes in a new chat, Memory Bond can include the convention directly in the model request if it applies to the current project and worktree.
- **L2 · On-demand search and retrieval.** If the assistant needs more detail about the format, it can search for the entry and read its current revision.
- **L3 · Source tracing and verification.** When you ask where a memory came from, follow the linked date or phrase in the reply to see the original words highlighted in their conversation. Older replies can show **Revisit that conversation** beneath the answer. If only a saved excerpt is available, you can expand it to read it.

Open **Memory receipts for this turn** to see which revisions the model received. [Architecture and configuration (Chinese)](./docs/architecture.zh-CN.md)

![Reviewed user statements enter local memory and reach later conversations through L1 automatic context, L2 on-demand retrieval and L3 source verification. Scheduled snapshots support local restoration, encrypted packages support cross-device transfer, and project handoff cards carry unfinished work forward.](./docs/images/bond-memory-principle-en.svg)

DeepSeek Harness encourages “everything is a plugin”: tools, UI and background services are registered by plugins and composed into a profile. Install enough of them and the problems arrive with the features — every plugin can add something to a request, prompts grow longer, token use rises, and it is often unclear who added a passage, why, or whether it has a bound. Memory Bond is designed on that premise: extend capability, but keep the logic where you can see it.

- **Sources you can check.** Every memory has a stable ID and revision, anchored to your original words. Follow the date or phrase in an answer back to that message, or open older replies through **Revisit that conversation**.
- **Delivery and usage you can check.** Memory receipts for this turn list, per model request, which revisions arrived: hint or full text, whether it was retried, cited or executed — including why a save did not happen. Settings summarizes how many sessions a memory reached, how often its body was opened and when it was last delivered.
- **Process you can check.** Search and read are explicit tool calls, with their arguments and results in the conversation. The audit keeps coordinates such as `ID@rev`, turn and step, not prompts, raw commands or tool output.

Cost has bounds too. Memories live in local SQLite and only what matches the current task enters a request: runtime context has a row and byte budget, and entries over budget are marked **Outside the index budget**; search returns only a small set of the most relevant results; on-demand text is expanded only when read; background work such as end-of-turn review and cross-session review has its own quotas and can be turned off.

More plugins and more memories therefore do not make every request more expensive by default. Plugin count adds load time and memory, but that account should not be mixed into prompt cost: context should grow only with what a turn actually uses.

<a id="manage-memories"></a>

## Common commands

<details>
<summary>Show the full command reference</summary>

Enter these commands in a writable project chat. `<…>` marks a value to supply, and `[…]` marks an optional argument. Use `status` to find memory IDs and revisions (`ID@rev`).

| Command | What it does |
| --- | --- |
| `/project-memory help` | Lists command syntax. |
| `/project-memory status` | Shows current entries, their IDs and revisions, entries needing review and installed embedding languages. |
| `/project-memory inbox` | Lists pending suggestions and the parameters needed to review them. |
| `/project-memory search [mode] <query>` | Searches memories. Choose `--keyword`, `--semantic` or `--hybrid`; semantic search requires a local embedding model for the relevant language. |
| `/project-memory read <ID@rev>` | Reads an entry and its applicability conditions. |
| `/project-memory source <ID@rev>` | Shows verifiable sources and retained quotes. |
| `/project-memory why <ID@rev>` | Shows source evidence and the history of revisions, withdrawals and other changes. |
| `/project-memory remember <text or JSON>` | Saves a project memory manually. Entries requiring review become pending suggestions. |
| `/project-memory revise <ID@rev> <new text or JSON>` | Proposes a revision to an ordinary project memory; confirmation creates a new revision. Edit global memories in Settings or through conversation. |
| `/project-memory forget <ID@rev>` | Withdraws an entry from future recall. |
| `/project-memory undo <ID@rev>` | Undoes an automatic save of this entry, restoring an eligible earlier revision when available or withdrawing the entry otherwise. |

`read`, `source` and `why` also accept an ID without a revision to query the current version. `remember` and `revise` accept plain text or JSON with `action` (content), `when` (applicability), `paths` (project paths) and `exceptions`.

<details>
<summary>More commands: review, structured knowledge, import/export and maintenance</summary>

### Review and recall settings

| Command | What it does |
| --- | --- |
| `/project-memory confirm <proposal-ID> <card-revision> <digest> <selection>` | Accepts suggestions. Use `all` or a JSON array such as `[{"index":0}]`; indexes start at 0. |
| `/project-memory reject <proposal-ID> <card-revision> <digest>` | Rejects the entire suggestion card. |
| `/project-memory usage <ID@rev> <mode>` | Sets an ordinary memory to `proactive` (proactive recall) or `on_demand` (on-demand lookup). |
| `/project-memory pin <ID@rev>` | Pins a `proactive` entry to increase its recall priority. |
| `/project-memory unpin <ID@rev>` | Unpins an entry. |

Use the `id`, `revision` and `digest` returned by `inbox` as the proposal ID, card revision and digest in review commands.

### Structured knowledge

| Command | What it does |
| --- | --- |
| `/project-memory fact <JSON>` | Saves a project fact. Requires `action` and a nonempty `anchors` array of supporting files. |
| `/project-memory episode <JSON>` | Saves a problem episode or resolution. Requires `action`; optional `failure` associates it with a failed command. |
| `/project-memory reference <JSON>` | Saves a reference. Requires `action` and `source` (a project file path or HTTPS link). |
| `/project-memory runbook <JSON>` | Saves a runbook. Requires `action`, nonempty `anchors` and `steps`. |
| `/project-memory guard <JSON>` | Blocks matching Bash commands. Requires `action`, a command `match` and `"confirm":true`. |
| `/project-memory episode-stats <episode-ID>` | Shows failure recurrence statistics for an episode; supply its ID without a revision. |

- `anchors` points to project files, for example `[{"path":"package.json"}]`. An optional `symbol` identifies a name within a file.
- `failure` and `match` use a command matching object, for example `{"command":"make check","workdir":"."}`.
- `steps` requires `diagnose`, `repair`, `verify` and `basis` for diagnosis, repair, verification and supporting reasoning. `locate` and `workdir` are optional.
- To revise an entry, use the same command type with `"replace":"<ID@rev>"` in its JSON. All types except `guard` accept `when` for applicability. After verifying a runbook in the same chat, use the corresponding `verificationCallId` and `replace` within 30 minutes to record the result; its content and supporting files must remain unchanged.

### Import and export

| Command | What it does |
| --- | --- |
| `/project-memory import [source]` | Scans repository files and creates suggestions for review. Choose `all` (default), `agents`, `claude` or `claude-memory` for all sources, `AGENTS.md`, `CLAUDE.md` or Claude Code project memory, respectively. |
| `/project-memory import list` | Lists file import batches. |
| `/project-memory import undo <batch-ID>` | Cancels pending suggestions from the batch and withdraws imported entries that have not been revised or pinned. |
| `/project-memory export agents <ID@rev>` | Previews a project convention as a change to `AGENTS.md`. |
| `/project-memory export skill <ID@rev> <name>` | Previews an export of a runbook verified through execution to `.dsh/skills/<name>/SKILL.md`. |
| `/project-memory export apply <preview-token>` | Applies an export preview. Review the diff, then run the returned command in the same chat within 30 minutes. |

After importing files, choose **Remember** or **Ignore** for each suggestion in Settings. If a next-page command is returned, run it to continue scanning. Skill names must begin with a lowercase letter, contain only lowercase letters, digits and hyphens, and be at most 63 characters long.

### History, backups and cleanup

| Command | What it does |
| --- | --- |
| `/project-memory history [chat-ID]` | Reviews eligible historical messages from the current chat or a specified chat in the same project, creating suggestions for review. |
| `/project-memory history import <old-chat-ID>` | Explicitly reviews older messages whose association with the same project can be verified, creating suggestions for review. |
| `/project-memory backup [personal]` | Creates a local snapshot of the current project's memories and returns its backup ID. Add `personal` to back up global memories. |
| `/project-memory restore [personal] <backup-ID>` | Restores eligible memories from a local snapshot in the corresponding scope and reports restored and skipped counts. |
| `/project-memory clear-quote <ID@rev>` | Removes retained quotes across the entry's revisions and managed backups, while keeping its content. |
| `/project-memory clear <ID@rev>` | Erases the entry's content and retained sources across revisions and managed backups. |

</details>

</details>

## Evaluation

### 1. Cross-session preferences on PrefEval

Questions come from [PrefEval](https://prefeval.github.io/) (Zhao et al., ICLR 2025), a benchmark for personalized preference following. Across 500 English explicit-preference questions, DeepSeek Flash answered **473/500 (94.6%)** correctly with Memory Bond enabled and **274/500 (54.8%)** with it disabled, a **39.8-percentage-point gain**. Each question ran in a fresh chat after the user stated a preference in an earlier chat. There were no filler turns.

![Correct answers on 500 paired PrefEval questions, Bond on 94.6% and Bond off 54.8%](./docs/benchmarks/prefeval-explicit/results-500.png)

[Method, paired outcomes and topic breakdown](docs/benchmarks/prefeval-explicit/report-500.md) · [Per-question results](docs/benchmarks/prefeval-explicit/results-500.json)

<a id="benchmark-results"></a>

### 2. Repository task benchmark

A scripted assistant ran 34 repository tasks with five phrasings each on DeepSeek Harness `0.2.2-rc.5`. Each trial started in a fresh chat. The benchmark checked which Make target actually ran. Fifteen trials per configuration called for skipping execution.

| Search | Correct outcomes, including skips | Wrong command | Missed execution |
| --- | ---: | ---: | ---: |
| Keywords | 120/170 (70.6%) | 28 | 22 |
| Keywords + English and Chinese embeddings | 137/170 (80.6%) | 32 | 1 |

The script took the first result whenever it searched. Under that policy, adding embeddings yielded 17 more correct outcomes and four more wrong commands. [Per-task results](./docs/benchmarks/repository-tasks.json) · [Method and reproduction (Chinese)](./docs/benchmark.zh-CN.md)

<a id="faq"></a>
<a id="privacy"></a>

## FAQ and privacy

**Do I need another model or a vector service?** Your configured Harness model handles capture and review. Keyword search works as soon as the plugin is enabled. English and Chinese embedding models run locally and are optional. [Set up semantic search](#optional-semantic-search)

**What stays on my machine?** Memories, retained quotes and revision history live in your Harness profile. The SQLite database (`memory-bond/memory.sqlite`) and its managed backups are unencrypted. Search runs locally. Memories and quotes included in a model request go to your configured provider. [Storage and data flow](./SECURITY.md)

**Does Bond make extra model calls?** Yes. Reviewing a save can send your message, the proposal, related entries and applicable repository instructions to the provider. Even when you do not ask to save anything, the default end-of-turn review can send eligible excerpts and related non-sensitive memories. Either review may include the immediately preceding assistant message from the same chat to interpret a short reply. Bond keeps the user’s reply as the source quote. Set `turnReviewBudget` to `0` to disable end-of-turn review. Cross-session duplicate review is off by default. [Model requests](./SECURITY.md#model-requests)

**What if it remembers something incorrectly?** Open **Settings → Memory**, inspect the source, then correct or withdraw the entry. A correction creates a new revision. Withdrawing the entry stops future recall. You can also pause saving and recall in Settings.

**Can I move to another computer?** In **Settings → Memory → Snapshots and transfers**, export a passphrase-encrypted `.bondbackup` file. On the new computer, map the project directories and review the import. New exports omit retained source quotes. [Backups and transfers](./SECURITY.md#memory-packages)

**How does it work with an existing `AGENTS.md`?** Use `/project-memory import agents` to review the proposed entries. To share a saved project agreement with collaborators, preview its export to `AGENTS.md` and review the change in Git. [Import and export commands](#import-and-export)

<a id="advanced-setup-and-development"></a>
<a id="development"></a>
<a id="install-from-source"></a>
<a id="releasing-the-core-plugin"></a>

## Contributing

We welcome pull requests that improve the code, tests or documentation. For source installation, test commands and PR title conventions, see the [development and release guide](./docs/development/README.md).

## License

The Memory Bond core plugin is distributed under the [MIT License](./LICENSE). For the sources and licenses of the optional embedding models and their inference runtime, see the [third-party notices](./native/embeddings/NOTICE.md).

## Community

This project is shared in the [LINUX DO](https://linux.do/) community.
