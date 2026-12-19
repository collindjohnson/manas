# Web chat connectors

Web chat connectors import text conversations from a dedicated, signed-in Chrome
profile into the canonical Manas brain. They require the canonical service to be
running and are available only to the unrestricted local owner.

## Connect and sync

```sh
manas connectors connect chatgpt
manas connectors status
manas connectors sync chatgpt --dry-run
manas connectors sync chatgpt --limit 10
manas connectors sync chatgpt --full
manas connectors schedule chatgpt --daily
manas connectors schedule chatgpt --off
manas connectors disconnect chatgpt
```

`connect` opens a provider-specific Chrome profile for interactive sign-in. It
does not import conversations or enable a schedule. `status` verifies the
account and, for Claude, the selected organization. Use `connectors workspace
claude <workspace-id>` to select one of the verified organizations shown by
status.

Use `sync --dry-run` to inspect a small sample, then `sync --limit N` for a
bounded sample import. A limited run remains visibly partial and preserves its
cursor so a later normal sync can resume the backfill. A normal sync finishes
an outstanding backfill before its next reconciliation. `--full` starts a full
history reconciliation. `sync all` returns a structured result for every
non-disconnected connection; unconfigured and explicitly disconnected providers
are listed as skipped. Authentication expiry and browser challenges stop the run without
creating permanent conversation failures; after reconnection, sync retries from
its durable cursor. Daily synchronization is opt-in and uses the canonical
worker. It resumes the latest connection cursor, coalesces missed days into one
run, and starts a full metadata reconciliation every seventh successful
scheduled run.

Disconnect disables the schedule, stops active sync work, closes Chrome, and
removes the managed profile. Imported conversations remain in the brain.

## Browser and data handling

Each provider has its own Chrome user-data profile under the configured
`stateRoot/chat-connectors` directory. The profile is local runtime state and is
not part of portable brain backups. Restored installations must reconnect.
Chrome is launched from an installed macOS application; Manas does not download
a browser. Interactive sign-in uses a visible window. Scheduled reads launch
headless Chrome only when the profile is not already open.

Provider adapters read authenticated history from within the provider origin.
For ChatGPT, the short-lived page session token is used only for same-origin
requests inside that page. Conversation-list responses are reduced to the
metadata needed by Manas before they cross the browser-control connection.
Browser protocol endpoints and session values stay out of operation results.
The reader checks account identity on each run. Imported conversation text and
titles pass through secret redaction before persistence. Source deletion does
not delete the local archive. Oversized or malformed conversations remain
visible as unresolved failures rather than being truncated.

The ChatGPT web reader has passed signed-in account verification, active and
archived pagination, complete transcript retrieval, and Markdown/code checks.
The Claude browser reader remains a candidate until its account/workspace,
pagination, archived-history, and complete-transcript checks pass. Grok web and
Cursor cloud readers remain unimplemented; their local IDE/session connectors
are separate.
