# Manas

Manas turns AI conversations, notes, meetings, and work records into searchable Markdown on your Mac. Search by keyword without a model, or connect a local model for semantic search. A **brain** is a Git repository you own. You can open it in Obsidian, inspect changes in Git, and trace search results back to the source.

[Download v0.2.1](https://github.com/collindjohnson/manas/releases/tag/v0.2.1) · [Start a brain](#start-a-brain) · [Sync local chats](#sync-local-chats) · [Connect sources](#connect-sources) · [Back up and restore](#back-up-and-restore)

## What changed in v0.2.1

This patch improves backup and recovery. Manas keeps the operational database locked until its owner closes it or exits. Concurrent maintenance updates preserve task progress, and closing the task page lets the maintenance process exit. If a restart fails after a successful restore, you can retry the restart without repeating the restore.

Backup manifests, database formats, CLI commands, and public APIs remain compatible with v0.2.0. See the [release notes](https://github.com/collindjohnson/manas/releases/tag/v0.2.1) for details.

## Install on macOS

Download **one ZIP** and [SHA256SUMS](https://github.com/collindjohnson/manas/releases/download/v0.2.1/SHA256SUMS) into an empty folder. The ZIP contains the command-line tool, which runs without Bun. You need Git for the brain and a browser for the management interface.

| Mac | Download |
| --- | --- |
| Apple silicon | [manas-darwin-arm64.zip](https://github.com/collindjohnson/manas/releases/download/v0.2.1/manas-darwin-arm64.zip) |
| Intel | [manas-darwin-x64.zip](https://github.com/collindjohnson/manas/releases/download/v0.2.1/manas-darwin-x64.zip) |

Open Terminal in that folder. For Intel, change `arm64` to `x64` on the first line. The manifest lists both ZIPs, so check only the one you downloaded.

```sh
archive=manas-darwin-arm64.zip
awk -v file="$archive" '$2 == file' SHA256SUMS | shasum -a 256 -c - &&
  unzip "$archive" &&
  codesign --verify --strict --verbose=2 ./manas
```

Stop if the checksum or signature check fails. The builds are ad-hoc signed and have GitHub build provenance. Apple has not notarized them. If macOS blocks a verified download, review the warning before allowing it in Privacy & Security.

```sh
./manas install
export PATH="$HOME/.local/bin:$PATH"
manas --version
```

Expect `0.2.1`. The installer creates or upgrades `~/.local/bin/manas`. Add the `export` line to your shell profile if a new terminal cannot find it. When upgrading, restart the service so it runs the same version as the CLI.

## Start a brain

For a fresh installation, choose a new folder for the Git repository and a separate folder for the PGlite database. The database holds the search index, jobs, and sync progress. Keep it outside the Git repository.

```sh
brain="$HOME/.local/share/manas/brain"
store="$HOME/.local/state/manas/runtime"
manas brain init --repo "$brain"
manas remember --repo "$brain" --store "$store" \
  --input '{"text":"Maya owns the Juniper project.","provenance":{"sourceType":"user"},"idempotencyKey":"juniper-owner"}'
manas recall --repo "$brain" --store "$store" --input '{"query":"Juniper"}'
```

The result should include “Maya owns the Juniper project.” You can also open the brain folder as an [Obsidian vault](docs/brain-vault.md).

### Open the browser interface

In the same terminal, start the foreground service. Leave it running while you use the interface or scheduled integrations.

```sh
manas service start --repo "$brain" --store "$store"
```

In another terminal, check the service and open the [owner interface](docs/owner-ui.md). If you use a new terminal for later examples, set `brain` and `store` there too.

```sh
manas service status
manas ui open
```

Use the interface to search and correct memories, review sources, monitor jobs, and inspect storage. The sign-in link is private, works once, and expires after 60 seconds. Use `manas service stop` to stop a foreground service. For automatic startup at login, see [macOS service installation](docs/macos-service.md).

## Sync local chats

Chat sync can run independently of a brain. By default, `setup` writes Markdown to `~/.local/share/manas/archive`. Creating a brain or starting its service does **not** redirect chat sync. To move an archive into Git, follow the [migration and activation guide](docs/runbooks/operator.md#archive-migration-and-canonical-selection). After activation, [sync and export imports](docs/canonical-sync.md) write to the selected brain.

Detect local Claude Code, Codex, Pi, Cursor, and Grok sessions, then preview the first sync.

```sh
manas setup --detect-only --json
manas setup --preview --no-schedule --json
```

Review the destination, source counts, and proposed changes. To use a different folder, pass the same `--archive "/absolute/path"` to both preview and setup.

**Already have a custom configuration?** Save a copy first. `setup --yes` rewrites the file with setup paths and can remove custom provider settings.

Once you approve the preview, run a manual sync and search the archive.

```sh
manas setup --yes --no-schedule --json
manas index
manas search "what did we decide?" --keyword-only
```

For daily chat sync on macOS, omit `--no-schedule` from the preview and the approved sync. This scheduler is separate from the brain service. Use `manas sync --dry-run` to preview later updates, `manas sync` to apply them, and `manas sync-status` to check progress. An agent can follow the [setup skill](skills/setup-manas/SKILL.md) to preview changes and ask for approval.

## Connect sources

| Source | How to bring it into Manas |
| --- | --- |
| ChatGPT and Claude exports | Use `manas import chatgpt "/path/to/export.zip"` or `manas import claude "/path/to/export.json"`. Both accept ZIP or JSON. |
| ChatGPT web history | The [owner-only connector](docs/chat-connectors.md) uses a dedicated Chrome profile on macOS and the running service. Daily sync is optional. Use exports for Claude while its browser reader awaits verification. |
| Google Drive, Notion, Asana, Linear, GitHub, Vercel, Sentry, GA4, Search Console, Stripe | [Daily integrations](docs/daily-integrations.md) let you select resources per account and client, preview a sample, and schedule each selection independently. |
| Gmail, Google Calendar, Google Contacts | [Read-only Google ingestion](docs/google-ingestion.md) supports account and source selection. |
| Fathom | [Sync meeting transcripts](docs/fathom.md) and optionally download recordings. |
| Local files | Use `manas brain sources-sync --repo "$brain" --source-path "/path/to/notes"` for Markdown and text. The `brain import` command supports EML, MBOX, ICS, and meeting files. |

For example, with the service running, use `manas integrations drive setup` to authorize an account, choose a folder or shared drive, and review the sample before queuing the first import and daily sync. Only selected resources are imported. The daily integrations were tested with fixtures. Verify the first results against your live account.

## Search and privacy

Manas checks `--config` first, then `MANAS_CONFIG_FILE`, then `~/.config/manas/config.json`. Without a configuration file, it uses built-in defaults. Use the same configuration for the CLI and service. `MANAS_STATE` selects the state directory and `MANAS_BRAIN_REPOSITORY` supplies a repository path when you omit `--repo` on brain commands. Store configuration, credentials, and runtime files outside the brain.

Keyword search works without a model. For semantic search, merge the following example into your configuration if you have a local Ollama server with `nomic-embed-text` installed. Preserve existing paths and provider settings.

```json
{
  "providers": {
    "embedding": {
      "endpoint": "http://127.0.0.1:11434/v1/embeddings",
      "model": "nomic-embed-text",
      "dimensions": 768,
      "privacy": "local"
    }
  }
}
```

Restart the service after changing providers. For the Git brain above, use the same repository and store for indexing and search.

```sh
manas brain index --repo "$brain" --store "$store"
manas brain embed --repo "$brain" --store "$store"
manas brain search --repo "$brain" --store "$store" --query "project owner" --semantic
```

For a standalone chat archive, run `manas index` after changing models, then `manas search "project owner" --semantic-only`. Use `--explain` to inspect ranking. Manas uses local inference endpoints. Legacy ZeroEntropy settings do not enable a hosted fallback. Connected sources still contact their providers. Protect the brain, its Git history, and backups as private data.

## Agents and MCP

Preview the [Codex or Claude Code integration](docs/agent-integration.md) before installing skills, hooks, and MCP access. Capture is opt-in. Codex also requires you to review and trust hooks in `/hooks`.

```sh
manas --config /absolute/path/manas.json agents preview codex
```

Replace the path with your configuration file and use `claude-code` for Claude Code. `manas serve` starts MCP over stdio. For HTTP, set `MANAS_MCP_TOKEN` to a private random token of at least 16 characters, restrict `MANAS_MCP_SCOPES` to the access required, and use `manas serve --http-port 29432`. See [device access](docs/device-access.md) before enabling remote clients.

## Back up and restore

Stop the foreground service first. For a login service, follow the [unload and reinstall steps](docs/macos-service.md) so it stays stopped. Use the paths from [Start a brain](#start-a-brain) and a new destination for each backup.

```sh
manas backup create --repo "$brain" --store "$store" --to "$HOME/manas-backup"
manas backup verify --from "$HOME/manas-backup"
```

A backup includes the Git history, working files, and operational database. If your chat archive lives outside the brain, include it in your own backups. To test recovery, restore into a new directory.

```sh
manas backup restore --from "$HOME/manas-backup" --to "$HOME/manas-restored"
```

Check for `restore-receipt.json` in the restored directory. Restored sessions and access tokens are revoked. Reconnect sources, review jobs, and enable schedules explicitly. The [backup and restore guide](docs/backup-restore.md) covers restarting the restored installation and troubleshooting with `MANAS_MAINTENANCE_TIMINGS=1`.

## Scheduler repair and uninstall

- To repair the daily chat scheduler, check the configured archive and run `manas setup --repair --yes --json` from the installed binary.
- Existing `chat-history-sync` jobs remain in place by default. Add `--retire-legacy` to an approved setup only when ready to retire the old job. Keep the timestamped backup of its plist and manifest for rollback.
- Before removing `~/.local/bin/manas`, unload any daily chat job and [uninstall the login service](docs/macos-service.md) if installed. Keep the archive, brain, and state until you have verified your backups.

## More guides

- [Maintained answers and feedback](docs/maintained-answers.md) and [meetings, commitments, and reminders](docs/meeting-preparation.md)
- [Entities and relationships](docs/relationships.md), [identity review](docs/entity-review.md), and [maintenance proposals](docs/maintenance.md)
- [Queued agent tasks](docs/agent-execution.md) and [operator runbooks](docs/runbooks/README.md)

## Development

From a source checkout, use Bun 1.3.14 to match CI. Use `bun run src/cli.ts` in place of `manas` for manual commands. Self-installation, scheduler repair, and scheduled chat sync require a release binary.

```sh
bun install --frozen-lockfile
bun run src/cli.ts --version
bun run src/cli.ts setup --detect-only --json
```

Run `bun run full-verification` with Docker available for the PostgreSQL and pgvector checks. Run `bun run evaluation:check` separately for [retrieval regression tests](docs/retrieval-evaluation.md).

To build both macOS binaries locally from the v0.2.1 checkout, run the following commands.

```sh
MANAS_RELEASE_TAG=v0.2.1 bun run build:release
(cd dist && shasum -a 256 -c SHA256SUMS)
```

The local build checksums cover raw binaries. The [release workflow](.github/workflows/release.yml) verifies the matching version tag, signs and tests each native binary, and publishes checksums for the packaged ZIPs.

## License

[MIT](LICENSE) © 2026 Collin Johnson.
