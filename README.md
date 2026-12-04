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
<p align="center"><a href="./README.zh-CN.md">简体中文</a> · <a href="#quick-install">Install</a> · <a href="#features">Features</a> · <a href="#privacy">Privacy</a> · <a href="#development">Development</a></p>

Memory Bond makes DeepSeek Harness smarter about how you work. Switch projects and your assistant can still remember how you like answers written. Return to a repository and it can pick up the conventions you agreed on there, so you can get straight to the task.

Open a memory to see its source, read the original quote and follow its revision history. You can correct a preference when it changes or withdraw a convention that no longer applies.

Turn on cross-session review to check for similar memories from different chats in the same project. While a session is idle, the model compares at most one pair of summaries per project per hour. You can keep both memories or withdraw one.

[![Walkthrough of saving a preference in one project and recalling it in another](./docs/media/memory-bond-name-en.gif)](./docs/media/memory-bond-name-en.mp4)

<a id="install"></a>

## Quick install

**Install with one click in DeepSeek Harness Desktop. Once enabled, Memory Bond needs no extra configuration.** It uses the model you already configured and includes local storage and keyword search.

1. Open **Plugins → Add plugin** from the sidebar.
2. Select **Official npm registry** and enter `dsh-memory-bond` in **Package name or address**.
3. Click **Install**, then **Enable now**. Restart DeepSeek Harness if prompted.

Memory Bond 1.0.0 supports DeepSeek Harness `>=0.2.2-rc.3 <0.3.0-0`.

<details>
<summary>Install from the command line (Desktop or Web)</summary>

**DeepSeek Harness Desktop**

Launch the app once to initialize its profile, then quit it completely. Run the install command with the CLI bundled with Desktop and reopen the app.

```sh
dsh plugin --profile desktop add dsh-memory-bond --registry=https://registry.npmjs.org
```

If your macOS terminal cannot find the Desktop CLI, add its default installation directory to your current `PATH` first.

```sh
export PATH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin:$PATH"
```

**DeepSeek Harness Web**

Install into the Web profile, then restart the Web host.

```sh
dsh plugin --profile web add dsh-memory-bond --registry=https://registry.npmjs.org
```

</details>

## Features

