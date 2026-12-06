<p align="center">
  <img src="./client/memory-icon.svg" width="88" height="88" alt="DSH Memory Bond logo">
</p>
<h1 align="center">DSH Memory Bond</h1>
<p align="center">Local-first memory plugin for DeepSeek Harness. Your assistant automatically recalls relevant agreements in new chats and looks up details on demand.</p>
<p align="center">
  <a href="https://www.npmjs.com/package/dsh-memory-bond"><img src="https://img.shields.io/npm/v/dsh-memory-bond.svg" alt="npm version"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <a href="https://github.com/PersistentJZH/dsh-memory-bond/actions/workflows/test.yml"><img src="https://github.com/PersistentJZH/dsh-memory-bond/actions/workflows/test.yml/badge.svg" alt="Build and test status"></a>
</p>
<p align="center"><a href="./README.zh-CN.md">简体中文</a> · <a href="#quick-install">Install</a> · <a href="#features">Features</a> · <a href="#common-commands">Common commands</a> · <a href="#privacy">Privacy</a> · <a href="./docs/development/README.md">Development and release guide</a></p>

Memory Bond makes your DeepSeek Harness smarter and helps it understand you better. It stores personal preferences and project agreements locally, automatically recalls applicable agreements in new chats and retrieves details on demand, reducing repeated explanations.

Memories can be traced to their sources and revised, with scheduled backups and encrypted cross-device transfers. Handoff cards record progress, evidence and next steps for unfinished tasks, making it easier to continue in a new chat within the same project.

[![Walkthrough of saving a preference in one project and recalling it in another](./docs/media/memory-bond-name-en.gif)](./docs/media/memory-bond-name-en.mp4)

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

## Features

