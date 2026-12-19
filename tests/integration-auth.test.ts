import { test, expect } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { nativeProviders } from "../src/integrations/native";
import { serviceScopes } from "../src/sources/google-oauth";
import type { Credential, Vault } from "../src/integrations/credentials";
import type { Fetcher } from "../src/integrations/api";
import { startScan } from "../src/brain/integration-worker";
import type { Selection } from "../src/integrations/types";
import { Api } from "../src/integrations/api";

function fixtureVault(initial: Credential) {
  let saved = initial;
  const vault: Vault = {
    async get() {
      return structuredClone(saved);
    },
    async put(_id, c) {
      saved = structuredClone(c);
    },
    async remove() {
      throw Error("Unexpected removal");
    },
  };
  return vault;
}
const accountId = createHash("sha256").update("google:subject").digest("hex");
const credential: Credential = {
  provider: "ga4",
  google: {
    version: 1,
    accountId,
    subject: "subject",
    email: "selected@example.invalid",
    clientId: "123-example.apps.googleusercontent.com",
    clientSecret: "fixture",
    accessToken: "expired",
    refreshToken: "old-refresh",
    scopes: ["openid", "email", serviceScopes.ga4],
    expiresAt: 0,
  },
};
const selection = (id: string) =>
  ({
    provider: "ga4",
    connection_id: "c",
    account_id: accountId,
    resource: { kind: "property", name: "Name", id, zone: "UTC" },
  }) as Selection;
