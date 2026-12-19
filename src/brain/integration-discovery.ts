import type { BrainStore } from "./store";
import type { NativeProviders } from "./integration-management";
import type { Selection, Resource } from "../integrations/types";
import { serialized } from "../integrations/credentials";

type Account = Pick<
  Selection,
  "connection_id" | "provider" | "account_id" | "brain_id"
>;
type Discover = NativeProviders["discover"];

// The list is owner-only metadata. Neither the presence nor absence of a
// candidate here changes the selection or archives its documents.
export async function refreshDiscovery(
  store: BrainStore,
  s: Account,
  discover: Discover,
  now: Date,
  force = false,
) {
  return serialized("discover:" + s.connection_id, async () => {
    const [row] = await store.query<{
      attempted_at: string | null;
      resources: Resource[];
    }>(
      "SELECT attempted_at,resources FROM brain_integration_connections WHERE id=$1 AND brain_id=$2 AND connected",
      [s.connection_id, s.brain_id],
    );
    if (!row) throw Error("Account disconnected");
    if (
      !force &&
      row.attempted_at &&
      Date.parse(row.attempted_at) > +now - 86400000
    )
      return row.resources;
    try {
      const resources = await discover(
        s.provider,
        s.connection_id,
        s.account_id,
      );
      await store.query(
        `UPDATE brain_integration_connections SET resources=$2::jsonb,discovered_at=$3,attempted_at=$3,discovery_failed=false WHERE id=$1 AND connected`,
        [s.connection_id, JSON.stringify(resources), now.toISOString()],
      );
      return resources;
    } catch (error) {
      await store.query(
        "UPDATE brain_integration_connections SET attempted_at=$2,discovery_failed=true WHERE id=$1 AND connected",
        [s.connection_id, now.toISOString()],
      );
      if (force) throw error;
      return row.resources;
    }
  });
}
