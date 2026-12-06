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

Memory Bond supports DeepSeek Harness `>=0.2.2-rc.3 <0.3.0-0`.

## Features

- **Local storage and privacy controls.** Memory Bond stores memories in a local SQLite database and runs searches on your machine. You can pause saving and recall, or clear a retained quote from the plugin and its managed backups. [Data and privacy](#privacy)
- **One-click install, no extra configuration.** After installation, click **Enable now** to save and find memories with your existing model.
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

## Hand off an unfinished task

Choose **… → Hand off current task** in a project session. The session’s model checks user requests against later replies and command results. When specific work remains, it generates a card with the goal and next step. Use the card directly or choose **Edit details** to adjust it. A session that only sets a standing agreement or has already finished the work shows **There’s no unfinished task to hand off.** The Memory Bond logo turns while the card is being prepared. If generation fails, choose **Try again** or return to the chat.

**Task progress** shows **None** when there are no findings. Each finding can cite multiple commands. Choose **View evidence** to inspect their outputs or open the original turn. The model selects relevant records automatically. **Adjust records** lets you add or remove them, change which findings they support, or keep a text-only note. You can also select project agreements delivered in earlier turns. Browse **Saved** or close the dialog and reopen it to pick up your review while the session evidence and checkout still match.

Choose **Copy handoff card** to share a draft as Markdown, **Save only** to keep it locally for later, or **Save & continue in a new session** to put it in a fresh project session's composer. Review a changed branch or commit before loading the card, then send it when ready. The receiving turn's memory receipt identifies the intact card you sent. Choose **Delete handoff card** from **Saved** or from the card details to permanently delete it. Messages already sent remain in their chats.

## Manage memories

In **Settings → Memory**, you can edit or withdraw entries and review suggestions. Turning off **Enable memory** pauses saving and recall. Your existing entries remain available to manage. Optional **Cross-session review** checks for duplicates in idle project chats. If enabled, it sends at most one pair of summaries per project per hour for comparison. You choose which entries to keep.

| In a writable project chat | What it does |
| --- | --- |
| `/project-memory status` | Shows current entries, their IDs and revisions, entries needing review and installed embedding languages. |
| `/project-memory import all` | Scans `AGENTS.md`, `CLAUDE.md` and Claude Code project memory. Choose **Remember** or **Ignore** for each suggestion in Settings. |
| `/project-memory export agents <ID@rev>` | Previews a project convention as a change to `AGENTS.md`. Review the diff, then run the returned `apply` command in the same chat within 30 minutes to write it. |
| `/project-memory help` | Lists all commands, including search, source lookup and export of verified runbooks to skill files. |

### Local snapshots and cross-device transfers

Open **Settings → Memory → Snapshots and transfers → Local snapshots**. Snapshot history shows global snapshots and snapshots for all currently accessible projects, newest first. Each row shows its scope, entry count, content size in UTF-8 bytes and how it was created. Older snapshots without a recorded source show **Source not recorded**. Use the filter beside **Snapshot history** to narrow the list. When viewing all scopes, choose where to save a new snapshot. Restoring or deleting opens a confirmation with the snapshot’s scope and timestamp. After a restore, the history shows how many memories were restored and how many were skipped.

The **Scheduled snapshots** section appears above snapshot history. Each row shows the scope, frequency or cron expression, and next run. Choose **New schedule** to add a schedule for a scope. Choose **View history** on its row to see the snapshots it created, including those taken before you edited it. After you delete a schedule, its snapshots remain available to restore in the full history. A new schedule for the same scope starts with an empty history.

Scheduled snapshots are off by default. For global memories or each writable project, choose hourly, daily or weekly to take snapshots at one-hour, 24-hour or seven-day intervals from activation. To choose specific times, select **Custom cron** and enter five fields in minute, hour, day of month, month and day of week order. For example, `*/15 * * * *` runs every 15 minutes and `0 9 * * 1-5` runs at 9 a.m. on weekdays. The preview shows the next occurrence in the DSH host’s time zone. You can close Settings. If DSH is closed or write access is temporarily unavailable, DSH takes one overdue snapshot when it is running and the scope is writable again. Manual and scheduled snapshots are kept until you delete them.

Local snapshots belong to their original project identity. Before renaming or moving a repository or switching computers, export a memory package while the original directory is available.

1. **On the source computer**, open the projects you want to export in writable DSH chats. Under **Export memory package → Export scopes**, select global memory, one or more projects, or both. Packages carry memory conclusions and their conditions. Retained source quotes stay on the source device. Previously exported packages can still be imported.
2. **Save the memory package.** Choose a passphrase of at least eight characters, download the encrypted `.bondbackup` file and transfer it to the other computer. Keep the passphrase somewhere you can retrieve it. Files can contain up to 256 project or global scopes and are limited to 16 MiB each.
3. **On the destination computer**, open the target project directories in writable DSH chats. Choose **Import memory package**, open the `.bondbackup` file and enter its passphrase. A previous binding identifies the target. On first import the Git remote can suggest a checkout. If several clones match, choose one explicitly. Skip projects you want to import later.
4. **Preview and confirm.** Review the counts for each project. Importing the same file again preserves existing entries. If both computers edited the same memory independently, compare the two versions. Choose which version to keep. The preview updates automatically, and you can review the result before confirming the import. The destination checks repository and environment conditions before using a rule.

To pair two computers, export from the first and import on the second before exporting there. The first time you export a project in a memory package, it gets a cross-device ID. Independent first exports on both machines establish separate identities. You can create local snapshots on either machine before pairing.

Transfers are manual. To bring later changes across, export a new memory package and import it on the other computer. An exported file captures the state at the time of export. Clearing a quote or withdrawing an entry afterward can affect another device once the newer state is imported. Previously exported files remain in the possession of whoever has them. [Memory package privacy details](./SECURITY.md#memory-packages)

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
bundle=$(npm pack --silent)
dsh plugin --profile desktop add --offline "$PWD/$bundle"
```

### Releasing the core plugin

Use a Conventional Commits title for PRs targeting `main`, such as `feat: add snapshot history`, `fix: preserve restore counts`, or `docs: clarify snapshot settings`. A scope is optional. CI checks the PR title, and working commits can use any message. When squash merging, keep the PR title as the commit title so Release Please can identify features and fixes on `main`.

Release Please collects releasable changes in a release PR with a proposed version and changelog. Review the notes, approve CI if GitHub prompts, and merge that PR when you are ready to publish.

The release workflow tags the commit and creates a GitHub Release. It tests the package in a clean DSH profile and verifies that it can read memory and restore a snapshot from the current npm stable version. It then publishes the tested tarball and checks its integrity on npm. The optional model packages have independent versions. If verification or publication fails, use **Actions → Release Memory Bond → Re-run failed jobs** on the original run.

If the publishing workflow itself needed a fix, merge the fix, then choose **Run workflow** on `main`. Enter the artifact ID from the original run’s upload step to publish the exact tarball that passed verification.

[Changelog](./CHANGELOG.md) · [MIT license](./LICENSE) · [Model and runtime notices](./native/embeddings/NOTICE.md)
