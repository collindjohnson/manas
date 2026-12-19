# Backup and restore

Use an offline backup to capture the canonical Git brain and its PGLite operational store together. Stop the running service first. An installed persistent service can be unloaded with `manas service uninstall --config <path>`; this preserves the brain and state. Reinstall it after backup. Exclusive runtime, store, and repository fences prevent Manas writers from changing either source during the copy. Avoid editing the Git checkout with other tools during backup.

```sh
manas backup create --config /absolute/config.json --repo /absolute/brain --store /absolute/runtime --to /absolute/new-backup
manas backup verify --from /absolute/new-backup
manas backup restore --from /absolute/new-backup --to /absolute/new-installation
```

The destination parent must exist, and restoration must be outside the backup and original sources. Creation and restoration require a new destination and never overwrite or delete an existing directory. Canonical selection supplies the source paths when available. The shared operation catalog exposes owner-only, local operations `backup.create`, `backup.verify`, and `backup.restore`; creating a backup through a running service returns a store ownership error because this flow is offline.

Backups include all regular Git checkout files, Git history, uncommitted user edits, and the complete operational database: jobs, cursors, retry ledgers, feedback, and receipts. File hashes, sizes, directories, canonical IDs, and commit are recorded in `manifest.json`. Source inventories are compared again after copying. Files and directories are flushed before the completion manifest is published. A missing or invalid manifest means the backup is incomplete. A failed or interrupted attempt leaves its directory available for inspection; retry into a new destination. Verification checks integrity, not cryptographic authenticity.

The repository must be a standalone checkout with self-contained Git objects. Symlinks, special files, external Git alternates, explicit Git worktree redirection, Git environment overrides, more than 100,000 inventory entries, and individual files over 256 MiB (1 GiB for PostgreSQL relation segments under operational/base) are rejected. Creation has a four-minute consistency budget and aborts before publishing a completed manifest when that budget is exceeded. Use a fast local destination.

External credentials and installation settings are excluded: macOS Keychain contents, the service owner token, agent configuration and grants, provider API keys in the Manas configuration, and launchd receipts are outside the copied roots. The brain and operational database may contain private source content and access-token hashes; protect the backup accordingly. Legacy archives and migration receipts outside the canonical repository and selected store are retained in place and should be backed up separately when rollback to that archive is required.

Restoration verifies the backup before creating the destination, preserves canonical document and repository IDs, reopens the operational store, and rebuilds retrieval projections from Git. It writes `config.json`, `state/canonical-runtime.json`, and a final `restore-receipt.json`. Operational history, connector cursors, feedback, and execution receipts survive. Withdrawn memories remain suppressed after rebuild, while explicit owner Git history remains available.

Restored access tokens, OAuth sessions and clients are revoked. Sources and schedules are disabled; pending and running jobs are retained as cancelled records with a review reason. Reconfigure local models, reconnect Google accounts, review source boundaries and revisions, reinstall agent integrations, and explicitly retry reviewed work or enable scheduling. The restore does not activate clients or install a background service. Start the restored installation with:

```sh
manas service start --config /absolute/new-installation/config.json --repo /absolute/new-installation/brain --store /absolute/new-installation/operational
```

A completed restore receipt is the success marker. An interrupted restore leaves an incomplete installation for inspection and does not alter its backup or any existing installation. Retry into a new directory.

## Removing duplicate vectors

Use the offline source-tree tool with Bun for the local tenant. Keep the original backup intact. Allow space for the backup, test copies, restored installations, transaction logs and compaction. Keep the legacy SQLite archive separate.

1. Create, verify and restore a Git and PGlite backup as described above. Use a second, independent copy of the `operational` directory from the backup as the trial store. Never use hard links to backup files.
2. Run the trial and compare its per-model counts, vector digest, model state and sample cosine searches with the restored installation. Inspect the reported counts for missing or conflicting values. The tool stops on conflicts during cleanup. A completed batch can be retried safely.
3. Back up the cleaned trial with a copy of the corresponding Git repository. Restore that second backup separately. Compare the two restores, verify citations against Git and test model rollback on disposable data. Stop on any difference.
4. With the service stopped, pass the explicit original store path to apply. The tool rechecks backup integrity, the restore receipt, Git identity, model evidence, available space and exact matches. It clears at most 2,048 redundant values per transaction, repeats the scan, compacts the chunk table and verifies the remaining vectors. Restart the service and check search and worker status.

```sh
bun scripts/vector-maintenance.ts trial "$backup" "$trialStore"
bun scripts/vector-maintenance.ts compare "$backup" "$trialStore" "$firstRestore"
bun scripts/vector-maintenance.ts compare "$cleanBackup" "$firstRestore/operational" "$secondRestore"
bun scripts/vector-maintenance.ts apply "$backup" "$trialStore" "$firstRestore" "$originalStore"
```

The commands assume the copies and restores from the corresponding steps already exist. Trial and comparison open writable, offline copies. Preserve the original backup until recovery is no longer needed. To recover, restore into a new installation and follow the credential and client setup steps above.

The reported payload counts only float values. Relation size includes indexes and other overhead. Measure the whole operational directory separately because transaction logs and other tables can offset savings. Backups consume additional space.

For troubleshooting maintenance timing, start Manas with `MANAS_MAINTENANCE_TIMINGS=1` to emit elapsed milliseconds and completion outcomes for service shutdown, ownership acquisition, backup copying, database restoration, indexing and restart. The timing lines contain fixed stage names and exclude paths, credentials, backup contents and task identities.
