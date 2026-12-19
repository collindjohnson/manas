# Daily integrations

Use one private Manas brain for multiple accounts and clients. Each selection belongs to one verified account and client. Run these commands on the Mac that owns the brain. The commands use the authenticated local service and native provider APIs. They do not use Codex connections or web chat browser profiles.

## Start with one resource

Check `manas service status`. The service must be running the same version as the CLI. For a source checkout, substitute `bun run src/cli.ts` for `manas`. Use the same global `--config` path as the service. Keep the service running for unattended work.

Run `manas integrations drive setup` or replace `drive` with another provider from the table. Enter a connection alias, authorize the account, review discovery and choose one exact ID. Assign a client and a unique source alias. Review the sample count, date window and any skips. Answer `y` to queue the initial import and request daily sync. Cancelling at the final prompt leaves the connection and selection available for review without queuing a new job. An existing schedule remains unchanged.

The equivalent individual commands for a Drive folder are shown below. Replace the sample ID and aliases with your own.

```sh
manas integrations drive connect --name google-work
manas integrations drive discover --connection google-work
manas integrations drive select --connection google-work --folder FOLDER_ID --client acme --as acme-docs
manas integrations drive sync --source acme-docs --dry-run
manas integrations drive sync --source acme-docs
manas integrations drive schedule --source acme-docs --daily
manas integrations drive status --source acme-docs --json
manas integrations drive schedule --source acme-docs --off
manas integrations drive disconnect --connection google-work
```

Repeat discovery and selection for another client on the same connection. Use another connection name for another account. Aliases allow letters, digits, dots, hyphens and underscores, up to 80 characters. A resource cannot be reassigned by reusing an alias. Scheduled work refreshes available resource names and IDs once per account every 24 hours. Check status for unselected candidates or run discovery to refresh immediately. Only selected resources are imported. The preview reads a batch in memory and writes no documents. It does not prove complete historical coverage.

## Credentials and selection

Enter credentials only at the hidden terminal prompt or through the file chooser and browser. Manas stores them in macOS Keychain. Do not paste them into command arguments, config files, logs or issue reports. Provider permissions can be broader than the selected resources. Grant the narrowest read access available.

| Provider | Authorize | Selection flag | Imported evidence |
|---|---|---|---|
| `drive` | Enable Drive API and grant `drive.readonly` | `--folder ID` or `--drive ID` | Current Docs, Sheets, Slides and PDF text under the selected root. Shortcuts are excluded. |
| `ga4` | Enable Google Analytics Admin and Data APIs and grant `analytics.readonly` | `--property NUMERIC_ID` | Property-local daily sessions, active users and key events. Channel and landing page breakdowns are separate. |
| `notion` | Share roots with a workspace internal integration with Read content | `--page ID_OR_URL` or `--database ID` | Nested pages, supported blocks, selected properties and data source entries. Discovery may omit shared pages. |
| `asana` | Personal access token for a user with workspace, task, project and story access | `--project GID` | Tasks, subtasks, due dates and comments. Same-client project memberships share a task identity. |
| `linear` | Read-only personal API key for the selected workspace | `--team ID` or `--project ID` | Issues, status, assignees and comments, including archived issues where available. |
| `github` | GitHub App with read access to metadata, issues and pull requests. Supply app and installation IDs and choose the private key file. | `--repo NUMERIC_ID` | Issues, pull requests, discussions, reviews and merge commits. Code, patches and workflow logs are excluded. |
| `vercel` | Team access token and team ID | `--project ID` | Deployments, status, environment, branch and commit where available. Build logs and configuration values are excluded. |
| `sentry` | Internal integration with organization and event read permissions. Enter organization slug and region `global`, `us` or `de`. | `--project ID` with optional `--environment NAME` | Error groups, sanitized exception class, status, counts, release and dates. No individual events or request payloads. |
| `gsc` | Enable Search Console API and grant `webmasters.readonly` | `--site EXACT_SITE` | Pacific-time web search totals and top pages and queries. Preserve URL prefix scheme and trailing slash or use the exact `sc-domain:` identifier. |
| `stripe` | Restricted key with account, balance and balance transaction read access | `--account acct_EXAMPLE --live` | UTC daily balance activity by reporting category and currency. Explicit live confirmation is required. Test keys are for isolated verification. |

Google setup uses a Desktop OAuth client JSON file and browser consent for one service at a time. Use the same verified email to authorize additional services. Grants are stored separately, so disconnecting Drive does not remove existing Gmail, Calendar or Contacts credentials. A Google app in external testing may have short-lived offline access. Check consent configuration before relying on unattended refresh.

## History and corrections

Documents and open work have no age cutoff. Initial completed work, deployment and error history starts 90 days back, subject to provider retention and visibility. New files and tasks within approved selections arrive on a later scan. An inventory can take many worker batches. Drive captures a change token before listing files and checks for changes after inventory. Changes can trigger a complete scoped rescan. Exports and PDF extraction are bounded. Manas uses PDFKit on macOS. Scanned or complex PDFs may have little or no extractable text. OCR is outside this workflow.

Reports start 13 complete months before the current month and include current data where available. The worker revisits recent dates and catches up after downtime. To reconcile older dates after a successful baseline, use an inclusive date range.

```sh
manas integrations stripe sync --source acme-balance --from 2026-01-01 --to 2026-01-31 --dry-run
manas integrations stripe sync --source acme-balance --from 2026-01-01 --to 2026-01-31
```

For GA4, use the same date flags with `--dry-run` to query distinct active users across the whole period. A corrected day replaces its prior summary. Keep currencies and transaction categories separate. Stripe payouts are transfers and should not be counted as additional revenue. Do not sum GA4 daily distinct users or Search Console positions and percentages. Top rows may omit low-volume queries. Missing dates indicate gaps, never zero traffic.

## Operations and recovery

- Check `status --json` for the verified account, selections, latest job, requested schedule, coverage, errors, next run and projection readiness. Coverage dates track the earliest and latest observations across scans. Counts refer to the current or most recent scan. Check gaps before assuming continuous coverage. Search projection and optional local embedding and labeling jobs can finish later than sync.
- A requested schedule waits for a successful baseline. Due work coalesces after downtime. Each selection has an independent checkpoint. An interrupted write replays its normalized batch. Stripe only journals a day after all its transaction pages have been aggregated.
- For rate limits or temporary failures, allow the worker to retry. For authorization failures, reconnect with the original alias and account. Run a manual sync and explicitly re-enable the schedule after repairing a paused selection.
- `schedule --off` pauses a selection. Disconnect lists affected sources and prompts for the connection name. It cancels jobs and archives records for that connection. Revoke access at the provider separately if desired.
- Confirmed removal retires evidence from active retrieval. A partial inventory alone cannot retire unseen records. Overlapping same-client selections keep a shared item until its last membership ends. Archived files and Git history remain readable to anyone with filesystem access.
- Search by client alias and inspect source links. Clients scoped by access labels need the matching `client:ALIAS` label. The local owner can see all clients.

## Verification

Run `bun test tests/integration-*.test.ts` and `bun run typecheck`. Fixtures use synthetic credentials, controlled dates and temporary repositories. Live account eligibility, macOS Keychain prompts, provider retention, quota behavior and provider-side report comparisons require an authorized pilot. Before relying on a selection, compare the baseline with the original provider, observe two scheduled runs, inspect links and verify that pausing or revoking one selection leaves unrelated clients current.
