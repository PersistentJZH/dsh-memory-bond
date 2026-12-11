# Security and privacy

## Local storage

Each DSH profile stores its memory database at `memory-bond/memory.sqlite` and managed backups at `memory-bond/backups/projects.sqlite`. They contain conclusions, applicable conditions, revision history, source references and retained excerpts. Both files are unencrypted. A person or process with access to the profile files can read them. DSH manages the original conversation history separately. Clearing a retained excerpt in Bond affects the plugin’s copies, including its managed backups.

## Memory packages

Memory packages (`.bondbackup`) encrypt the project manifest and payload with AES-256-GCM. Format version 1 derives a key from your passphrase using scrypt with a random 16-byte salt (`N=131072`, `r=8`, `p=1`), a fresh 12-byte nonce for encryption and a 16-byte authentication tag. The reader verifies the tag before parsing any memory content. Importing the package requires the passphrase. The downloaded file and the passphrase can be transferred separately.

Choose global memory and individual projects in the export scope list. Newly exported packages omit retained source quotes. Older packages can contain quotes if the sender included them. Memory conclusions can themselves contain private information. Each target directory must be available to the host and the user can check the mapping before applying it. The Git origin hint is a hash of the normalized host and repository path. Multiple clones can share this hint. The local chat authorization and memory settings continue to control access after import.

Withdrawal and erasure information travels with later exports. Devices that have received that information can reject stale content on a later import. An offline device with only an older memory package can still import the state captured in that file. To remove old copies, delete the exported files from their transfer destinations, including any cloud storage or removable drives where you kept them.

## Model requests

Keyword search and optional embedding inference run locally. The configured DSH model provider receives the content of its requests. This can include applicable standing agreements, search or read results, and quotes requested through the source tool. A sensitive entry stays out of the standing index and task pointers. An explicit lookup can still bring its value into a request.

During a chat write, the session’s provider compares the proposal with the complete eligible user message (or typed form answer and its question) and a small set of current candidates. For a standing request, the provider can also receive the questions and selected option labels from eligible form submissions linked to that message. Bond validates the native call, the submitted result, the offered label and their source bindings. The retained source distinguishes the user’s original words from the submitted option. Clearing the source removes both pieces of evidence. An explicit reference or an exact subject and topic can identify a protected entry. The comparison receives its identity and version and withholds its old value. For an ordinary project proposal with applicable repository instructions, the provider can also receive the relevant instruction documents to compare their meaning. The plugin checks the decision against the file contents and fingerprints before using it.

End-of-turn review sends eligible user excerpts, any attached submitted formats for standing instructions, and relevant non-sensitive candidates’ current conclusions, conditions and exceptions to the session’s provider. Both chat-write and end-of-turn review can also send the immediately preceding assistant message from the same session, up to 1,024 UTF-16 code units, to interpret the user’s reply. Bond checks that the messages belong to the same project or profile scope and memory generation. When a reply establishes a standing choice, the saved action and source quote come from the user’s words. Its condition can cite the preceding question, and the retained source then includes that message’s event number. Setting `turnReviewBudget: 0` disables end-of-turn review. Optional cross-session review sends two candidate summaries, including their conditions and exceptions, when enabled. It excludes sensitive entries and source quotes.

## Source and scope checks

Automatic saves of user statements require an excerpt the plugin can locate uniquely. For a single short user input, the plugin can supply the quote directly. Bond filters or redacts common credential formats. Treat exported project files, database backups and saved DSH conversations as potentially sensitive. Project entries belong to a Git repository or to a directory explicitly configured in `nonGitRoots`. Global entries are shared across the profile’s projects.

A clarification in the following turn of the same project session can narrow an eligible global agreement to the current project. The review sends the previous agreement’s ID, topic, action, conditions and exceptions together with the new user input to the session’s provider. The plugin checks the source and repository conditions, then commits the project write and withdrawal of the global agreement together. From Settings, the user can also limit a global rule or preference to the current project. When the destination has repository instructions that require review, the session’s provider may compare those instructions with the agreement’s action and conditions. This comparison omits the conversation and source quote.

A Bash-backed lesson requires an observed native result in the current writable project session. Its review card retains the command, relative working directory, exit code and event references. Command arguments can contain project details. The evidence excludes standard output and standard error. The source tool can return the command to an authorized model request. Clearing the source removes that retained evidence from the plugin and its managed backups.

The import command reads project instruction files and Markdown files in the current project’s Claude Code memory directory. Review cards retain source paths, hashes, line numbers and proposed wording. Approving a card stores the wording the reviewer accepted. A later lookup can send this wording to the configured provider. Batch undo cancels pending cards and withdraws unchanged imports. The original files stay on disk.

The settings page aggregates body deliveries and full lookups by revision and session. These receipts record what reached the model. They cannot establish whether the assistant followed an agreement or whether a task succeeded.

## Reporting a vulnerability

Use the repository’s private vulnerability reporting form if it is enabled. If you need a private contact, open an issue requesting one. Include the plugin and DSH versions. Share a minimal example using synthetic data and keep credentials, transcripts and profile databases private.
