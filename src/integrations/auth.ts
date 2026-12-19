import { sign } from "node:crypto";
import { Api, required, segment, type Fetcher } from "./api";
import { IntegrationError, type Provider } from "./types";
import { serialized, type Vault, type Credential } from "./credentials";
import {
  googleIdentity,
  refreshGoogleCredential,
  validateGoogleCredential,
  serviceScopes,
} from "../sources/google-oauth";

export const googleProvider = (p: Provider): p is "drive" | "ga4" | "gsc" =>
  p === "drive" || p === "ga4" || p === "gsc";
export function sentryHost(region?: string) {
  if (region === "global") return "sentry.io";
  if (region === "us" || region === "de") return region + ".sentry.io";
  throw new IntegrationError("auth_required");
}
function githubApp(c: Credential, f: Fetcher) {
  if (
    !/^\d+$/.test(required(c.app)) ||
    !/^\d+$/.test(required(c.installation)) ||
    !c.privateKey
  )
    throw new IntegrationError("auth_required");
  const encode = (o: object) =>
    Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body =
    encode({ alg: "RS256", typ: "JWT" }) +
    "." +
    encode({ iat: now - 60, exp: now + 540, iss: c.app });
  try {
    return new Api(
      "github",
      body +
        "." +
        sign("RSA-SHA256", Buffer.from(body), c.privateKey).toString(
          "base64url",
        ),
      f,
    );
  } catch {
    throw new IntegrationError("auth_required");
  }
}
export async function linearQuery(
  api: Api,
  query: string,
  variables: Record<string, unknown> = {},
) {
  const result = await api.json("/graphql", {}, { query, variables });
  if (result.errors?.length || !result.data)
    throw new IntegrationError("incomplete");
  return result.data;
}
export async function verify(c: Credential, f: Fetcher = fetch) {
  const p = c.provider;
  if (googleProvider(p)) {
    const g = validateGoogleCredential(c.google!);
    if (!g.scopes.includes(serviceScopes[p]))
      throw new IntegrationError("auth_required");
    const me = await googleIdentity(f, g.accessToken);
    if (
      me.subject !== g.subject ||
      me.accountId !== g.accountId ||
      me.email?.toLowerCase() !== g.email.toLowerCase()
    )
      throw new IntegrationError("auth_required");
    return { id: g.accountId, name: g.email };
  }
  if (p === "github") {
    const install = await githubApp(c, f).json(
      "/app/installations/" + segment(c.installation),
    );
    if (
      install.suspended_at ||
      required(install.id) !== c.installation ||
      required(install.app_id) !== c.app
    )
      throw new IntegrationError("auth_required");
    return { id: required(install.id), name: required(install.account?.login) };
  }
  const api = new Api(p, required(c.token), f);
  switch (p) {
    case "asana": {
      const { data } = await api.json("/api/1.0/users/me");
      return { id: required(data?.gid), name: required(data?.name) };
    }
    case "linear": {
      const { viewer, organization } = await linearQuery(
        api,
        "query Owner { viewer { id name } organization { id name } }",
      );
      return {
        id: required(organization?.id) + "/" + required(viewer?.id),
        name: required(organization?.name) + " / " + required(viewer?.name),
      };
    }
    case "notion": {
      const me = await api.json("/v1/users/me");
      return {
        id: required(me.bot?.workspace_id ?? me.id),
        name: required(me.bot?.workspace_name ?? me.name),
      };
    }
    case "vercel": {
      const team = await api.json("/v2/teams/" + segment(c.team));
      if (team.id !== c.team) throw new IntegrationError("auth_required");
      return { id: required(team.id), name: required(team.slug) };
    }
    case "sentry": {
      const org = await api.json(
        "/api/0/organizations/" + segment(c.organization) + "/",
        {},
        undefined,
        sentryHost(c.region),
      );
      return { id: required(org.id), name: required(org.slug) };
    }
    case "stripe": {
      if (!/^rk_(live|test)_/.test(c.token!))
        throw new IntegrationError("auth_required");
      const mode = c.token!.startsWith("rk_live_") ? "live" : "test";
      const account = await api.json("/v1/account"),
        balance = await api.json("/v1/balance");
      if (balance.livemode !== (mode === "live"))
        throw new IntegrationError("auth_required");
      return {
        id: required(account.id) + "/" + mode,
        name: required(account.id) + " " + mode,
      };
    }
  }
}

export async function session(
  vault: Vault,
  provider: Provider,
  id: string,
  account: string,
  f: Fetcher = fetch,
) {
  const get = async () => {
    const c = await vault.get(id);
    if (c.provider !== provider) throw new IntegrationError("auth_required");
    return c;
  };
  const c = await get();
  if (googleProvider(provider)) {
    const issue = () =>
      serialized(id, async () => {
        const current = await get(),
          g = validateGoogleCredential(current.google!);
        if (
          g.accountId !== account ||
          !g.scopes.includes(serviceScopes[provider])
        )
          throw new IntegrationError("auth_required");
        if (
          g.expiresAt > Date.now() + 60000 &&
          g.accessToken !== c.google?.accessToken
        )
          return g.accessToken;
        try {
          const google = await refreshGoogleCredential(g, f);
          await vault.put(id, { provider, google });
          return google.accessToken;
        } catch (e) {
          throw new IntegrationError(
            (e as { retryable?: boolean }).retryable
              ? "unavailable"
              : "auth_required",
          );
        }
      });
    const g = validateGoogleCredential(c.google!);
    if (g.accountId !== account || !g.scopes.includes(serviceScopes[provider]))
      throw new IntegrationError("auth_required");
    return {
      api: new Api(
        provider,
        g.expiresAt <= Date.now() + 60000 ? await issue() : g.accessToken,
        f,
        issue,
      ),
      credential: c,
    };
  }
  if ((await verify(c, f)).id !== account)
    throw new IntegrationError("auth_required");
  if (provider === "github") {
    const mint = async () =>
      required(
        (
          await githubApp(c, f).json(
            "/app/installations/" + segment(c.installation) + "/access_tokens",
            {},
            {
              permissions: {
                issues: "read",
                pull_requests: "read",
                metadata: "read",
              },
            },
          )
        ).token,
      );
    return { api: new Api(provider, await mint(), f, mint), credential: c };
  }
  return { api: new Api(provider, required(c.token), f), credential: c };
}
