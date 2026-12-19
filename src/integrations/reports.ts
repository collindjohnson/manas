import { Api, required, rows, segment, type Data } from "./api";
import {
  IntegrationError,
  type Checkpoint,
  type RecordItem,
  type Selection,
} from "./types";
import type { ProviderReader } from "./native";

export function dayOf(instant: string, zone: string) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(instant));
}
export function shift(day: string, n: number) {
  return new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
}
export function windowFor(s: Selection, cp: Checkpoint, days: number) {
  const zone =
    s.resource.zone ?? (s.provider === "gsc" ? "America/Los_Angeles" : "UTC");
  const today = dayOf(cp.started, zone);
  const first = new Date(today);
  first.setUTCDate(1);
  first.setUTCMonth(first.getUTCMonth() - 13);
  const from = first.toISOString().slice(0, 10);
  const cursor = cp.cursor as
    | { next?: string; through?: string; gaps?: string[]; rangeEnd?: string }
    | undefined;
  const through =
    cursor?.through ??
    (s.last_success_at ? dayOf(s.last_success_at, zone) : undefined);
  const overlap = through ? shift(through, -6) : from;
  const gaps = (cursor?.gaps ?? []).filter((day) => day >= from);
  const start = cursor?.next ?? [overlap, ...gaps].sort()[0];
  const end = [shift(start, days - 1), cursor?.rangeEnd ?? today].sort()[0];
  return {
    start,
    end,
    today,
    zone,
    gaps,
    through,
    overlap,
    rangeEnd: cursor?.rangeEnd,
  };
}
export function finishWindow(
  range: ReturnType<typeof windowFor>,
  records: RecordItem[],
  missing: string[],
  final?: string,
) {
  const { gaps, start, end, today, through } = range;
  const remaining = [
    ...gaps.filter((d) => d < start || d > end),
    ...missing,
  ].sort();
  const complete = end === (range.rangeEnd ?? today);
  return {
    records,
    complete,
    cursor: {
      next: complete
        ? undefined
        : !range.rangeEnd && end < range.overlap
          ? [range.overlap, ...remaining.filter((d) => d > end)].sort()[0]
          : shift(end, 1),
      rangeEnd: complete ? undefined : range.rangeEnd,
      through: complete && !range.rangeEnd ? today : through,
      gaps: remaining,
    },
    coverage: {
      first: records[0]?.updated?.slice(0, 10),
      last: records.at(-1)?.updated?.slice(0, 10),
      final,
      gaps: missing,
    },
  };
}
function metric(v: unknown) {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v !== "string" || !/^[-+]?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(v))
    throw new IntegrationError("invalid_response");
  return v;
}
function clean(value: string) {
  return value
    .split(/[?#]/)[0]
    .replace(/[\w.+-]+@[\w.-]+/g, "[redacted]")
    .replace(/\b[a-zA-Z0-9_-]{32,}\b/g, "[redacted]")
    .slice(0, 400);
}
type Summary = { totals?: string; parts: string[]; flags: Set<string> };
function summary(): Summary {
  return { parts: [], flags: new Set() };
}
const metrics = ["sessions", "activeUsers", "keyEvents"];
async function gaReport(
  api: Api,
  id: string,
  startDate: string,
  endDate: string,
  dimension: string | undefined,
  days: Map<string, Summary>,
) {
  const dimensions = dimension ? ["date", dimension] : ["date"];
  let offset = 0;
  for (;;) {
    const data = await api.json(
      "/v1beta/properties/" + id + ":runReport",
      {},
      {
        dateRanges: [{ startDate, endDate }],
        dimensions: dimensions.map((name) => ({ name })),
        metrics: metrics.map((name) => ({ name })),
        orderBys: dimensions.map((dimensionName) => ({
          dimension: { dimensionName },
        })),
        offset: String(offset),
        limit: "10000",
      },
      "analyticsdata.googleapis.com",
    );
    if (
      rows(data.dimensionHeaders)
        .map((h) => h.name)
        .join() !== dimensions.join() ||
      rows(data.metricHeaders)
        .map((h) => h.name)
        .join() !== metrics.join()
    )
      throw new IntegrationError("invalid_response");
    const page = rows(data.rows ?? []);
    for (const row of page) {
      const raw = required(row.dimensionValues?.[0]?.value);
      const date = raw.replace(/^(\d{4})(\d\d)(\d\d)$/, "$1-$2-$3");
      const entry = days.get(date);
      if (!entry || row.metricValues?.length !== 3)
        throw new IntegrationError("invalid_response");
      const text = metrics
        .map((m, i) => m + " " + metric(row.metricValues[i].value))
        .join(", ");
      if (dimension)
        entry.parts.push(
          dimension +
            " " +
            clean(required(row.dimensionValues[1]?.value)) +
            " — " +
            text,
        );
      else {
        if (entry.totals) throw new IntegrationError("invalid_response");
        entry.totals = text;
      }
      if (data.metadata?.subjectToThresholding)
        entry.flags.add("Subject to thresholding");
      if (data.metadata?.dataLossFromOtherRow)
        entry.flags.add("Grouped other rows");
      if (data.metadata?.samplingMetadatas?.length) entry.flags.add("Sampled");
    }
    offset += page.length;
    if (offset === (data.rowCount ?? 0)) break;
    if (!page.length || offset > 500000 || offset > data.rowCount)
      throw new IntegrationError("incomplete");
  }
}
export async function gaPeriodUsers(
  api: Api,
  id: string,
  startDate: string,
  endDate: string,
) {
  const data = await api.json(
    "/v1beta/properties/" + segment(id) + ":runReport",
    {},
    {
      dateRanges: [{ startDate, endDate }],
      metrics: [{ name: "activeUsers" }],
    },
    "analyticsdata.googleapis.com",
  );
  if (!data.rows?.length) return undefined;
  if (data.rows.length !== 1 || data.metricHeaders?.[0]?.name !== "activeUsers")
    throw new IntegrationError("invalid_response");
  return metric(data.rows[0]?.metricValues?.[0]?.value);
}
export const analyticsReader: ProviderReader = async (api, _c, s, cp) => {
  const id = s.resource.id;
  if (!/^\d+$/.test(id)) throw new IntegrationError("invalid_response");
  const range = windowFor(s, cp, 7),
    { start, end, today, zone } = range;
  const days = new Map<string, Summary>();
  for (let d = start; d <= end; d = shift(d, 1)) days.set(d, summary());
  for (const dimension of [
    undefined,
    "sessionDefaultChannelGroup",
    "landingPage",
  ])
    await gaReport(api, id, start, end, dimension, days);
  const records: RecordItem[] = [],
    missing: string[] = [];
  for (const [day, value] of days) {
    if (!value.totals) {
      missing.push(day);
      continue;
    }
    const stamp = day.replaceAll("-", "");
    const url =
      "https://analytics.google.com/analytics/web/#/p" +
      id +
      "/reports/reportinghub?params=_u..nav%3Dmaui%26_u.date00%3D" +
      stamp +
      "%26_u.date01%3D" +
      stamp;
    records.push({
      id: id + "/" + day,
      title: "GA4 " + s.resource.name + " " + day,
      kind: "daily analytics",
      url,
      updated: day + "T00:00:00Z",
      body: [
        "Property " + id + " · " + zone,
        day === today ? "Partial day" : "Daily report",
        ...value.flags,
        "Property totals — " + value.totals,
        "Active users are distinct for this day only. Do not sum across days or breakdowns.",
        "Breakdowns",
        ...value.parts.sort(),
      ].join("\n"),
    });
  }
  return finishWindow(
    range,
    records,
    missing,
    records
      .filter((r) => r.updated!.slice(0, 10) < today)
      .at(-1)
      ?.updated?.slice(0, 10),
  );
};

function searchMetrics(row: Data) {
  return ["clicks", "impressions", "ctr", "position"]
    .map((k) => k + " " + metric(row[k]))
    .join(", ");
}
export const searchConsoleReader: ProviderReader = async (api, _c, s, cp) => {
  const site = s.resource.id,
    range = windowFor(s, cp, 1),
    day = range.start;
  const value = summary();
  const path =
    "/webmasters/v3/sites/" + segment(site) + "/searchAnalytics/query";
  for (const dimension of [undefined, "page", "query"]) {
    const data = await api.json(
      path,
      {},
      {
        startDate: day,
        endDate: day,
        type: "web",
        dataState: "all",
        dimensions: dimension ? [dimension] : [],
        rowLimit: dimension ? 100 : 1,
        aggregationType: dimension === "page" ? "byPage" : "byProperty",
      },
    );
    const list = rows(data.rows ?? []);
    if (!dimension && !list.length) return finishWindow(range, [], [day]);
    if (
      data.metadata?.first_incomplete_date <= day ||
      data.metadata?.firstIncompleteDate <= day ||
      day === range.today
    )
      value.flags.add("Incomplete");
    if (dimension && list.length === 100)
      value.flags.add("Top 100 " + dimension + " rows only");
    for (const row of list) {
      if (dimension)
        value.parts.push(
          dimension +
            " " +
            clean(required(row.keys?.[0])) +
            " — " +
            searchMetrics(row),
        );
      else value.totals = searchMetrics(row);
    }
  }
  const url =
    "https://search.google.com/search-console/performance/search-analytics?resource_id=" +
    segment(site) +
    "&start_date=" +
    day +
    "&end_date=" +
    day;
  const record = {
    id: site + "/web/" + day,
    title: "Search Console " + site + " " + day,
    kind: "daily search performance",
    url,
    updated: day + "T00:00:00Z",
    body: [
      "Web search · Pacific time",
      ...value.flags,
      "Site totals (by property) — " + value.totals,
      "Top pages (by page) and queries (by property). Anonymized queries may be omitted. CTR and position are not additive.",
      ...value.parts,
    ].join("\n"),
  };
  return finishWindow(
    range,
    [record],
    [],
    value.flags.has("Incomplete") ? undefined : day,
  );
};
