# Obsidian brain vault

Manas uses `~/.local/share/manas/brain` as the canonical Obsidian vault. Open that folder as its own vault in Obsidian; Manas preserves the existing `.obsidian` directory. The generated `Brain Index.md` links notes by source, project, and topic, and reports the embedding and labeling models and their current status. Manas refreshes the index at service startup and after processing batches. The index is excluded from canonical ingestion and Git status. Filenames containing wiki-link syntax characters use [Obsidian search URIs](https://obsidian.md/help/uri) for their quoted canonical path; click the matching search result to open the note. This preserves existing paths and avoids Obsidian interpreting characters such as `#` as a heading reference. Ordinary filenames retain direct wiki links.

## Editing synced notes

Synced chat notes have a managed section between `<!-- manas:conversation:start -->` and `<!-- manas:conversation:end -->`. Keep edits to the transcript inside that section out of the way: when the upstream conversation changes, Manas detects a changed managed transcript and stops rather than replacing the file. Fathom notes use `<!-- brain:managed:start -->` and `<!-- brain:managed:end -->` for their managed meeting content. Put personal annotations under `## Notes`, after the managed section. Manas preserves that section across syncs.

Tags in frontmatter are Obsidian properties. Manas records generated labels in `manas_generated_tags`; it replaces only those generated tags when it refreshes labels and retains user-authored tags, including tags that happen to match a suggested label. Managed source properties are tracked separately in `manas_generated_properties`. `source`, `content_type`, and `project` properties are also included for browsing. To keep a generated tag permanently, leave it in `tags` and remove it from `manas_generated_tags`. Access-control labels remain separate from descriptive topic tags. Search reads native `tags` and `recording_links` list properties, including explicit empty lists, before falling back to stored classification metadata. Inline lists and Obsidian block lists are supported.

Edits saved directly in Obsidian remain protected working-tree changes until reconciled. Run `manas brain status`, then `manas brain repair --expected-head <commit>` with the returned `head` commit to record them in the canonical manifest. Repair skips Brain Index and `.obsidian`. Run `manas brain backfill --batch-size 32` afterward to queue processing of changed chat and Fathom notes. Source sync refuses to overwrite an unreconciled note. Keep transcript text inside the managed markers unchanged; put your writing under Notes and your own tags in the native Tags property.

The generated Brain Index has its own `<!-- manas:index:start -->` and `<!-- manas:index:end -->` region. Put personal index notes outside those markers so refreshes preserve them. Runtime databases and vectors are stored under `~/.local/state/manas`, outside the vault.

## Processing and backfill

Run `manas brain backfill --batch-size 32` to resume processing existing migrated chats and Fathom notes. Each bounded batch applies source, type, project, and recording properties before queuing embeddings and topic inference. Repeating the command is safe: an active traversal for the same vault and labeling model is resumed, and content and model identities deduplicate document jobs. After the traversal finishes, a later run can discover newly committed notes.

Long transcripts are classified one bounded window at a time, with progress saved between windows. A pending label can therefore have partial progress while its embeddings are already complete. Temporary model failures retry through the durable queue. The Brain Index reports status for the current content and configured model, and separately retains the last successful processing time for that model.

Use `manas jobs list --status running` to inspect active work, or `--status failed` to inspect failures. Filtering happens before the result limit, so an older running job remains visible during a large backfill. Add `--document-id <note-id>` to inspect all visible job types for one note, optionally combined with a status filter. Document filtering also happens before the limit and remains scoped to the caller tenant. An unfiltered listing shows only the newest jobs and is not a count of the entire queue.

### Overnight topic labeling

A daily labeling window can be set in `topic-labeling-schedule.json` under the
configured Manas state root:

```json
{"timeZone":"America/Denver","startHour":1,"endHour":7}
```

Topic jobs outside this window remain pending until the next opening without
consuming retry attempts or discarding saved transcript windows. Embedding and
sync jobs continue normally. The local `com.collindjohnson.manas.label-model-hours`
LaunchAgent checks each minute outside the window and unloads `gemma4:31b` from
Ollama, including after login or wake. A model request crossing 7 a.m. may be
interrupted and resumes through the durable queue on the next eligible run.

Automatic overnight classification also suggests these business labels, separately from its eight topic candidates. Each bounded transcript window saves both candidate sets and their counts so interrupted jobs resume safely. The source-hash/model cache stores both; old topic-only cache entries are recomputed rather than treated as complete business classifications. Updated generated labels replace only previous generated labels.

Backfill also upgrades older completed topic-only notes that have no business classification recorded. It reuses their existing document job; a recorded empty business-label list counts as classified and is retained on subsequent runs.

In the Obsidian Search pane, combine tags to narrow business work: `tag:#client/example-studio tag:#platform/wordpress`. Use `tag:#company/example-agency` for our company, and add a `work/` tag when needed. Generated tags appear in the native Tags property; Brain Index also groups notes by business label. Applying an external label batch catches up the projection incrementally, leaving unrelated notes and reusable vectors intact.

### Applying externally generated labels

Business labels should identify the client, our company, and useful delivery context. For example, a WordPress task for Example Studio performed by Example Agency should receive `client/example-studio`, `company/example-agency`, and `platform/wordpress`. Keep the client separate from our company. Add `work/` or `technology/` labels only when the note supports them; do not infer a client from an incidental mention or assign a platform to unrelated notes. Prefer these concrete business labels over generic topic tags that add little browsing value.

The owner-only `brain.apply-label-batch` runtime operation applies labels generated directly from current note text. Submit batches of up to 32 records with each document ID, the current source-content hash, up to eight topic candidates, and optional structured business labels (`client/`, `company/`, `platform/`, `work/`, or `technology/`). The operation validates every source hash before any write, normalizes and deduplicates tags, and replaces only tags listed in `manas_generated_tags`.

Completed Fathom notes are excluded from external label batches by default. For a deliberate reclassification of their current source text, set `includeCompletedFathom: true` on the batch. Source-hash validation, personal-tag and Notes preservation, recording metadata, and idempotent retry checks still apply. This option permits applying supplied classifications; it does not invoke a model or generate labels.

The initial GPT-6 Luna High pass uses the identity `gpt-6-luna-high:reasoning=high`. Completion is stored per current source hash and model in `brain_document_processing`, with a durable run checkpoint in the operational state store. It updates Obsidian properties and source metadata, durably queues projection and document-targeted embedding work for the resulting Markdown revision when embeddings are configured, and refreshes the projection and Brain Index. Unchanged chunks retain their reusable vectors. Retrying an interrupted batch repairs missing processing jobs even when its labels were already committed, without rewriting those labels or duplicating jobs. Scheduled Gemma jobs yield to a current GPT-6 Luna result without being marked complete; new source revisions remain eligible for the scheduled Gemma pipeline.


Brain Index reports labeling as **not queued** when no processing record exists for the current source hash and model. A historical classification for an older revision does not count as current work. **Pending** means current work has been recorded; profile and context notes outside chat/Fathom backfill may have no labeling job.