const cp = startScan(null, new Date("2026-12-13T00:00:00Z"));
test("concurrent refresh rotates once, checks subject, survives restart and isolates revoked GA4 property", async () => {
  const vault = fixtureVault(credential);
  let refreshes = 0,
    partial = false;
  const calls: string[] = [];
  const f: Fetcher = async (input, init) => {
    const u = new URL(input);
    calls.push(u.pathname);
    if (u.hostname === "oauth2.googleapis.com") {
      refreshes++;
      return Response.json({
        access_token: "renewed",
        refresh_token: "rotated",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    if (new Headers(init.headers).get("authorization") !== "Bearer renewed")
      throw Error();
    if (u.hostname === "openidconnect.googleapis.com")
      return Response.json({
        sub: "subject",
        email: "selected@example.invalid",
        email_verified: true,
      });
    if (u.pathname === "/v1beta/accountSummaries")
      return Response.json(
        partial
          ? {}
          : {
              accountSummaries: [
                {
                  displayName: "Work",
                  propertySummaries: [
                    { property: "properties/123", displayName: "Same name" },
                    { property: "properties/789", displayName: "Same name" },
                  ],
                },
              ],
            },
      );
    if (u.hostname === "analyticsadmin.googleapis.com")
      return Response.json({ timeZone: "America/New_York" });
    if (u.pathname === "/v1beta/properties/456:runReport")
      return Response.json({ private: "excluded" }, { status: 403 });
    if (u.pathname === "/v1beta/properties/123:runReport") {
      const { dimensions, metrics, dateRanges } = JSON.parse(String(init.body));
      if (!dimensions) {
        if (
          dateRanges[0].startDate !== "2026-01-01" ||
          dateRanges[0].endDate !== "2026-01-31"
        )
          throw Error();
        return Response.json({
          metricHeaders: metrics,
          rows: [{ metricValues: [{ value: "4321" }] }],
        });
      }
      const dim = [{ value: dateRanges[0].startDate.replaceAll("-", "") }];
      if (dimensions.length === 2) dim.push({ value: "Organic" });
      return Response.json({
        dimensionHeaders: dimensions,
        metricHeaders: metrics,
        rows: [
          {
            dimensionValues: dim,
            metricValues: [{ value: "2" }, { value: "1" }, { value: "0" }],
          },
        ],
        rowCount: 1,
      });
    }
    throw Error("Unapproved report");
  };
  const native = nativeProviders(vault, f);
  const [a, b] = await Promise.all([
    native.discover("ga4", "c", accountId),
    native.discover("ga4", "c", accountId),
  ]);
  expect(refreshes).toBe(1);
  expect(a).toEqual(b);
  expect((await vault.get("c")).google?.refreshToken).toBe("rotated");
  const restarted = nativeProviders(vault, f);
  expect(
    (await restarted.read(selection("123"), cp)).records[0].id,
  ).toStartWith("123/");
  await expect(restarted.read(selection("456"), cp)).rejects.toMatchObject({
    code: "revoked",
  });
  partial = true;
  await expect(restarted.read(selection("456"), cp)).rejects.toMatchObject({
    code: "invalid_response",
  });
  expect(
    await restarted.periodUsers!(selection("123"), "2026-01-01", "2026-01-31"),
  ).toBe("4321");
  expect(refreshes).toBe(1);
  expect(calls.some((s) => s.includes("789:runReport"))).toBe(false);
  const wrong = fixtureVault(credential);
  const mismatch = nativeProviders(wrong, async (url, init) =>
    url.includes("userinfo")
      ? Response.json({
          sub: "different",
          email_verified: true,
          email: "selected@example.invalid",
        })
      : f(url, init),
  );
  await expect(mismatch.read(selection("123"), cp)).rejects.toMatchObject({
    code: "auth_required",
  });
  expect((await wrong.get("c")).google?.refreshToken).toBe("old-refresh");
});

test("short-lived GitHub installation credentials renew during pagination and partial inventories cannot revoke", async () => {
  const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
  const vault = fixtureVault({
    provider: "github",
    app: "10",
    installation: "20",
    privateKey,
  });
  let minted = 0,
    partial = false;
  const native = nativeProviders(vault, async (input, init) => {
    const path = new URL(input).pathname;
    if (path === "/app/installations/20")
      return Response.json({ id: 20, app_id: 10, account: { login: "org" } });
    if (path.endsWith("access_tokens")) {
      const body = JSON.parse(String(init.body));
      if (Object.values(body.permissions).some((p) => p !== "read"))
        throw Error();
      return Response.json({ token: "temp-" + ++minted });
    }
    if (path === "/installation/repositories") {
      if (new Headers(init.headers).get("authorization") === "Bearer temp-1")
        return new Response(null, { status: 401 });
      return Response.json({
        total_count: 1,
        repositories: partial ? [] : [{ id: 31, full_name: "org/repo" }],
      });
    }
    if (path === "/repos/org/repo/issues") return Response.json([]);
    throw Error();
  });
  const s = {
    provider: "github",
    account_id: "20",
    connection_id: "c",
    resource: { id: "31", kind: "repo" },
  } as Selection;
  expect(await native.read(s, cp)).toMatchObject({
    records: [],
    complete: true,
  });
  expect(minted).toBe(2);
  partial = true;
  await expect(native.read(s, cp)).rejects.toMatchObject({
    code: "incomplete",
  });
  expect((await vault.get("c")).token).toBeUndefined();
});

test("read transport refuses redirects, cross-origin targets, mutations and unknown POST paths", async () => {
  let calls = 0;
  const api = new Api("linear", "fixture", async (_url, init) => {
    calls++;
    if (init.redirect !== "error") throw Error();
    return Response.redirect("https://example.invalid/");
  });
  await expect(api.json("//example.invalid")).rejects.toThrow();
  await expect(
    api.json("/graphql", {}, { query: "mutation Write { x }" }),
  ).rejects.toThrow();
  await expect(
    api.json("/graphql", {}, { query: "query Read { x }" }, "example.invalid"),
  ).rejects.toThrow();
  await expect(
    api.json("/mutate", {}, { query: "query Read { x }" }),
  ).rejects.toThrow();
  expect(calls).toBe(0);
  await expect(
    api.json("/graphql", {}, { query: "query Read { x }" }),
  ).rejects.toThrow();
  expect(calls).toBe(1);
});
