import { test, expect } from "bun:test";
import { openPgliteBrainStore } from "../src/brain/store";
import { materializeDueSchedules } from "../src/brain/jobs";
import {
  requestIntegrationSync,
  setIntegrationSchedule,
} from "../src/brain/integration-schedules";

test("daily selections wait for baseline, coalesce missed days and pause independently", async () => {
  const store = await openPgliteBrainStore("memory://");
  try {
    const now = new Date("2026-01-01T00:00:00Z");
    const target = { sourceId: "a", brainId: "brain", revision: "v1" };
    const other = { ...target, sourceId: "b" };
    await store.query(
      "INSERT INTO brain_integration_connections(id,brain_id,provider,account_id,alias,account_name) VALUES ('c','brain','drive','owner','work','Owner')",
    );
    for (const t of [target, other]) {
      await store.query(
        "INSERT INTO brain_integration_sources(id,brain_id,provider,connection_id,alias,client,resource_id,resource,revision) VALUES ($1,'brain','drive','c',$1,$1,$1,'{}','v1')",
        [t.sourceId],
      );
      expect(
        (
          await store.transaction((tx) =>
            setIntegrationSchedule(tx, t, true, now),
          )
        ).waitingForBaseline,
      ).toBe(true);
    }
    const day = (n: number) => new Date(+now + n * 86400000);
    expect(await materializeDueSchedules(store, "local", day(2))).toHaveLength(
      0,
    );
    const initial = await requestIntegrationSync(store, target, true, now);
    expect(await requestIntegrationSync(store, target, true, now)).toEqual({
      ...initial,
      coalesced: true,
    });
    await store.query("UPDATE brain_jobs SET status='complete'");
    await store.query(
      "UPDATE brain_integration_sources SET last_success_at=$1",
      [now.toISOString()],
    );
    for (const t of [target, other])
      await store.transaction((tx) => setIntegrationSchedule(tx, t, true, now));
    expect(await materializeDueSchedules(store, "local", day(5))).toHaveLength(
      2,
    );
    expect(await materializeDueSchedules(store, "local", day(6))).toHaveLength(
      0,
    );
    await store.transaction((tx) =>
      setIntegrationSchedule(tx, target, false, day(6)),
    );
    expect(
      await store.query(
        "SELECT payload FROM brain_jobs WHERE status='pending'",
      ),
    ).toEqual([{ payload: other }]);
    await store.query(
      "UPDATE brain_jobs SET status='complete' WHERE status='pending'",
    );
    expect(
      (await materializeDueSchedules(store, "local", day(7))).map(
        (j) => j.payload,
      ),
    ).toEqual([other]);
  } finally {
    await store.close();
  }
}, 15000);
