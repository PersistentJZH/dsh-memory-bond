# Development and release guide

[Back to the project](../../README.md) · [简体中文](./README.zh-CN.md)

## Local development and testing

Use **Node.js 22.18 or later**. From the repository root, install the locked dependencies, build the plugin and run the test suite. The shell examples in this guide use Bash or Zsh.

```sh
npm ci
npm test
```

Depending on the change, you can also run these checks.

- `npm run verify:models` checks keyword search alone, with one embedding model and with both the English and Chinese models installed.
- `npm run verify:dsh -- --worktrees` uses a temporary DeepSeek Harness profile, Git and Make to check when a project agreement applies. For example, a saved `make integration` rule applies in a worktree that defines the target and is flagged for review in a worktree that lacks it.

The worktree check defaults to the macOS desktop app. For a standalone DeepSeek Harness installation, set `DSH_CLI` to its executable and `DSH_INSTALL_DIR` to the host package root.

## Install from source

After running `npm ci`, quit DeepSeek Harness Desktop completely. From the repository root, pack the current source and install the resulting tarball into the desktop profile.

```sh
bundle=$(npm pack --silent)
dsh plugin --profile desktop add --offline "$PWD/$bundle"
```

Reopen the app and run `/project-memory status` in a project chat to check the plugin's status.

## Release the core plugin

Use a Conventional Commits title for PRs targeting `main`, such as `feat: add snapshot history`, `fix(backup): preserve restore counts` or `docs: clarify snapshot settings`. The scope is optional. CI checks the PR title, and commits on the working branch can use any message. Keep the PR title as the squash commit title so Release Please can identify releasable changes.

1. Release Please collects releasable changes in a release PR. Review the proposed version and changelog, approve CI if GitHub prompts, and merge the PR when ready to publish.
2. The **Release Memory Bond** workflow tags the commit, creates a GitHub Release and builds and tests the package from that commit. It verifies installation in a fresh DeepSeek Harness profile and checks that the new version can read memories and restore a snapshot created by the current npm stable version.
3. The workflow publishes the verified tarball to npm and compares its integrity hash with the value returned by the registry. The optional embedding model packages have independent versions.

The core package declares the English and Chinese model packages as optional dependencies, so a normal install fetches them. The model packages have independent versions; they change only when the pinned upstream model, its quantization, or the ONNX runtime changes.

Publish them in dependency order (`runtime → en → zh`):

**First time:** publish each workspace manually once (a new package needs a token and 2FA before npm Trusted Publishing can be configured):

```sh
npm publish --workspace ./native/embeddings/runtime --access public --ignore-scripts
npm publish --workspace ./native/embeddings/en --access public --ignore-scripts
npm publish --workspace ./native/embeddings/zh --access public --ignore-scripts
```

**After that:** run **Actions → Publish Memory Bond models** with a target and `dry_run`, or the same script locally: `npm run publish:models -- --target all --dry-run`. It verifies the tarball contents, skips versions already on npm, publishes in order, and stops at the first failure. A real upload is refused outside GitHub Actions; use `--dry-run` locally. Configure npm Trusted Publishing for each package against this workflow so no long-lived token is stored.

Keep the versions in `optionalDependencies` in step with the published packages. Before a core release, the **Release Memory Bond** workflow runs `scripts/verify-published-models.mjs` against the packed manifest and fails if a declared optional model version (or its ONNX runtime) is missing from npm. The publish job repeats the check against the downloaded tarball, so an artifact retry cannot bypass it. Publish the models first, then release the core; otherwise the install would silently fall back to keyword search. Installing with `--omit=optional` still skips the models; keyword search and the rest of the plugin keep working.

If verification or publication fails, open the original run in **Actions → Release Memory Bond** and choose **Re-run failed jobs**. If you fixed the publishing workflow and the original run produced a verified tarball, merge the fix and choose **Run workflow** on `main`. Enter the artifact ID from the original upload step in `retry_artifact_id` to publish that tarball.
