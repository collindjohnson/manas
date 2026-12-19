import { IntegrationError, type Provider } from "./types";
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
export type Data = Record<string, any>;
export function rows(value: unknown): Data[] {
  if (
    !Array.isArray(value) ||
    value.some((v) => !v || typeof v !== "object" || Array.isArray(v))
  )
    throw new IntegrationError("invalid_response");
  return value;
}
export function required(v: unknown): string {
  if (typeof v === "number" && Number.isSafeInteger(v)) return String(v);
  if (typeof v !== "string" || !v.trim() || /[\x00-\x1f]/.test(v))
    throw new IntegrationError("invalid_response");
  return v;
}
export function segment(v: unknown) {
  const id = required(v);
  if (id === "." || id === "..") throw new IntegrationError("invalid_response");
  return encodeURIComponent(id);
}
const hosts: Record<Provider, string[]> = {
  drive: ["www.googleapis.com"],
  ga4: [
    "analyticsadmin.googleapis.com",
    "analyticsdata.googleapis.com",
    "www.googleapis.com",
  ],
  gsc: ["www.googleapis.com", "searchconsole.googleapis.com"],
  notion: ["api.notion.com"],
  asana: ["app.asana.com"],
  linear: ["api.linear.app"],
  github: ["api.github.com"],
  vercel: ["api.vercel.com"],
  sentry: ["sentry.io", "us.sentry.io", "de.sentry.io"],
  stripe: ["api.stripe.com"],
};
export class HttpFailure extends IntegrationError {
  constructor(
    readonly status: number,
    retryAfterMs?: number,
  ) {
    super(
      status === 429
        ? "rate_limit"
        : status === 401
          ? "auth_required"
          : "unavailable",
      retryAfterMs,
    );
  }
}
export class Api {
  constructor(
    readonly provider: Provider,
    private token: string,
    private fetcher: Fetcher = fetch,
    private renew?: () => Promise<string>,
  ) {}
  async request(
    path: string,
    params: Record<string, string | number | undefined> = {},
    body?: Data,
    host = hosts[this.provider][0],
    limit = 16 * 1024 * 1024,
  ) {
    if (
      !hosts[this.provider].includes(host) ||
      !path.startsWith("/") ||
      path.startsWith("//")
    )
      throw new IntegrationError("invalid_response");
    const url = new URL("https://" + host + path);
    if (url.origin !== "https://" + host)
      throw new IntegrationError("invalid_response");
    for (const [k, v] of Object.entries(params))
      if (v !== undefined) url.searchParams.set(k, String(v));
    const p = this.provider;
    if (
      body &&
      !(
        (p === "ga4" &&
          host === "analyticsdata.googleapis.com" &&
          /^\/v1beta\/properties\/\d+:runReport$/.test(path)) ||
        (p === "gsc" &&
          /^\/webmasters\/v3\/sites\/[^/]+\/searchAnalytics\/query$/.test(
            path,
          )) ||
        (p === "notion" &&
          /^\/v1\/(search|data_sources\/[a-f0-9-]+\/query)$/.test(path)) ||
        (p === "linear" &&
          path === "/graphql" &&
          /^\s*query\b/.test(body.query) &&
          !/\bmutation\b/i.test(body.query)) ||
        (p === "github" &&
          /^\/app\/installations\/\d+\/access_tokens$/.test(path))
      )
    )
      throw new IntegrationError("invalid_response");
    for (let i = 0; ; i++) {
      try {
        const response = await this.fetcher(url.href, {
          method: body ? "POST" : "GET",
          redirect: "error",
          signal: AbortSignal.timeout(30000),
          headers: {
            Authorization: (p === "linear" ? "" : "Bearer ") + this.token,
            ...(body ? { "Content-Type": "application/json" } : {}),
            ...(p === "notion" ? { "Notion-Version": "2025-09-03" } : {}),
            "User-Agent": "Manas/1",
          },
          body: body ? JSON.stringify(body) : undefined,
        });
        const reset =
          p === "asana" &&
          path === "/api/1.0/events" &&
          response.status === 412;
        if ((!response.ok && !reset) || response.redirected) {
          await response.body?.cancel();
          if (i === 0 && response.status === 401 && this.renew) {
            this.token = await this.renew();
            continue;
          }
          const after = response.headers.get("retry-after");
          const delay = after
            ? Number(after) * 1000 || Date.parse(after) - Date.now()
            : undefined;
          throw new HttpFailure(
            response.status,
            delay && delay > 0 ? delay : undefined,
          );
        }
        const reader = response.body?.getReader();
        if (!reader) throw new IntegrationError("invalid_response");
        const chunks: Uint8Array[] = [];
        let length = 0;
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          length += part.value.length;
          if (length > limit) {
            await reader.cancel();
            throw new IntegrationError("incomplete");
          }
          chunks.push(part.value);
        }
        return {
          bytes: Buffer.concat(chunks),
          headers: response.headers,
          reset,
        };
      } catch (e) {
        if (e instanceof IntegrationError) throw e;
        throw new IntegrationError("unavailable");
      }
    }
  }
  async json(...args: Parameters<Api["request"]>): Promise<Data> {
    const r = await this.request(...args);
    try {
      const value = JSON.parse(r.bytes.toString());
      if (!value || typeof value !== "object") throw Error();
      if (r.reset) return { reset: true, sync: required(value.sync), data: [] };
      return value;
    } catch {
      throw new IntegrationError("invalid_response");
    }
  }
}
