import { createHash } from "node:crypto";
export const providerNames = [
  "drive",
  "ga4",
  "notion",
  "asana",
  "linear",
  "github",
  "vercel",
  "sentry",
  "gsc",
  "stripe",
] as const;
export type Provider = (typeof providerNames)[number];
export type Resource = {
  id: string;
  name: string;
  kind: string;
  zone?: string;
  parent?: string;
  environment?: string;
  mode?: "live" | "test";
  url?: string;
};
export type Selection = {
  known?: ReadonlySet<string>;
  versions?: ReadonlyMap<string, string>;
  id: string;
  brain_id: string;
  connection_id: string;
  provider: Provider;
  account_id: string;
  account_name: string;
  alias: string;
  client: string;
  resource: Resource;
  revision: string;
  last_success_at: string | null;
  checkpoint: Checkpoint | null;
};
export type RecordItem = {
  github?: { repoId: string; commit: string };
  id: string;
  title: string;
  body: string;
  url: string;
  kind: string;
  updated?: string;
  version?: string;
};
export type Cursor = Record<string, unknown>;
export type Coverage = {
  records: number;
  skips: number;
  gaps: string[];
  first?: string;
  last?: string;
  final?: string;
};
export type Checkpoint = {
  scan: string;
  started: string;
  cursor?: Cursor;
  complete: boolean;
  coverage: Coverage;
};
export type Batch = {
  records: RecordItem[];
  reconcile?: boolean;
  restartInventory?: boolean;
  removed?: string[];
  retained?: string[];
  cursor?: Cursor;
  complete: boolean;
  coverage?: Partial<Coverage>;
};
export type Reader = (
  selection: Selection,
  checkpoint: Checkpoint,
) => Promise<Batch>;
export const digest = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export class IntegrationError extends Error {
  constructor(
    readonly code:
      | "unavailable"
      | "rate_limit"
      | "auth_required"
      | "revoked"
      | "invalid_response"
      | "incomplete"
      | "expired_cursor"
      | "persistence_failed"
      | "cancelled",
    readonly retryAfterMs = 30000,
    readonly retryable = !["auth_required", "revoked", "cancelled"].includes(
      code,
    ),
  ) {
    super("Integration sync: " + code);
  }
}