- **Local-first storage and privacy controls.** Memories, sources and revision history are stored in SQLite. Keyword search and optional embedding inference run locally. Saving and recall can be paused, and retained source quotes can be cleared from the plugin and its managed backups. [Data and privacy](#privacy)
- **One-click installation, no extra configuration.** After installation, select **Enable now** to use memory capture, automatic recall and keyword search with the model already configured in DeepSeek Harness. No additional model or external service setup is required.
- **Automatic memory extraction and scope management.** The current session model identifies lasting preferences, facts and project agreements in conversation while preserving their conditions and exceptions. Global and project scopes support preference reuse across projects and independent management of repository-specific agreements.
- **Layered recall and hybrid search.** Applicable standing agreements are included automatically, while historical details and original sources are retrieved on demand. Keyword search is available by default; separately installed Chinese and English embedding models enable local hybrid search.
- **Project rule applicability checks.** Rules are checked against paths, branches, Make or Just targets and repository instructions in the current worktree. Invalid entries are flagged for review. When retrieved candidate actions have different applicability conditions, those conditions are checked before the corresponding revision is read.
- **Cross-session task handoff.** Generate handoff cards for unfinished tasks with goals, progress, blockers, next steps and checkout details, with links to command evidence and project agreements. Cards can be edited, copied as Markdown, saved locally or loaded into a new session, with warnings when the branch or commit has changed.
- **Memory versioning and duplicate review.** Memories can be revised or withdrawn in chat or in Settings. Revisions retain a stable ID and receive a new version. Optional cross-session review identifies possible duplicates within a project, leaving retention and withdrawal decisions to the user.
- **Source traceability and request auditing.** Retained source quotes can be verified, and accessible original conversations can be reopened. **Memory receipts for this turn** record save outcomes and the memory revisions delivered to the model, distinguishing lookup hints, full-text delivery, explicit citations and command matches.
- **Snapshot backups and encrypted migration.** Global and project memories support manual snapshots, scheduled snapshots and restoration, with hourly, daily, weekly or custom cron schedules. Passphrase-encrypted `.bondbackup` files support cross-device transfers with multi-project mapping, import previews, conflict resolution and skipping existing revisions.
- **Repository knowledge import and export.** Scan `AGENTS.md`, `CLAUDE.md` and Claude Code project memory for import after user review. Saved project agreements can be exported to the worktree for Git version control and pull request review.

## How it works

Memory Bond uses the current session model to extract and review lasting preferences, facts and project agreements against the user's own words and existing memories. The plugin validates sources and save outcomes, then stores conclusions, conditions, sources and revisions in local SQLite, with separate global and project scopes.

For example, after saving “Lead release notes with user-visible changes,” later conversations can use that agreement through three layers:

- **L1 · Automatic context.** When asked to draft release notes, the assistant can receive the applicable agreement directly in its model context. Other relevant entries may appear as short lookup hints.
- **L2 · On-demand search and retrieval.** When more formatting detail is needed, the assistant uses keyword search or optional local embeddings to retrieve the full content of the current revision.
- **L3 · Source tracing and verification.** When the original evidence is needed, retained quotes and their verification status are available. Accessible original conversations can also be reopened for context.

**Applicability is checked before recall.** The plugin checks scope, paths, branches, command targets and repository instructions against the current worktree. When candidate actions have different conditions, the assistant checks the current request and environment before reading the corresponding revision, deferring the action if applicability remains unclear.

![Reviewed user statements enter local memory and reach later conversations through L1 automatic context, L2 on-demand retrieval and L3 source verification. Scheduled snapshots support local restoration, encrypted packages support cross-device transfer, and project handoff cards carry unfinished work forward.](./docs/images/bond-memory-principle-en.svg)

**Revision management and auditing span the memory lifecycle.** Users can correct or withdraw entries, or enable cross-session review to inspect possible duplicates. Revisions retain a stable ID and receive a new version; withdrawn entries are excluded from future recall. **Memory receipts for this turn** record save outcomes and the revisions actually delivered to the model, distinguishing lookup hints, full-text delivery, explicit citations and command matches.

- **Task continuity.** Choose **Hand off current task** in a project session. The model checks user requests, later replies and command results to generate an editable card for unfinished work. Cards separately retain the goal, progress, blockers, next steps and selected project agreements. They can be copied for sharing or loaded into a new session in the same project, with a prompt to recheck when the branch or commit has changed.
- **Memory backup and migration.** In **Settings → Memory → Snapshots and transfers**, create manual or scheduled local snapshots, or manually export and import passphrase-encrypted `.bondbackup` packages. Cross-device imports support project directory mapping, change previews and conflict resolution. New packages carry memory conclusions and conditions; retained source quotes stay on the source device.

<a id="manage-memories"></a>

## Common commands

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

<a id="optional-language-models"></a>

## Optional semantic search

**The core plugin uses keyword search by default. Semantic search models are a separate install.** The core plugin can already save memories and bring applicable agreements into new chats. Semantic search adds local matching by meaning. For example, asking “What should I check before shipping?” can surface a memory titled “Release verification steps.”

The model files ship with the Memory Bond source. Clone the repository, change into its root directory and run `npm ci` with Node.js **22.18 or later**. [Source repository](https://github.com/PersistentJZH/dsh-memory-bond)

Quit DeepSeek Harness and run the command for each language you want from that same directory. Here, `$PWD` is the repository root and `link:` links the local language pack into the profile that holds the core plugin. These commands use the Desktop profile.

```sh
dsh plugin --profile desktop add --offline "link:$PWD/native/embeddings/en"
dsh plugin --profile desktop add --offline "link:$PWD/native/embeddings/zh"
```

Keep the checkout and its `node_modules` directory in place. Restart DeepSeek Harness and run `/project-memory status`. `embeddingLanguages` lists the detected languages. Bond indexes existing entries in the background.

## Cross-session preferences on PrefEval

DeepSeek Flash answered **473/500 (94.6%)** correctly with Memory Bond enabled and **274/500 (54.8%)** with it disabled, a **39.8-percentage-point gain**. Each English multiple-choice question ran in a fresh chat after the user stated a preference in an earlier chat. There were no filler turns.

![Correct answers on 500 paired PrefEval questions, Bond on 94.6% and Bond off 54.8%](./docs/benchmarks/prefeval-explicit/results-500.png)

[Method, paired outcomes and topic breakdown](docs/benchmarks/prefeval-explicit/report-500.md) · [Per-question results](docs/benchmarks/prefeval-explicit/results-500.json)

<a id="benchmark-results"></a>

## Repository task benchmark

A scripted assistant ran 34 repository tasks with five phrasings each on DeepSeek Harness `0.2.2-rc.5`. Each trial started in a fresh chat. The benchmark checked which Make target actually ran. Fifteen trials per configuration called for skipping execution.

| Search | Correct outcomes, including skips | Wrong command | Missed execution |
| --- | ---: | ---: | ---: |
| Keywords | 120/170 (70.6%) | 28 | 22 |
| Keywords + English and Chinese embeddings | 137/170 (80.6%) | 32 | 1 |

The script took the first result whenever it searched. Under that policy, adding embeddings yielded 17 more correct outcomes and four more wrong commands. [Per-task results](./docs/benchmarks/repository-tasks.json) · [Method and reproduction (Chinese)](./docs/benchmark.zh-CN.md)

<a id="faq"></a>

## Privacy

- **On disk.** Memories, retained quotes and revision history live in your DeepSeek Harness profile. The SQLite database at `memory-bond/memory.sqlite` and its managed backups are unencrypted. Keyword search and optional embedding inference run locally.
- **In model requests.** Your configured DeepSeek Harness provider receives memories included in a request. Reviewing a proposed save can also send your message, the proposal, related entries and relevant repository instructions.
- **After a turn.** By default, Bond can send eligible excerpts and related non-sensitive memories to the provider for review, even without an explicit request to remember them. Set `turnReviewBudget` to `0` to disable this review. The separate cross-session duplicate check is off by default. [Security and privacy details](./SECURITY.md)

<a id="advanced-setup-and-development"></a>
<a id="development"></a>
<a id="install-from-source"></a>
<a id="releasing-the-core-plugin"></a>

## Contributing

We welcome pull requests that improve the code, tests or documentation. For source installation, test commands and PR title conventions, see the [development and release guide](./docs/development/README.md).

## License

The Memory Bond core plugin is distributed under the [MIT License](./LICENSE). For the sources and licenses of the optional embedding models and their inference runtime, see the [third-party notices](./native/embeddings/NOTICE.md).
