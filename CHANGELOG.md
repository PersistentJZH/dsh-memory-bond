# Changelog

## [1.5.0](https://github.com/PersistentJZH/dsh-memory-bond/compare/v1.4.0...v1.5.0) (2026-12-11)


### Features

* **memory:** install semantic models by default and report index progress ([#32](https://github.com/PersistentJZH/dsh-memory-bond/issues/32)) ([55c91ab](https://github.com/PersistentJZH/dsh-memory-bond/commit/55c91ab0e53147665e71bf4e972cd540fe32040b))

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
