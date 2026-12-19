import { required, rows, segment } from "./api";
import { IntegrationError } from "./types";
import { windowFor, finishWindow } from "./reports";
import type { ProviderReader } from "./native";

const zero = new Set(
  "bif clp djf gnf jpy kmf krw mga pyg rwf vnd vuv xaf xof xpf".split(" "),
);
const three = new Set(["bhd", "jod", "kwd", "omr", "tnd"]);
export function units(amount: bigint, currency: string) {
  const scale = zero.has(currency) ? 0 : three.has(currency) ? 3 : 2;
  const digits = (amount < 0n ? -amount : amount)
    .toString()
    .padStart(scale + 1, "0");
  return (
    (amount < 0n ? "-" : "") +
    (scale ? digits.slice(0, -scale) + "." + digits.slice(-scale) : digits)
  );
}
type Total = { count: number; amount: bigint; fee: bigint; net: bigint };
export const stripeReader: ProviderReader = async (api, c, s, cp) => {
  const { id, mode } = s.resource;
  if (
    !mode ||
    s.account_id !== id + "/" + mode ||
    !c.token?.startsWith("rk_" + mode + "_") ||
    !/^acct_[A-Za-z0-9]+$/.test(id)
  )
    throw new IntegrationError("auth_required");
  const range = windowFor(s, cp, 1),
    day = range.start;
  const start = Date.parse(day) / 1000,
    end = start + 86400;
  const totals = new Map<string, Total>();
  // No provider row or pagination token crosses the day boundary.
  let after: string | undefined;
  const seen = new Set<string>();
  for (;;) {
    const page = await api.json("/v1/balance_transactions", {
      "created[gte]": start,
      "created[lt]": end,
      limit: 100,
      starting_after: after,
    });
    const list = rows(page.data);
    if (typeof page.has_more !== "boolean" || (page.has_more && !list.length))
      throw new IntegrationError("incomplete");
    for (const row of list) {
      const txn = required(row.id);
      if (
        seen.has(txn) ||
        !Number.isSafeInteger(row.created) ||
        row.created < start ||
        row.created >= end ||
        (row.livemode !== undefined && row.livemode !== (mode === "live"))
      )
        throw new IntegrationError("invalid_response");
      seen.add(txn);
      const currency = required(row.currency),
        category = required(row.reporting_category);
      if (
        !/^[a-z]{3}$/.test(currency) ||
        !/^[a-z][a-z_]{0,63}$/.test(category) ||
        ![row.amount, row.fee, row.net].every(Number.isSafeInteger) ||
        row.amount - row.fee !== row.net
      )
        throw new IntegrationError("invalid_response");
      const key = currency + " " + category;
      const total = totals.get(key) ?? {
        count: 0,
        amount: 0n,
        fee: 0n,
        net: 0n,
      };
      total.amount += BigInt(row.amount);
      total.fee += BigInt(row.fee);
      total.net += BigInt(row.net);
      total.count++;
      totals.set(key, total);
      after = txn;
    }
    if (!page.has_more) break;
  }
  const lines = [...totals.keys()].sort().map((key) => {
    const t = totals.get(key)!,
      [currency, category] = key.split(" ");
    return [
      currency.toUpperCase(),
      category,
      "count " + t.count,
      "gross " + units(t.amount, currency),
      "fees " + units(t.fee, currency),
      "net " + units(t.net, currency),
    ].join(" · ");
  });
  const partial = day === range.today;
  const body = [
    "By creation date in UTC. Payouts are transfers, separate from revenue.",
    partial ? "Partial day" : "Complete day",
    ...(lines.length ? lines : ["No balance activity"]),
  ].join("\n");
  const url =
    "https://dashboard.stripe.com/" +
    segment(id) +
    "/" +
    (mode === "test" ? "test/" : "") +
    "balance/transactions?created%5Bgte%5D=" +
    start +
    "&created%5Blt%5D=" +
    end;
  return finishWindow(
    range,
    [
      {
        id: id + "/" + mode + "/" + day,
        title: "Stripe balance activity " + id + " " + mode + " " + day,
        kind: "daily balance summary",
        body,
        url,
        updated: day + "T00:00:00Z",
      },
    ],
    [],
    partial ? undefined : day,
  );
};
