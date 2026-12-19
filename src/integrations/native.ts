import { stripeReader } from "./stripe";
import { vercelReader, sentryReader } from "./engineering";
import { notionReader } from "./notion";
import { githubReader, asanaReader, linearReader } from "./work";
import { gaPeriodUsers, analyticsReader, searchConsoleReader } from "./reports";
import { driveReader } from "./drive";
import type { NativeProviders } from "../brain/integration-management";
import { keychain, type Vault, type Credential } from "./credentials";
import { session, verify } from "./auth";
import { discoverResources } from "./discover";
import {
  type Batch,
  type Checkpoint,
  type Selection,
  type Provider,
} from "./types";
import { HttpFailure, segment, type Api, type Fetcher } from "./api";
import { IntegrationError } from "./types";

export type ProviderReader = (
  api: Api,
  c: Credential,
  s: Selection,
  cp: Checkpoint,
) => Promise<Batch>;
const readers: Record<Provider, ProviderReader> = {
  drive: driveReader,
  stripe: stripeReader,
  vercel: vercelReader,
  sentry: sentryReader,
  notion: notionReader,
  asana: asanaReader,
  linear: linearReader,
  github: githubReader,
  ga4: analyticsReader,
  gsc: searchConsoleReader,
};
export function nativeProviders(
  vault: Vault = keychain,
  f: Fetcher = fetch,
): NativeProviders {
  async function assertAccess(s: Selection) {
    const { api, credential } = await session(
      vault,
      s.provider,
      s.connection_id,
      s.account_id,
      f,
    );
    const { kind, id } = s.resource;
    // Root GETs or complete authorized inventories only. A failed list or
    // unavailable API is never equivalent to a confirmed removal.
    if (
      s.provider === "drive" ||
      s.provider === "notion" ||
      s.provider === "asana" ||
      s.provider === "vercel"
    ) {
      try {
        const meta =
          s.provider === "drive"
            ? await api.json("/drive/v3/files/" + segment(id), {
                supportsAllDrives: "true",
                fields: "id,trashed",
              })
            : s.provider === "notion"
              ? await api.json(
                  "/v1/" +
                    (kind === "page" ? "pages/" : "databases/") +
                    segment(id),
                )
              : s.provider === "asana"
                ? (
                    await api.json("/api/1.0/projects/" + segment(id), {
                      opt_fields: "gid",
                    })
                  ).data
                : await api.json("/v9/projects/" + segment(id), {
                    teamId: credential.team,
                  });
        if ((meta?.id ?? meta?.gid) !== id)
          throw new IntegrationError("incomplete");
        if (
          meta.trashed ||
          meta.in_trash ||
          (meta.archived && s.provider === "notion")
        )
          throw new IntegrationError("revoked");
        return;
      } catch (e) {
        if (e instanceof HttpFailure && e.status === 404)
          throw new IntegrationError("revoked");
        throw e;
      }
    }
    const available = await discoverResources(api, credential, s.account_id, {
      kind,
      id,
    });
    if (!available.some((r) => r.id === id && r.kind === kind))
      throw new IntegrationError("revoked");
  }
  return {
    assertAccess,
    async periodUsers(s, from, to) {
      if (s.provider !== "ga4") throw new IntegrationError("invalid_response");
      const { api } = await session(
        vault,
        s.provider,
        s.connection_id,
        s.account_id,
        f,
      );
      return gaPeriodUsers(api, s.resource.id, from, to);
    },
    verify: (c) => verify(c, f),
    async discover(provider, id, account, direct) {
      const { api, credential } = await session(
        vault,
        provider,
        id,
        account,
        f,
      );
      return discoverResources(api, credential, account, direct);
    },
    async read(s, cp) {
      const reader = readers[s.provider];

      const { api, credential } = await session(
        vault,
        s.provider,
        s.connection_id,
        s.account_id,
        f,
      );
      try {
        return await reader(api, credential, s, cp);
      } catch (e) {
        if (e instanceof HttpFailure && [403, 404].includes(e.status))
          await assertAccess(s);
        throw e;
      }
    },
  };
}
