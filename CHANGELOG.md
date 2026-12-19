# Changelog

## [2.0.0](https://github.com/PersistentJZH/dsh-memory-bond/compare/v1.5.2...v2.0.0) (2026-12-19)


### ⚠ BREAKING CHANGES

* **memory:** Require DSH ^0.3.0-rc.4. The first Markdown setup skips legacy notes, tasks and settings and leaves earlier DSH chats unindexed.

### Features

* add skill learning, Bond review reminders and read-only MCP access ([#46](https://github.com/PersistentJZH/dsh-memory-bond/issues/46)) ([241e945](https://github.com/PersistentJZH/dsh-memory-bond/commit/241e9450673c99eb650bcdd8acc001f618578447))
* **memory:** move memory to Markdown and add the Bond assistant ([#44](https://github.com/PersistentJZH/dsh-memory-bond/issues/44)) ([a957b4c](https://github.com/PersistentJZH/dsh-memory-bond/commit/a957b4c231202f635bb750af70f444cfc3869bf1))

## [1.5.2](https://github.com/PersistentJZH/dsh-memory-bond/compare/v1.5.1...v1.5.2) (2026-12-13)


### Bug Fixes

* **ui:** accept the Desktop app's unbound owner peer ([#42](https://github.com/PersistentJZH/dsh-memory-bond/issues/42)) ([a7dec10](https://github.com/PersistentJZH/dsh-memory-bond/commit/a7dec102e94016bc7df4256cfe63016ef0840c62))

## [1.5.1](https://github.com/PersistentJZH/dsh-memory-bond/compare/v1.5.0...v1.5.1) (2026-12-13)


### Bug Fixes

* **release:** isolate model checks from cached optional dependencies ([#40](https://github.com/PersistentJZH/dsh-memory-bond/issues/40)) ([e55fe91](https://github.com/PersistentJZH/dsh-memory-bond/commit/e55fe9194a0359bd337dd8d30bd855a073b96f86))

## [1.5.0](https://github.com/PersistentJZH/dsh-memory-bond/compare/v1.4.0...v1.5.0) (2026-12-13)


### Features

* **dsh:** support DeepSeek Harness 0.3 alongside 0.2 ([#39](https://github.com/PersistentJZH/dsh-memory-bond/issues/39)) ([d32cfab](https://github.com/PersistentJZH/dsh-memory-bond/commit/d32cfab9efe4b48ca8096a1149701f746ee0e16f)), closes [#38](https://github.com/PersistentJZH/dsh-memory-bond/issues/38)
* **memory:** add normal, read-only, and temporary project memory modes ([#36](https://github.com/PersistentJZH/dsh-memory-bond/issues/36)) ([7f27a88](https://github.com/PersistentJZH/dsh-memory-bond/commit/7f27a883fc2ba94958485d130172f778a0b780ef))
* **memory:** install semantic models by default and report index progress ([#32](https://github.com/PersistentJZH/dsh-memory-bond/issues/32)) ([55c91ab](https://github.com/PersistentJZH/dsh-memory-bond/commit/55c91ab0e53147665e71bf4e972cd540fe32040b))


### Bug Fixes

* **memory:** keep semantic recall stable across file anchor renames ([c7842ae](https://github.com/PersistentJZH/dsh-memory-bond/commit/c7842ae8f44a3aa96457b3e474628a7b69e8f4af)), closes [#25](https://github.com/PersistentJZH/dsh-memory-bond/issues/25)
* **memory:** preserve English semantic recall for Chinese file anchors ([#37](https://github.com/PersistentJZH/dsh-memory-bond/issues/37)) ([c7842ae](https://github.com/PersistentJZH/dsh-memory-bond/commit/c7842ae8f44a3aa96457b3e474628a7b69e8f4af))

## [1.4.0](https://github.com/PersistentJZH/dsh-memory-bond/compare/v1.3.0...v1.4.0) (2026-12-11)


### Features

* **memory:** clarify saved memories and recall them in context ([#28](https://github.com/PersistentJZH/dsh-memory-bond/issues/28)) ([c8feef2](https://github.com/PersistentJZH/dsh-memory-bond/commit/c8feef2ccd3fcc6b586596a63bb8bb70ec3680ea))


### Bug Fixes

* **i18n:** match plugin titles to the Memory settings label ([#26](https://github.com/PersistentJZH/dsh-memory-bond/issues/26)) ([7ea2971](https://github.com/PersistentJZH/dsh-memory-bond/commit/7ea29719622227d41f9e7951c837307a4d7867d4))

## [1.3.0](https://github.com/PersistentJZH/dsh-memory-bond/compare/v1.2.1...v1.3.0) (2026-12-07)


### Features

* **memory:** improve cross-session recall and link answers to source messages ([#21](https://github.com/PersistentJZH/dsh-memory-bond/issues/21)) ([b9fa8f4](https://github.com/PersistentJZH/dsh-memory-bond/commit/b9fa8f44e5f3987e253a526bcf9152c45b437579))

## [1.2.1](https://github.com/PersistentJZH/dsh-memory-bond/compare/v1.2.0...v1.2.1) (2026-12-06)


### Bug Fixes

* **ui:** refresh the English and Chinese plugin listings ([#18](https://github.com/PersistentJZH/dsh-memory-bond/issues/18)) ([d347096](https://github.com/PersistentJZH/dsh-memory-bond/commit/d3470960a98326322bb10af450adef0949b32dc4))

## [1.2.0](https://github.com/PersistentJZH/dsh-memory-bond/compare/v1.1.0...v1.2.0) (2026-12-06)


### Features

* hand off unfinished tasks between project sessions ([#12](https://github.com/PersistentJZH/dsh-memory-bond/issues/12)) ([56c26fa](https://github.com/PersistentJZH/dsh-memory-bond/commit/56c26fa2d28f27a1ea34f10c0881f3f0881ce28a))


### Bug Fixes

* **ui:** simplify memory sources and truncate collapsed titles ([#13](https://github.com/PersistentJZH/dsh-memory-bond/issues/13)) ([ee94ffe](https://github.com/PersistentJZH/dsh-memory-bond/commit/ee94ffef68c49de8243a19370509cfdf01a70147)), closes [#11](https://github.com/PersistentJZH/dsh-memory-bond/issues/11)

## 1.1.0 (2026-12-05)


### Features

* add local snapshots, scheduled backups and encrypted cross-device transfers ([#4](https://github.com/PersistentJZH/dsh-memory-bond/issues/4)) ([79e3719](https://github.com/PersistentJZH/dsh-memory-bond/commit/79e371937bcc598b14491b1596310a3554b8180d))
* check competing memory conditions before recalling an action ([#3](https://github.com/PersistentJZH/dsh-memory-bond/issues/3)) ([79e3719](https://github.com/PersistentJZH/dsh-memory-bond/commit/79e371937bcc598b14491b1596310a3554b8180d))

## 1.0.0 (2026-12-04)

Install `dsh-memory-bond` from npm using the DSH plugin manager. The core package includes local storage and keyword search. The source checkout also contains optional English and Chinese semantic search models. [npm package](https://www.npmjs.com/package/dsh-memory-bond/v/1.0.0)

- Save project agreements and profile-wide preferences with revisions and source evidence. Inspect, correct or withdraw them in Settings.
- Recall applicable agreements in the prompt or search on demand. Keyword search runs locally, with optional English and Chinese models for semantic search.
- Inspect chat receipts, review proposed imports from project instruction files, and manage records with `/project-memory`.
- Review suggested memories in **Settings → Memory**. Chat shows a shortcut for suggestions from that conversation. File imports go straight to settings and skip Markdown index links and standalone rationale paragraphs.
