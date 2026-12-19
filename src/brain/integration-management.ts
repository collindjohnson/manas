import { refreshDiscovery } from "./integration-discovery";
import { dayOf, shift, windowFor } from "../integrations/reports";
import type { OperationContext } from "./operation-registry";
import type { BrainStore } from "./store";
import type { BrainRepository } from "./repository";
import {
  archiveMembers,
  integrationProjection,
  startScan,
} from "./integration-worker";
import {
  requestIntegrationSync,
  setIntegrationSchedule,
} from "./integration-schedules";
import {
  digest,
  providerNames,
  type Provider,
  type Reader,
  type Resource,
  type Selection,
} from "../integrations/types";
import {
  keychain,
  serialized,
  type Credential,
  type Vault,
} from "../integrations/credentials";

export interface NativeProviders {
  verify(credential: Credential): Promise<{ id: string; name: string }>;
  discover(
    provider: Provider,
    connection: string,
    account: string,
    direct?: { kind: string; id: string },
  ): Promise<Resource[]>;
  read: Reader;
  periodUsers?: (
    s: Selection,
    from: string,
    to: string,
  ) => Promise<string | undefined>;
  assertAccess?: (selection: Selection) => Promise<void>;
}
const field = { type: "string", minLength: 1, maxLength: 1000 } as const;
const boolean = { type: "boolean" } as const;
const operations = {
  connect: { name: field, ticket: field },
  discover: { connection: field },
  select: {
    connection: field,
    kind: field,
    resource: field,
    client: field,
    alias: field,
    live: boolean,
    environment: field,
  },
  sync: {
    source: field,
    dryRun: boolean,
    daily: boolean,
    from: field,
    to: field,
  },
  schedule: { source: field, enabled: boolean },
  status: { source: field, connection: field },
  disconnect: { connection: field, confirm: boolean },
};
type Action = keyof typeof operations;
export const integrationCatalog = (Object.keys(operations) as Action[]).map(
  (action) => ({
    name: `integrations.${action}` as const,
    scope: "admin" as const,
    boundary: "local-only" as const,
    schema: {
      type: "object" as const,
      properties: {
        provider: { type: "string" as const, enum: [...providerNames] },
        ...operations[action],
      },
      required: ["provider"],
      additionalProperties: false,
    },
  }),
);
function alias(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^[-A-Za-z0-9_][-.A-Za-z0-9_]{0,79}$/.test(value)
  )
    throw Error("Use a short connection, client or source alias");
  return value;
}
type Connection = {
  id: string;
  alias: string;
  account_id: string;
  account_name: string;
  connected: boolean;
};
export async function manageIntegration(
  deps: {
    store: BrainStore;
    repository: BrainRepository;
    native: NativeProviders;
    vault?: Vault;
  },
  context: OperationContext,
  action: string,
  input: Record<string, unknown>,
) {
  const { store, repository, native, vault = keychain } = deps;
  const { brainId } = await repository.getIdentity();
  if (
    context.scope !== "admin" ||
    context.allowedAccessLabels !== undefined ||
    (context.tenantId && context.tenantId !== "local") ||
    (context.brainId && context.brainId !== brainId)
  )
    throw Error("Local owner access required");
  const provider = input.provider as Provider;
  if (!providerNames.includes(provider))
    throw Error("Unknown integration provider");
  if (action === "connect") {
    const name = alias(input.name);
    if (
      typeof input.ticket !== "string" ||
      !/^setup-[0-9a-f-]{36}$/.test(input.ticket)
    )
      throw Error("Use the interactive connection command");
    const credential = await vault.get(input.ticket);
    if (credential.provider !== provider)
      throw Error("Credential provider mismatch");
    if (
      credential.expires &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(credential.expires) ||
        !Number.isFinite(Date.parse(credential.expires)) ||
        shift(credential.expires, 0) !== credential.expires)
    )
      throw Error("Enter token expiry as YYYY-MM-DD");
    const account = await native.verify(credential);
    const id = digest(brainId, provider, account.id);
    return serialized(id, () =>
      store.transaction(async (tx) => {
        const [current] = await tx.query<Connection>(
          "SELECT * FROM brain_integration_connections WHERE brain_id=$1 AND provider=$2 AND (alias=$3 OR account_id=$4) FOR UPDATE",
          [brainId, provider, name, account.id],
        );
        if (current && (current.id !== id || current.alias !== name))
          throw Error(
            "Account or name already registered. Reconnect using the original alias.",
          );
        await tx.query(
          `INSERT INTO brain_integration_connections(id,brain_id,provider,account_id,alias,account_name)
 VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO UPDATE SET connected=true,account_name=EXCLUDED.account_name`,
          [id, brainId, provider, account.id, name, account.name],
        );
        await tx.query(
          "UPDATE brain_integration_connections SET credential_expiry=$2,attempted_at=NULL WHERE id=$1",
          [id, credential.expires || null],
        );
        await vault.put(id, credential);
        return { connection: name, account, connected: true };
      }),
    );
  }
  if (action === "status") {
    const connections = await store.query<Connection>(
      `SELECT c.alias,c.account_id,c.account_name,c.connected,c.credential_expiry,c.discovered_at,c.discovery_failed,
       COALESCE((SELECT jsonb_agg(r) FROM jsonb_array_elements(c.resources) r WHERE NOT EXISTS
       (SELECT 1 FROM brain_integration_sources s WHERE s.connection_id=c.id AND s.resource->>'id'=r->>'id' AND s.resource->>'kind'=r->>'kind')),'[]'::jsonb) AS available
       FROM brain_integration_connections c WHERE brain_id=$1 AND provider=$2 AND ($3::text IS NULL OR alias=$3)`,
      [brainId, provider, input.connection ? alias(input.connection) : null],
    );
    const sources = await store.query(
      `SELECT s.alias,s.client,s.resource,c.alias AS connection,c.account_name,s.last_success_at,s.coverage,s.last_error,s.daily_requested,
 sch.enabled,CASE WHEN sch.enabled THEN sch.next_run_at END AS next_run_at,j.status AS projection,
 CASE WHEN j.status='complete' THEN j.updated_at END AS searchable_at,
 (SELECT status FROM brain_jobs WHERE type='integration-sync' AND tenant_id='local' AND payload->>'sourceId'=s.id ORDER BY created_at DESC LIMIT 1) AS job
 FROM brain_integration_sources s JOIN brain_integration_connections c ON s.connection_id=c.id
 LEFT JOIN brain_job_schedules sch ON sch.id='integration:'||s.id LEFT JOIN brain_jobs j ON j.id=s.projection_job_id
 WHERE s.brain_id=$1 AND s.provider=$2 AND ($3::text IS NULL OR s.alias=$3) AND ($4::text IS NULL OR c.alias=$4) ORDER BY s.alias`,
      [
        brainId,
        provider,
        input.source ? alias(input.source) : null,
        input.connection ? alias(input.connection) : null,
      ],
    );
    return { provider, connections, sources };
  }
  if (action === "sync" || action === "schedule") {
    const [s] = await store.query<Selection>(
      `SELECT s.*,c.account_name,c.account_id FROM brain_integration_sources s JOIN brain_integration_connections c ON s.connection_id=c.id
 WHERE s.brain_id=$1 AND s.provider=$2 AND s.alias=$3 AND c.connected`,
      [brainId, provider, alias(input.source)],
    );
    if (!s) throw Error("Select a connected source first");
    const target = { brainId, sourceId: s.id, revision: s.revision };
    if (action === "schedule") {
      if (typeof input.enabled !== "boolean")
        throw Error("Choose daily or off");
      return store.transaction((tx) =>
        setIntegrationSchedule(
          tx,
          target,
          input.enabled as boolean,
          new Date(),
        ),
      );
    }
    let range: { from: string; to: string } | undefined;
    if (input.from || input.to) {
      const { from, to } = input;
      const valid = (v: unknown): v is string =>
        typeof v === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(v) &&
        Number.isFinite(Date.parse(v)) &&
        shift(v, 0) === v;
      const today = dayOf(
        new Date().toISOString(),
        s.resource.zone ?? (provider === "gsc" ? "America/Los_Angeles" : "UTC"),
      );
      if (
        !["stripe", "ga4", "gsc"].includes(provider) ||
        !valid(from) ||
        !valid(to) ||
        from > to ||
        to > today
      )
        throw Error("Choose a valid report date range through today");
      range = { from, to };
    }
    if (input.dryRun) {
      const scan = startScan(range ? null : s.checkpoint, new Date());
      if (range) scan.cursor = { next: range.from, rangeEnd: range.to };
      const page = await native.read(s, scan);
      const dates = ["ga4", "gsc", "stripe"].includes(provider)
        ? windowFor(s, scan, 1)
        : undefined;
      const periodUsers =
        provider === "ga4" && range
          ? await native.periodUsers?.(s, range.from, range.to)
          : undefined;
      return {
        preview: true,
        range:
          range ?? (dates ? { from: dates.start, to: dates.today } : undefined),
        ...(periodUsers !== undefined
          ? { distinctActiveUsers: periodUsers }
          : {}),
        client: s.client,
        account: s.account_name,
        resource: s.resource,
        sampleCount: page.records.length,
        more: !page.complete,
        coverage: page.coverage,
        history: ["ga4", "gsc", "stripe"].includes(provider)
          ? "13 complete months and current month"
          : ["drive", "notion"].includes(provider)
            ? "all current documents"
            : "open work and 90 days of activity",
      };
    }
    return requestIntegrationSync(
      store,
      target,
      input.daily === true ? true : undefined,
      new Date(),
      range,
    );
  }
  const [c] = await store.query<Connection>(
    "SELECT * FROM brain_integration_connections WHERE brain_id=$1 AND provider=$2 AND alias=$3",
    [brainId, provider, alias(input.connection)],
  );
  if (!c || (!c.connected && action !== "disconnect"))
    throw Error("Connect the account first");
  if (action === "discover")
    return {
      account: c.account_name,
      resources: await refreshDiscovery(
        store,
        {
          connection_id: c.id,
          brain_id: brainId,
          provider,
          account_id: c.account_id,
        },
        native.discover,
        new Date(),
        true,
      ),
      ...(provider === "notion"
        ? {
            warning:
              "Search may omit shared pages. Direct page selection is supported.",
          }
        : {}),
    };
  if (action === "select") {
    const client = alias(input.client),
      name = alias(input.alias);
    if (typeof input.kind !== "string" || typeof input.resource !== "string")
      throw Error("Choose a resource");
    const direct = { kind: input.kind, id: input.resource };
    const resources = await native.discover(
      provider,
      c.id,
      c.account_id,
      direct,
    );
    const resource = resources.find(
      (r) =>
        r.kind === direct.kind &&
        (r.id === direct.id ||
          (provider === "notion" && resources.length === 1)),
    );
    if (!resource) throw Error("Resource was not verified for this account");
    if (
      provider === "stripe" &&
      (resource.mode !== "live" || input.live !== true)
    )
      throw Error(
        "Production import requires explicit live selection. Use an isolated test brain for fixtures.",
      );
    if (provider === "sentry" && typeof input.environment === "string")
      resource.environment = input.environment;
    const resourceId = digest(
      resource.kind,
      resource.id,
      resource.environment ?? "",
    );
    const id = digest(c.id, resourceId);
    const result = await store.query(
      `INSERT INTO brain_integration_sources(id,brain_id,connection_id,provider,alias,client,resource_id,resource,revision)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9) ON CONFLICT DO NOTHING RETURNING id`,
      [
        id,
        brainId,
        c.id,
        provider,
        name,
        client,
        resourceId,
        JSON.stringify(resource),
        crypto.randomUUID(),
      ],
    );
    if (
      !result.length &&
      !(
        await store.query(
          "SELECT 1 FROM brain_integration_sources WHERE id=$1 AND alias=$2 AND client=$3",
          [id, name, client],
        )
      ).length
    )
      throw Error("Resource or alias is already assigned");
    return { source: name, resource, client };
  }
  if (action !== "disconnect") throw Error("Unknown integration action");
  if (!input.confirm)
    return {
      affected: await store.query(
        "SELECT alias,client,resource FROM brain_integration_sources WHERE connection_id=$1",
        [c.id],
      ),
    };
  return serialized("write:" + c.id, () =>
    serialized(c.id, async () => {
      await store.transaction(async (tx) => {
        await tx.query(
          "UPDATE brain_integration_connections SET connected=false,resources='[]'::jsonb,discovered_at=NULL,attempted_at=NULL WHERE id=$1",
          [c.id],
        );
        const sources = await tx.query<Selection>(
          "SELECT * FROM brain_integration_sources WHERE connection_id=$1 FOR UPDATE",
          [c.id],
        );
        for (const s of sources) {
          await tx.query(
            "UPDATE brain_job_schedules SET enabled=false WHERE id=$1",
            ["integration:" + s.id],
          );
          await tx.query(
            "UPDATE brain_jobs SET status='cancelled',worker_id=NULL,lease_expires_at=NULL WHERE tenant_id='local' AND type='integration-sync' AND payload->>'sourceId'=$1 AND status IN ('pending','running')",
            [s.id],
          );
          await archiveMembers(tx, repository, s);
          await tx.query(
            "UPDATE brain_integration_sources SET daily_requested=false,revision=$2,last_success_at=NULL,checkpoint=NULL,pending_batch=NULL,projection_job_id=NULL,last_error='disconnected' WHERE id=$1",
            [s.id, crypto.randomUUID()],
          );
        }
        if (sources.length) await integrationProjection(tx, repository);
      });
      await vault.remove(c.id);
      return { disconnected: true, archiveRetained: true };
    }),
  );
}
