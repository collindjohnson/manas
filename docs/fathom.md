# Fathom sync

Manas connects with a personal Fathom API key. The key is entered without terminal echo and stored in macOS Keychain; it is not placed in the command line, SQL, repository, or job payload. All API calls use Fathom's `X-Api-Key` header.

The configured Manas service should be running when connecting. If it is stopped, provide both the canonical brain and runtime store paths:

```sh
manas fathom connect
manas fathom connect --repo <brain-directory> --store <runtime-store-directory>
manas fathom status
manas fathom sync --dry-run
manas fathom sync
```

Connect validates the key against the meetings endpoint, queues the initial history scan, and registers a daily schedule in the local job runtime. Sync follows every page from the beginning during a completed reconciliation; interrupted scans resume from an owner-only archive checkpoint. A lock prevents simultaneous Fathom scans. Transient API errors and rate limits retry through the durable job queue. Each completed source pass queues projection, followed by local embedding work when an embedding provider is configured. Otherwise, keyword search remains available.

Every call is keyed by its stable numeric recording ID. Raw meeting and transcript JSON is stored in the Fathom archive under source and recording ID directories; canonical pages are written under `meetings/fathom/`. Managed content includes available summary and action items plus the speaker-attributed, timestamped transcript. The sync updates the managed section and preserves personal notes. A complete unchanged page is left alone, so it does not create a new Git commit. Meetings with delayed transcripts remain eligible on later daily reconciliations.

Recording downloads are separate jobs and default to off. Enable or disable them with:

```sh
manas fathom recordings enable
manas fathom recordings disable
```

When enabled, sync queues a separate download for each recording that is not already archived. Manas polls Fathom until the download is ready, streams the video and/or audio asset to an owner-only temporary file, then atomically renames it. Completed local files are linked from the meeting page. Signed URLs are used only in memory; expired URLs cause a fresh download request. A recording permission failure is reported on its download job and does not remove the transcript.

`manas fathom status` reports connection, schedule, last sync metrics, checkpoint state, download job counts, recording-download preference, and embedding configuration. `manas fathom disconnect` cancels queued sync and download jobs, disables future schedules, and removes the Keychain credential. Imported meeting pages and local media stay in place.

The API endpoints used are documented by Fathom: [list meetings](https://developers.fathom.ai/api-reference/meetings/list-meetings), [get transcript](https://developers.fathom.ai/api-reference/recordings/get-transcript), [request a download](https://developers.fathom.ai/api-reference/recordings/request-a-download), and [get download status](https://developers.fathom.ai/api-reference/recordings/get-download-status).
