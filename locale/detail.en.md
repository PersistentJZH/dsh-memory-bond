## Automatic recall and on-demand search

Memory Bond uses the current chat model to identify lasting preferences, facts and project agreements. It stores each memory in a local SQLite database with its source and conditions. Global preferences carry across projects. For project agreements, the plugin checks the project, branch and relevant file paths before recall.

The assistant searches saved memories locally by keyword. An optional Chinese or English embedding model adds semantic search, so it can find related entries even when the wording differs.

## Hand off unfinished work

Choose **Hand off current task** in a project chat to capture the goal, progress, blockers and next steps in a handoff card. You can edit the card, attach command results and relevant agreements, then load it in a new chat in the same project. If the branch or commit has changed, the plugin prompts you to recheck earlier results.

## Memory sources and revisions

Open **Settings → Memory** to check an entry’s source, revise or withdraw it, or pause saving and recall. Each revision creates a new version. In a chat, open **Memory receipts for this turn** to see what was saved and which versions reached the model.

## Backups and encrypted transfers

In **Settings → Memory → Snapshots and transfers**, you can take a local snapshot of global or project memories, schedule backups or restore from a snapshot. To move memories to another device, export a passphrase-encrypted `.bondbackup` file. You can map project folders, preview changes and resolve conflicts before importing.
