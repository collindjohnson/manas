# Operator guide

1. Run the full verification gate before a release or migration.
2. Inspect metadata-only health output.
3. Treat a degraded semantic provider as a read-mode condition; lexical retrieval remains local.
4. Rebuild projections from an immutable Git commit after repairing the repository.
5. Record the incident, commit, schema version, tenant/brain scope, and recovery receipt.


## Local runtime service

Start the shared runtime with `manas --config <config.json> service start --repo <git-brain> --store <state-directory>`. The process stays in the foreground. Keep the store and configuration state directory outside the Git brain. Use `service status` to inspect the running brain and `service stop` for a graceful shutdown.

The service owns PGLite, runs scheduled and queued work, and serves authenticated operations over an owner-only Unix socket. Its owner token lives at `<stateRoot>/service/owner.token` with mode 0600. The socket lives in a short, installation-specific owner-only directory under `/tmp` to fit macOS socket path limits. Do not share the owner token with MCP clients; HTTP MCP keeps its separate client token and scope checks.

Catalog commands and stdio/HTTP MCP connect to the service when available. Explicit repository selections must resolve to its canonical brain. When the service is stopped, standalone catalog and MCP runtimes use the configured engine and acquire the same store ownership lock. An occupied store returns `store_owned` with a suggested fix. A failed operation is never retried automatically as a standalone write.

Every persistent PGLite open holds an exclusive SQLite transaction in `.manas-owner.sqlite` inside the store directory. The kernel releases ownership after process death. Leave that permanent file in place; removing it while any runtime is alive could break mutual exclusion. It contains ownership bookkeeping, not canonical knowledge.

## Local database storage

The local worker checks for maintenance one minute after startup and hourly thereafter. Once 24 hours have passed since the last successful run, it runs ordinary `VACUUM (ANALYZE)` on high-churn tables. It yields the store between tables. The latest sample is saved in `brain_operational_state` under `local_storage_maintenance`.

Look for `Manas database storage` in the service log. It reports database bytes, the largest tables including indexes and overflow data, and changes since the last sample. The runtime directory also contains WAL and cluster files. A table growing by at least 512 MiB between samples triggers `Manas rapid table growth`. Check `Manas unusually large embedding restore` warnings against the number and size of changed documents.

Ordinary vacuum makes space reusable. If the runtime needs to shrink on disk, stop all writers, verify an offline backup of both the Git repository and the store, and test targeted `VACUUM (FULL, ANALYZE)` on a separate copy. Compare row counts, model coverage, retrieval and Git citation checks before switching. Retain a rollback copy. Never remove individual PostgreSQL data files by hand.

### Temporary database files

At local service startup, before accepting requests or starting workers, Manas checks for abandoned PostgreSQL 18 temporary relations while holding the store ownership lock. It skips recovery, prepared transactions, other clients and live temporary tables. Only unreferenced PGlite backend 0 files in the active database with expected names, ownership and page headers qualify. It leaves links, unfamiliar files and backup directories alone.

Manas closes the database, stages eligible files in place, then reopens and rechecks the database identity and catalog before removing the staged files. If verification fails it attempts to put the files back. An interrupted cleanup can leave `.manas-pending-` files for the next startup to verify. Leave these files in place. This check never runs on a timer or during imports.

Home → Storage shows the last successful removal time, file count and allocated bytes reclaimed. The service logs the same totals under `Manas temporary file cleanup`. Shared blocks and snapshots can make the change in volume free space smaller.

### Automatic transaction log cleanup

The local PGlite worker checks write-ahead log (WAL) usage after the first minute and then hourly, once the worker has been idle for 30 seconds and no local socket requests are in flight. Restarting Manas starts a fresh observation period. No separate scheduler or service restart is needed for routine cleanup.

Cleanup starts when two consecutive samples show at least 512 MiB and less than 16 MiB of new WAL was written between samples. The worker asks PostgreSQL to checkpoint first. If excess preallocated segments remain, it can request up to eight log switches per hourly pass, with a checkpoint after each. It yields between switches for requests, new work and shutdown. A pass stops if PostgreSQL retains a segment. After a successful reduction, quiet passes can continue toward 128 MiB. This is a target, not a hard limit. Smaller directories stay as they are.

Checks skip recovery, archiving, WAL summarization, replication slots, nonzero WAL retention, a minimum reserve above 128 MiB, unexpected segment sizes and running jobs. The worker leaves PostgreSQL settings unchanged. Look for `Manas WAL inventory` after startup and `Manas WAL maintenance` with before and after bytes and switch counts for each cleanup pass. Use `du -sk <store>/pg_wal` to check allocated KiB. Never delete transaction log files manually.

## Archive migration and canonical selection

Keep the service stopped during migration and selection changes. Preview with `manas migration preview --from <archive> --repo <new-brain>`, then run `migration resume --id <receipt-id>`. Resume is safe after a stopped copy or a commit whose receipt was not saved. Existing target edits cause a stop rather than replacement. The legacy `brain migrate --from <archive> --repo <brain>` command uses the same receipts and adds `migrationId` to its result; pass `--id <migrationId>` with those arguments to resume. An empty initialized brain is allowed, but an existing knowledge manifest is never replaced.

Run `migration shadow --id <receipt-id> --queries '["your recall query","another query"]'` to compare executed lexical retrieval against the copied Git brain. Inspect the saved results and activate explicitly with `migration activate --id <receipt-id> --expected-head <verified-commit>`. If rankings differ, review the differences before adding `--accept-shadow-differences`. Activation verifies original, backup, and target hashes and builds the projection before saving the default read selection.

`migration rollback` returns the default read selection to the retained archive. Source files, backups, migration receipts, and the Git brain remain available. Receipts and the canonical selection live outside the repository under the configured state directory.

Canonical search, document reads, grounded answers, session synchronization, and consumer export imports use the selected brain after explicit cutover. Before cutover, legacy archive paths remain available. See [Canonical synchronization](../canonical-sync.md) for checkpoint and compatibility behavior, [Durable memory](../memory.md) for lifecycle operations, [Agent integration](../agent-integration.md) for ownership and hook trust, [macOS service](../macos-service.md) for installation, and [Owner UI](../owner-ui.md) for administration, and [optional device access](../device-access.md) for selected Tailscale devices.

Catalog retrieval refreshes a stale projection from canonical Git, sharing one catch-up among concurrent readers. Verified search checks the current Git revision and current visibility labels before returning projected evidence. A withdrawn or revised page is suppressed even before the projection worker catches up. This does not erase Git history.

Session adapters use per-record content and metadata fingerprints. The cursor advances after repository writes and projection scheduling succeed. A late session or an edit with an unchanged timestamp is reconciled on the next scan.
