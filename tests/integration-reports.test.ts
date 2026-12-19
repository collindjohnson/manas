import { test, expect } from "bun:test";
import { Api } from "../src/integrations/api";
import { startScan } from "../src/brain/integration-worker";
import {
  analyticsReader,
  searchConsoleReader,
  windowFor,
} from "../src/integrations/reports";
import type { Selection } from "../src/integrations/types";
const scan = startScan(null, new Date("2026-03-01T02:00:00Z"));
const property = {
  provider: "ga4",
  resource: { name: "Acme", id: "101", zone: "America/Los_Angeles" },
} as Selection;
test("GA4 property-local window, scoped totals, late correction and sanitized breakdowns", async () => {
  expect(windowFor(property, scan, 7)).toMatchObject({
    start: "2025-01-01",
    end: "2025-01-07",
    today: "2026-02-28",
  });
  expect(
    windowFor(
      { ...property, resource: { ...property.resource, zone: "Asia/Tokyo" } },
      scan,
      7,
    ).start,
  ).toBe("2025-02-01");
  let sessions = "20";
  const calls: string[] = [];
  const api = new Api("ga4", "fixture", async (url, init) => {
    calls.push(url);
    const { dimensions, metrics } = JSON.parse(String(init.body));
    const dimensionValues = [{ value: "20260228" }];
    if (dimensions.length > 1)
      dimensionValues.push({
        value:
          dimensions[1].name === "landingPage"
            ? "/product?user=private"
            : "Organic",
      });
    return Response.json({
      dimensionHeaders: dimensions,
      metricHeaders: metrics,
      rowCount: 1,
      metadata: { subjectToThresholding: true },
      rows: [
        {
          dimensionValues,
          metricValues: [{ value: sessions }, { value: "12" }, { value: "5" }],
          extra: "private",
        },
      ],
    });
  });
  const cp = { ...scan, cursor: { through: "2026-02-28" } };
  const first = await analyticsReader(api, { provider: "ga4" }, property, cp);
  expect(first.records[0].body).toContain("Partial day");
  expect(first.records[0].body).toContain("Subject to thresholding");
  expect(first.records[0].body).toContain("landingPage /product");
  expect(JSON.stringify(first)).not.toContain("private");
  sessions = "33";
  const updated = await analyticsReader(api, { provider: "ga4" }, property, cp);
  expect(updated.records[0].id).toBe(first.records[0].id);
  expect(updated.records[0].body).toContain("sessions 33");
  expect(calls).toEqual(
    Array(6).fill(
      "https://analyticsdata.googleapis.com/v1beta/properties/101:runReport",
    ),
  );
});
test("Search Console distinguishes delayed data from zero and strips page parameters", async () => {
  const s = {
    provider: "gsc",
    resource: { id: "https://example.invalid/" },
  } as Selection;
  let available = false;
  const api = new Api("gsc", "fixture", async (url, init) => {
    if (!url.includes("https%3A%2F%2Fexample.invalid%2F")) throw Error();
    const { dimensions } = JSON.parse(String(init.body));
    return Response.json({
      rows: available
        ? [
            {
              clicks: 7,
              impressions: 10,
              ctr: 0.7,
              position: 1.4,
              keys: dimensions.length
                ? [
                    dimensions[0] === "query"
                      ? "sample"
                      : "https://example.invalid/page?secret=private",
                  ]
                : [],
            },
          ]
        : [],
    });
  });
  const delayed = await searchConsoleReader(api, { provider: "gsc" }, s, scan);
  expect(delayed.records).toHaveLength(0);
  expect(delayed.coverage?.gaps).toEqual(["2025-01-01"]);
  available = true;
  const report = await searchConsoleReader(api, { provider: "gsc" }, s, scan);
  expect(report.records[0].body).toContain("clicks 7");
  expect(report.records[0].body).not.toContain("private");
  expect(report.coverage?.final).toBe("2025-01-01");
});

import { stripeReader } from "../src/integrations/stripe";
import { shift } from "../src/integrations/reports";
import type { Checkpoint } from "../src/integrations/types";

for (const provider of ["stripe", "ga4", "gsc"] as const) {
  test(
    provider +
      " resumes the full historical window, catches up after downtime and preserves the daily cursor during repairs",
    async () => {
      const reader = {
        stripe: stripeReader,
        ga4: analyticsReader,
        gsc: searchConsoleReader,
      }[provider];
      const s =
        provider === "ga4"
          ? property
          : ({
              provider,
              account_id: "acct_sample/test",
              resource: {
                id:
                  provider === "stripe"
                    ? "acct_sample"
                    : "sc-domain:example.invalid",
                mode: "test",
              },
            } as Selection);
      const api = new Api(provider, "fixture", async (_url, init) => {
        if (provider === "stripe")
          return Response.json({ data: [], has_more: false });
        const body = JSON.parse(String(init.body));
        if (provider === "gsc")
          return Response.json({
            rows: [
              {
                clicks: 1,
                impressions: 2,
                ctr: 0.5,
                position: 1,
                keys: ["example"],
              },
            ],
          });
        const { startDate, endDate } = body.dateRanges[0];
        const rows = [];
        for (let d = startDate; d <= endDate; d = shift(d, 1)) {
          rows.push({
            dimensionValues: [
              { value: d.replaceAll("-", "") },
              { value: "example" },
            ],
            metricValues: [{ value: "1" }, { value: "2" }, { value: "3" }],
          });
        }
        return Response.json({
          dimensionHeaders: body.dimensions,
          metricHeaders: body.metrics,
          rowCount: rows.length,
          rows,
        });
      });
      let cp: Checkpoint = startScan(null, new Date("2026-02-28T12:00:00Z"));
      const run = async () => {
        const dates: string[] = [];
        for (let i = 0; i < 500; i++) {
          const b = await reader(
            api,
            { provider, token: "rk_test_fixture" },
            s,
            cp,
          );
          dates.push(...b.records.map((r) => r.updated!.slice(0, 10)));
          cp = JSON.parse(
            JSON.stringify({ ...cp, cursor: b.cursor, complete: b.complete }),
          );
          if (b.complete) return dates;
        }
        throw Error("scan did not converge");
      };
      const baseline = await run();
      expect(baseline).toEqual(
        Array.from({ length: 424 }, (_, i) => shift("2025-01-01", i)),
      );
      cp = startScan(cp, new Date("2026-03-05T12:00:00Z"));
      expect(await run()).toEqual(
        Array.from({ length: 12 }, (_, i) => shift("2026-02-22", i)),
      );
      cp = startScan(cp, new Date("2026-03-06T12:00:00Z"));
      cp.cursor = { ...cp.cursor, next: "2025-10-03", rangeEnd: "2025-10-04" };
      expect(await run()).toEqual(["2025-10-03", "2025-10-04"]);
      expect(cp.cursor?.through).toBe("2026-03-05");
    },
  );
}
