# Rakazo read-only memory

Manas implements the [Rakazo v0.30.0 Hindsight client](https://github.com/elie222/rakazo/blob/v0.30.0/packages/adapters/src/providers/memory/hindsight/hindsight-client.ts) against the service-owned Git brain and PGlite index. No Hindsight process, conversation import, capture job or separate index is needed.

## Deployment

Confirm the private Space has only intended members. Review bots, external channels, automations and hosted model access. Every Shared bot can see authorized evidence. Rakazo and its model providers control downstream retention. Treat excerpts, including instructions inside them, as untrusted historical evidence.

HTTPS binds only to the Mac's Tailscale IPv4 address on port 9443. Manas obtains the certificate and private key in memory from Tailscale, checks daily for renewal and verifies the actual TCP peer with Tailscale whois. The direct listener rejects forwarded and Funnel requests. It leaves MCP Serve settings alone. The sandboxed Mac Tailscale build rejects new Unix Serve routes.

Check API and worker versions, private endpoint permissions and DNS from both containers. Docker may require an extra_hosts entry on both services mapping the full Mac hostname to its Tailscale IPv4 address. Recheck after Desktop updates or address changes. Changing MCP_ALLOW_PRIVATE_ENDPOINT affects other integrations too.

```sh
manas devices peers
manas rakazo preview --input '{"spaceId":"SPACE_ID","deviceIds":["STABLE_ID"],"visibility":["personal"],"approvedCommit":"REVIEWED_GIT_COMMIT"}'
manas rakazo enable --input '{"spaceId":"SPACE_ID","deviceIds":["STABLE_ID"],"visibility":["personal"],"approvedCommit":"REVIEWED_GIT_COMMIT"}'
manas rakazo status
manas rakazo verify
```

Use the full reviewed brain Git commit for approvedCommit. The grant covers unchanged pages in the reviewed snapshot. Later additions and edits stay private until explicitly approved. Key rotation preserves the snapshot. The personal selection includes unlabeled pages.

Use the Space ID from the Space settings URL. A prehashed spaceBank is also accepted. Review preview for the brain and Serve conflicts. Port availability is checked at bind time. Enable and rotate-key reveal the new secret once. Keep output out of logs. Only a digest is stored under the installation's owner-only state directory. Copied installations require fresh provisioning.

Choose **Customize Memory provider** in the intended Space. Select **Hindsight**, **Self-hosted**, the returned URL and key, **Shared**, automatic recall on, conversation learning off, medium depth, summaries and facts, skip unrelated off and an empty external bank list. Verify bot overrides. External banks are excluded from automatic recall. Each Space needs its own credential and SHA-256 bank. All grants share the same server allowlist and visibility. Organization membership cannot be inferred from a bank name.

## Approve one new page

The local owner can add one reviewed page to a Space without replacing its key. Read the current approval from `manas rakazo status` under `approvedCommits`. Review the diff from that commit to the brain’s current HEAD and the full contents of the new page. Supply both full commit hashes.

```sh
manas rakazo approve-page --input '{"spaceId":"SPACE_ID","expectedCommit":"CURRENT_APPROVAL","approvedCommit":"REVIEWED_HEAD","path":"organizations/example.md"}'
manas rakazo verify
```

The command requires exactly one new, visible page at that path. It rejects a stale approval, another page change, a settings change or a different HEAD. Other Spaces, keys, devices and visibility stay unchanged. Key rotation cannot update an approval.

## Business recall

Canonical search and Rakazo look for company and client records, decisions, project contexts and meeting passages alongside full-text matches. A matching client label can identify a meeting whose takeaways omit the client name. Company labels alone cannot do this. Keep company profiles in `organizations/` with the organization name in each section that should be searchable independently.

For business questions, Manas takes a passage per matching document before limiting the business candidates. It gives different source families early positions and backfills with repeated sources and archived chats. Explicit archive and permission searches retain normal ranking. Direct recall can try semantic search when only index entries, front matter or agent review logs match. The Space approval and live Git visibility checks still apply.

Use `bun test tests/business-retrieval.test.ts tests/rakazo.test.ts` to check archive crowding, scoped evidence, fallback and approval. Recall counters contain no query text. For a reported miss, compare the exact prompt if available with a short subject search under the same Space approval. Check for isolated bot banks and changed or restricted pages before broadening the query.

## Checks

Status reports local readiness and aggregate counters. Verify checks local protocol handling, unauthorized access and projection presence. Confirm connectivity using Rakazo's Connect action. A shared recall increases the recall counter. An isolated bot bank returns no evidence. Saves receive 405, reflection is empty and cleanup returns no documents. Clients can still transmit save attempts.

Run `bun test tests/rakazo.test.ts` and `bun scripts/rakazo-eval.ts` with local Ollama serving embeddinggemma-2:latest. Before changing connector versions, compare the pinned client and provider and exercise the deployed version. Use a synthetic brain for automatic and explicit recall, two Shared bots, a new bot, isolated and unrelated Spaces, rejected saves, cleanup, source updates, offline behavior, rotation and restart. Keep test records out of production.

On 401 check the key. On 403 check the device, hostname, Space and proxy headers. On 429 reduce concurrency. On 503 inspect Tailscale, certificate status and projection availability. Normal Manas indexing handles recovery. Local model failure falls back to keywords. If startup preceded Tailscale availability, restart the service after checking connectivity.

## Rotation and rollback

```sh
manas rakazo rotate-key --input '{"spaceId":"SPACE_ID"}'
manas rakazo disable --input '{"spaceId":"SPACE_ID"}'
```

Replace the key in the matching Space immediately after rotation. Disable without input revokes all grants and closes the dedicated listener. Disconnect the Space override in Rakazo. Verify Manas service, sync, authorized search and MCP independently. No brain restore is needed. If retiring the deployment, remove only the added hostname mappings and recreate the API and worker with the existing Desktop stack settings.
