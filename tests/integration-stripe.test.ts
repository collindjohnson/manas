import { test, expect } from "bun:test";
import { Api } from "../src/integrations/api";
import { startScan } from "../src/brain/integration-worker";
import { stripeReader, units } from "../src/integrations/stripe";
import type { Selection } from "../src/integrations/types";

test("Stripe restarts an interrupted day, keeps modes and currencies separate and emits summaries only", async () => {
  const credential = { provider: "stripe" as const, token: "rk_test_fixture" };
  const selection = {
    account_id: "acct_fixture/test",
    provider: "stripe",
    resource: {
      id: "acct_fixture",
      mode: "test",
      kind: "account",
      zone: "UTC",
    },
  } as Selection;
  const cp = startScan(null, new Date("2026-12-18T11:00:00Z"));
  cp.cursor = {
    next: "2026-01-03",
    rangeEnd: "2026-01-03",
    through: "2026-12-17",
  };
  let fail = true,
    attempts = 0;
  const row = (
    id: string,
    amount: number,
    fee: number,
    reporting_category: string,
    currency = "usd",
  ) => ({
    id: "txn_private_" + id,
    created: Date.parse("2026-01-03T15:00Z") / 1000,
    amount,
    fee,
    net: amount - fee,
    currency,
    reporting_category,
    description: "private description",
    source: "private invoice",
    customer: "private customer",
    livemode: false,
  });
  const api = new Api("stripe", credential.token, async (input) => {
    const params = new URL(input).searchParams;
    if (!params.has("starting_after")) {
      attempts++;
      return Response.json({
        data: [row("1", 1000, 50, "charge"), row("2", -220, 0, "refund")],
        has_more: true,
      });
    }
    if (fail)
      return Response.json(
        { error: "private" },
        { status: 429, headers: { "Retry-After": "7" } },
      );
    return Response.json({
      data: [
        row("3", 2000, 70, "charge"),
        row("4", 201, 1, "charge", "jpy"),
        row("5", -480, 0, "dispute"),
        row("6", -200, 0, "payout"),
      ],
      has_more: false,
    });
  });
  await expect(
    stripeReader(api, credential, selection, cp),
  ).rejects.toMatchObject({ code: "rate_limit", retryAfterMs: 7000 });
  fail = false;
  const batch = await stripeReader(api, credential, selection, cp);
  expect(attempts).toBe(2);
  expect(batch.complete).toBe(true);
  expect(batch.cursor?.through).toBe("2026-12-17");
  expect(batch.records).toHaveLength(1);
  const text = batch.records[0].body;
  expect(text).toContain(
    "USD · charge · count 2 · gross 30.00 · fees 1.20 · net 28.80",
  );
  expect(text).toContain(
    "JPY · charge · count 1 · gross 201 · fees 1 · net 200",
  );
  expect(text).toContain("USD · dispute · count 1 · gross -4.80");
  expect(text).toContain("USD · payout · count 1 · gross -2.00");
  expect(JSON.stringify(batch)).not.toContain("private");
  expect(units(-9n, "bhd")).toBe("-0.009");
  await expect(
    stripeReader(
      api,
      credential,
      { ...selection, account_id: "acct_fixture/live" },
      cp,
    ),
  ).rejects.toThrow("auth_required");
});