- **Local storage and privacy controls.** Memory Bond stores memories in a local SQLite database and runs searches on your machine. You can pause saving and recall, or clear a retained quote from the plugin and its managed backups. [Data and privacy](#privacy)
- **Small download, one-click setup.** The 1.0.0 core package on npm is about 2.3 MB to download. Click **Enable now** to start saving and finding memories with your existing model. No extra database setup or API key is required.
- **Remember across conversations.** Save a preferred name for every project in your DeepSeek Harness profile, or keep a writing convention in just one project.
- **Recall agreements automatically and look up details on demand.** Applicable standing instructions can carry into a new chat automatically. The assistant can look up other details by keyword, or search by meaning with an optional English or Chinese model.
- **Keep memories up to date.** Correct an entry in chat or in Settings. The correction gets a new version under the same ID. If a global agreement belongs in just this project, say so in the next turn of the same chat. You can also withdraw a convention.
- **See where a memory came from.** Inspect the retained quote, reopen the original chat when available, and expand a reply’s receipt to see which version reached each model request. The receipt distinguishes a lookup hint, delivery of the full text, an explicit citation and a matching Bash command.
- **Review possible duplicates.** Turn on **Cross-session review** in **Settings → Memory** to compare similar entries from different chats in a project. You can keep both or withdraw one.
- **Keep project rules relevant.** Bond checks the current worktree’s paths, branch, Make or Just targets and repository instructions. A missing target flags a rule for review in that worktree.
- **Move conventions between project memory and repository files.** In a writable project chat, enter `/project-memory import all` to scan `AGENTS.md`, `CLAUDE.md` and Claude Code project memory. Open **Settings → Memory** to review the import suggestions and choose **Remember** or **Ignore**. You can also export a saved project convention to your worktree and include the change in a pull request.

## How it works

Suppose you tell your assistant, “For this project, lead release notes with user-visible changes.” When Memory Bond saves that convention, it records where it applies and where it came from. In a fresh chat, the assistant can use that memory at three levels.

- **L1 · Bring agreements into context.** Ask “Draft the release notes” and the applicable convention can go straight into the model request. Other relevant memories may appear as short lookup hints.
- **L2 · Look up details on demand.** If you ask “Which section gets dependency updates?”, the assistant can search the project’s saved formatting rules and read the current revision.
- **L3 · Check the source.** Ask “What did I originally say?” and the assistant can retrieve the retained quote. You can also inspect the source in **Settings → Memory** and reopen the original chat when it’s available.

**Correct an agreement at any time.** Say “Lead with breaking changes from now on” or edit the entry in Settings. The correction keeps the same memory ID and becomes the revision used for future recall. To see which revision reached the model for a particular reply, expand **Memory receipts for this turn** beneath it.

![A release-note convention is saved with its revision and source in SQLite. A later chat can receive the rule, look up details or check the original quote.](./docs/images/bond-memory-principle-en.svg)

## Manage memories

In **Settings → Memory**, you can edit or withdraw entries and review suggestions. Turning off **Enable memory** pauses saving and recall. Your existing entries remain available to manage. Optional **Cross-session review** checks for duplicates in idle project chats. If enabled, it sends at most one pair of summaries per project per hour for comparison. You choose which entries to keep.

| In a writable project chat | What it does |
| --- | --- |
| `/project-memory status` | Shows current entries, their IDs and revisions, entries needing review and installed embedding languages. |
| `/project-memory import all` | Scans `AGENTS.md`, `CLAUDE.md` and Claude Code project memory. Choose **Remember** or **Ignore** for each suggestion in Settings. |
| `/project-memory export agents <ID@rev>` | Previews a project convention as a change to `AGENTS.md`. Review the diff, then run the returned `apply` command in the same chat within 30 minutes to write it. |
| `/project-memory help` | Lists all commands, including search, source lookup and export of verified runbooks to skill files. |

<a id="faq"></a>

## Privacy

- **On disk.** Memories, retained quotes and revision history live in your DeepSeek Harness profile. The SQLite database at `memory-bond/memory.sqlite` and its managed backups are unencrypted. Keyword search and optional embedding inference run locally.
- **In model requests.** Your configured DeepSeek Harness provider receives memories included in a request. Reviewing a proposed save can also send your message, the proposal, related entries and relevant repository instructions.
- **After a turn.** By default, Bond can send eligible excerpts and related non-sensitive memories to the provider for review, even without an explicit request to remember them. Set `turnReviewBudget` to `0` to disable this review. The separate cross-session duplicate check is off by default. [Security and privacy details](./SECURITY.md)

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

<a id="benchmark-results"></a>

## Repository task benchmark

A scripted assistant ran 34 repository tasks with five phrasings each on DeepSeek Harness `0.2.2-rc.5`. Each trial started in a fresh chat. The benchmark checked which Make target actually ran. Fifteen trials per configuration called for skipping execution.

| Search | Correct outcomes, including skips | Wrong command | Missed execution |
| --- | ---: | ---: | ---: |
| Keywords | 120/170 (70.6%) | 28 | 22 |
| Keywords + English and Chinese embeddings | 137/170 (80.6%) | 32 | 1 |

The script took the first result whenever it searched. Under that policy, adding embeddings yielded 17 more correct outcomes and four more wrong commands. [Per-task results](./docs/benchmarks/repository-tasks.json) · [Method and reproduction (Chinese)](./docs/benchmark.zh-CN.md)

<a id="advanced-setup-and-development"></a>

## Development

From the repository root, run the following with Node.js **22.18 or later**. Shell examples use Bash or Zsh.

```sh
npm ci
npm test
```

`npm test` builds the plugin and runs the test suite. `npm run verify:models` exercises keyword-only, single-model and dual-model installs. With DeepSeek Harness, Git and Make installed, `npm run verify:dsh -- --worktrees` uses a temporary profile to check that a saved `make integration` rule applies only in worktrees where the target exists. The script defaults to the macOS app. For a standalone host, set `DSH_CLI` to its executable and `DSH_INSTALL_DIR` to its package root.

### Install from source

After `npm ci`, quit DeepSeek Harness and install the packed build into your profile. Reopen the app after installation.

```sh
npm pack
dsh plugin --profile desktop add --offline "$PWD/dsh-memory-bond-1.0.0.tgz"
```

[Changelog](./CHANGELOG.md) · [MIT license](./LICENSE) · [Model and runtime notices](./native/embeddings/NOTICE.md)
