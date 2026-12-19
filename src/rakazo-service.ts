import { authorizePeer, tailnetTLS } from "./rakazo-tls";
import { randomBytes, randomUUID } from "node:crypto";
import {
  mkdir,
  lstat,
  chmod,
  unlink,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { join, dirname } from "node:path";
import {
  DeviceInstallation,
  type DeviceReceipt,
  type TailscaleRunner,
} from "./device-installation";
import { createDeviceRequestAuthorizer } from "./device-access";
import type { BrainEngine } from "./engine";
import { digest, handle, reply, retrieve, type Grant } from "./rakazo";

function bankOf(input: any) {
  if (
    typeof input.spaceId === "string" &&
    input.spaceId.trim() &&
    !input.spaceBank
  )
    return "rakazo-" + digest(input.spaceId);
  if (
    !input.spaceId &&
    typeof input.spaceBank === "string" &&
    /^rakazo-[a-f0-9]{64}$/.test(input.spaceBank)
  )
    return input.spaceBank;
  throw Error("Specify one Space ID or hashed Space bank");
}
export class RakazoService {
  private install: DeviceInstallation;
  private grants: Grant[] = [];
  private server?: Bun.Server<undefined>;
  private epoch = new AbortController();
  private pending: Promise<unknown> = Promise.resolve();
  private closed = false;
  private active = 0;
  private stats = {
    recalls: 0,
    empty: 0,
    fallback: 0,
    rejectedWrites: 0,
    denied: 0,
    totalMs: 0,
  };
  private histogram = new Uint32Array(501);
  constructor(
    private engine: BrainEngine,
    brainId: string,
    runner?: TailscaleRunner,
    private readonly useServe = false,
  ) {
    this.install = new DeviceInstallation(
      join(engine.config.stateRoot, useServe ? "rakazo-serve" : "rakazo"),
      brainId,
      runner,
    );
  }
  private get file() {
    return join(this.install.paths.root, "banks.json");
  }
  private revoke() {
    this.epoch.abort();
    this.epoch = new AbortController();
    this.grants = [];
  }
  // Requiring the original state directory and working tree prevents copying a
  // grant alongside a Git clone or a restored operational store.
  private async binding(receipt: DeviceReceipt) {
    const identities = await Promise.all(
      [this.install.paths.root, this.engine.repository.root].map(
        async (path) => {
          const info = await lstat(path);
          return [path, info.dev, info.ino, info.birthtimeMs];
        },
      ),
    );
    return digest(JSON.stringify([receipt, identities]));
  }
  private async save(grants: Grant[], receipt: DeviceReceipt) {
    const tmp = this.file + "." + randomUUID();
    await writeFile(
      tmp,
      JSON.stringify({ binding: await this.binding(receipt), grants }),
      { mode: 0o600, flag: "wx" },
    );
    await rename(tmp, this.file);
    this.revoke();
    this.grants = grants;
  }
  private renewalFailure = false;
  private renewal?: ReturnType<typeof setInterval>;
  private async listen(receipt: DeviceReceipt) {
    if (
      this.closed ||
      receipt.publicFunnel ||
      receipt.write ||
      receipt.httpsPort !== 9443
    )
      throw Error("Invalid private listener");
    if (this.useServe) {
      const root = dirname(receipt.socket);
      await mkdir(root, { recursive: true, mode: 0o700 });
      const info = await lstat(root);
      if (
        !info.isDirectory() ||
        info.uid !== process.getuid?.() ||
        info.mode & 0o077
      )
        throw Error("Unsafe socket directory");
      const old = await lstat(receipt.socket).catch(() => null);
      if (old) {
        if (!old.isSocket()) throw Error("Socket occupied");
        await unlink(receipt.socket);
      }
    }
    const gate = createDeviceRequestAuthorizer({
      grant: () => ({
        ...receipt,
        enabled: !this.closed && !!this.grants.length,
      }),
      whois: async (ip) =>
        JSON.parse(await this.install.runner(["whois", "--json", ip])),
    });
    const network = this.useServe
      ? { unix: receipt.socket }
      : await tailnetTLS(this.install.runner, receipt);
    if (this.closed) throw Error("Service stopped");
    const dispatch = async (req: Request, listener: Bun.Server<undefined>) => {
      const ip = this.useServe ? "" : (listener?.requestIP(req)?.address ?? "");
      const authorize = () =>
        this.useServe
          ? gate(req)
          : req.headers.has("tailscale-funnel-request") ||
              req.headers.has("x-forwarded-for") ||
              req.headers.get("host") !==
                receipt.hostname + ":" + receipt.httpsPort
            ? Promise.resolve(false)
            : authorizePeer(this.install.runner, receipt, ip);
      const hash = digest(req.headers.get("authorization")?.slice(7) ?? "");
      const g = this.grants.find((x) => x.keyHash === hash);
      if (!g) {
        this.stats.denied++;
        return reply(401);
      }
      if (this.active >= 16) return reply(429);
      this.active++;
      const start = Date.now(),
        signal = AbortSignal.any([
          this.epoch.signal,
          req.signal,
          AbortSignal.timeout(5000),
        ]);
      const work = handle(
        req,
        g,
        async () => !signal.aborted && (await authorize()) && !signal.aborted,
        async (r) => {
          const results = await retrieve(
            this.engine,
            g,
            r,
            signal,
            () => this.stats.fallback++,
          );
          return results;
        },
      )
        .catch(() => reply(503))
        .finally(() => this.active--);
      const response = await Promise.race([
        work,
        new Promise<Response>((resolve) =>
          signal.addEventListener("abort", () => resolve(reply(503)), {
            once: true,
          }),
        ),
      ]);
      if (response.status === 405) this.stats.rejectedWrites++;
      if ([401, 403].includes(response.status)) this.stats.denied++;
      if (
        response.ok &&
        new URL(req.url).pathname.endsWith("/memories/recall") &&
        new URL(req.url).pathname.split("/")[4] === g.spaceBank
      ) {
        const ms = Date.now() - start;
        this.stats.recalls++;
        this.stats.totalMs += ms;
        this.histogram[Math.min(500, Math.ceil(ms / 10))]++;
        if (!((await response.clone().json()) as any).results.length)
          this.stats.empty++;
      }
      return signal.aborted ? reply(503) : response;
    };
    const open = (address: typeof network) =>
      Bun.serve<undefined>({
        ...address,
        development: false,
        maxRequestBodySize: 8192,
        error: () => reply(503),
        fetch: dispatch,
      });
    let server = (this.server = open(network));
    let certificate = "tls" in network ? network.tls.cert : undefined;
    if (this.useServe) await chmod(receipt.socket, 0o600);
    else {
      this.renewal = setInterval(async () => {
        try {
          const fresh = await tailnetTLS(this.install.runner, receipt);
          if (this.server !== server || this.closed) return;
          if (fresh.hostname !== server.hostname) throw Error();
          if (certificate !== fresh.tls.cert) {
            await server.stop(true);
            if (this.server !== server || this.closed) return;
            server = this.server = open(fresh);
            certificate = fresh.tls.cert;
          }
          this.renewalFailure = false;
        } catch {
          this.renewalFailure = true;
        }
      }, 24 * 3600_000);
      this.renewal.unref();
    }
  }
  run(action: string, input: any = {}) {
    const result = this.pending.then(() => this.manage(action, input));
    this.pending = result.catch(() => {});
    return result;
  }
  private async manage(action: string, input: any): Promise<unknown> {
    const i = this.install;
    if (this.closed) throw Error("Service stopped");
    if (action === "restore") {
      const r = await i.receipt();
      if (
        !r ||
        r.phase !== "active" ||
        (this.useServe
          ? !(await i.status()).owned
          : (await i.status()).installed) ||
        r.hostname !== (await i.peers()).hostname
      )
        return;
      const stat = await lstat(this.file);
      if (
        !stat.isFile() ||
        stat.mode & 0o077 ||
        stat.uid !== process.getuid?.()
      )
        return;
      const { binding, grants } = JSON.parse(await readFile(this.file, "utf8"));
      if (
        binding !== (await this.binding(r)) ||
        !Array.isArray(grants) ||
        !grants.length ||
        !grants.every(
          (g) =>
            typeof g.approvedCommit === 'string' && /^[a-f0-9]{40}$/.test(g.approvedCommit) &&
            g.brainId === i.brainId &&
            bankOf(g) === g.spaceBank &&
            typeof g.keyHash === "string" &&
            /^[a-f0-9]{64}$/.test(g.keyHash) &&
            JSON.stringify(g.visibility) === JSON.stringify(r.visibility),
        )
      )
        return;
      await this.listen(r);
      this.grants = grants;
      return;
    }
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw Error("Expected a JSON object");
    if (action === "disable" && !Object.keys(input).length) {
      this.revoke();
      await (this.server as Bun.Server<undefined> | undefined)?.stop(true);
      this.server = undefined;
      await unlink(this.file).catch((e) => {
        if (e.code !== "ENOENT") throw e;
      });
      clearInterval(this.renewal);
      if (this.useServe) await i.disable();
      else
        await unlink(i.paths.receipt).catch((e) => {
          if (e.code !== "ENOENT") throw e;
        });
      return { enabled: false };
    }
    if (action === "status" || action === "verify") {
      const state = await i.status();
      const ready =
        !!this.server &&
        !!this.grants.length &&
        (this.useServe ? state.owned : !state.installed);
      let sum = 0;
      const p95 =
        this.histogram.findIndex(
          (n) => (sum += n) >= this.stats.recalls * 0.95,
        ) * 10;
      const projection =
        action === "verify"
          ? !!(
              await this.engine.store!.query(
                "SELECT 1 FROM brain_active_projection_runs WHERE tenant_id='local' AND brain_id=$1",
                [i.brainId],
              )
            ).length
          : undefined;
      let protocol: boolean | undefined;
      if (action === "verify" && ready) {
        // The bearer is intentionally unrecoverable. Exercise the same handler
        // with a disposable credential and probe the socket without credentials.
        const key = randomBytes(32).toString("hex");
        const fixture = { ...this.grants[0], keyHash: digest(key) };
        const probe = (path: string, method = "GET") =>
          handle(
            new Request("http://localhost/v1/default/banks" + path, {
              method,
              headers: { authorization: "Bearer " + key },
            }),
            fixture,
            async () => true,
            async () => {
              throw Error();
            },
          );
        const rejected = this.useServe
          ? await fetch("http://localhost/v1/default/banks?limit=1", {
              unix: i.paths.socket,
              signal: AbortSignal.timeout(1000),
            })
          : await this.server!.fetch(
              new Request("https://localhost/v1/default/banks?limit=1"),
            );
        protocol =
          rejected.status === 401 &&
          (await probe("?limit=1")).ok &&
          (await probe("/" + fixture.spaceBank + "/config")).ok &&
          (await probe("/other/config")).status === 403 &&
          (await probe("/" + fixture.spaceBank + "/memories", "POST"))
            .status === 405;
      }
      return {
        ready,
        protocol,
        readOnly: true,
        queryRetention: false,
        conversationSync: false,
        localEmbeddingsConfigured:
          this.engine.config.providers?.embedding?.privacy === "local",
        projection,
        owned: ready,
        certificateRenewalFailed: this.renewalFailure,
        brainId: i.brainId,
        spaces: this.grants.map((g) => g.spaceBank),
        approvedCommits: Object.fromEntries(this.grants.map(g => [g.spaceBank, g.approvedCommit])),
        devices: state.receipt?.deviceIds,
        visibility: state.receipt?.visibility,
        connectivity: "unconfirmed",
        stats: {
          ...this.stats,
          p95Ms: p95,
          averageMs: this.stats.totalMs / (this.stats.recalls || 1),
        },
      };
    }
    if (action === "approve-page") {
      const spaceBank = bankOf(input);
      const grant = this.grants.find(g => g.spaceBank === spaceBank);
      const receipt = await i.receipt();
      const { expectedCommit, approvedCommit, path } = input;
      if (!grant?.approvedCommit || grant.approvedCommit !== expectedCommit ||
          !this.server || receipt?.phase !== "active" ||
          typeof approvedCommit !== "string" || !/^[a-f0-9]{40}$/.test(approvedCommit) ||
          typeof path !== "string" || !path ||
          Object.keys(input).some(k => !["spaceId", "spaceBank", "expectedCommit", "approvedCommit", "path"].includes(k)))
        throw Error("Specify the active Space, its current approval, a reviewed commit and one page path");
      const repo = this.engine.repository;
      const before = await repo.snapshot(expectedCommit);
      const after = await repo.snapshot(approvedCommit);
      const previous = new Map(before.pages.map(p => [p.id, JSON.stringify(p)]));
      const changes = after.pages.filter(p => previous.get(p.id) !== JSON.stringify(p));
      const page = changes[0];
      if (before.brainId !== i.brainId || after.brainId !== i.brainId ||
          before.commit !== expectedCommit || after.commit !== approvedCommit ||
          after.repositoryId !== before.repositoryId ||
          JSON.stringify(before.settings) !== JSON.stringify(after.settings) ||
          changes.length !== 1 || !page || page.path !== path || page.deleted || page.stale ||
          previous.has(page.id) || after.pages.length !== before.pages.length + 1 ||
          page.accessLabels?.some(label => !grant.visibility.includes(label)) ||
          (await repo.head()) !== approvedCommit)
        throw Error("Approval requires exactly one new visible page at the reviewed HEAD");
      await this.save(this.grants.map(g => g === grant ? { ...g, approvedCommit } : g), receipt);
      return { spaceBank, approvedCommit, path };
    }
    if (
      !["preview", "enable", "rotate-key", "disable"].includes(action) ||
      Object.keys(input).some(
        (k) =>
          ![
            "approvedCommit",
            "spaceId",
            "spaceBank",
            "deviceIds",
            "visibility",
            "brainId",
          ].includes(k),
      ) ||
      (input.brainId !== undefined && input.brainId !== i.brainId)
    )
      throw Error("Invalid Rakazo settings");
    const spaceBank = bankOf(input);
    const prior = this.grants.find((g) => g.spaceBank === spaceBank);
    const others = this.grants.filter((g) => g !== prior);
    if (action === "disable") {
      if (!prior) throw Error("Unknown Space");
      if (!others.length) return this.manage("disable", {});
      await this.save(others, (await i.receipt())!);
      return { revoked: spaceBank };
    }
    if ((action === "rotate-key" && !prior) || (action === "enable" && prior))
      throw Error("Check existing Space grants");
    const approvedCommit = prior?.approvedCommit ?? input.approvedCommit;
    if (action !== "preview" || approvedCommit !== undefined) {
      if (typeof approvedCommit !== "string" || !/^[a-f0-9]{40}$/.test(approvedCommit) ||
          (input.approvedCommit !== undefined && input.approvedCommit !== approvedCommit))
        throw Error("Specify the exact approved brain commit. Rotation cannot change scope.");
      const snap = await this.engine.repository.snapshot(approvedCommit);
      if (snap.brainId !== i.brainId || snap.commit !== approvedCommit) throw Error("Invalid approved snapshot");
    }
    const current = await i.receipt();
    if (!this.server && current?.phase === "active" && action !== "preview")
      throw Error(
        "Review and disable the inactive grant before reprovisioning",
      );
    const settings = {
      deviceIds: input.deviceIds ?? current?.deviceIds,
      visibility: input.visibility ?? current?.visibility ?? ["personal"],
      httpsPort: 9443,
    };
    const plan = await i.preview(settings);
    const { conflict, receipt } = plan;
    const url = this.useServe ? plan.url : new URL(plan.url).origin;
    if (action === "preview") return { url, conflict, spaceBank, receipt };
    if (conflict) throw Error("Listener conflict");
    let active = current;
    if (this.server) {
      if (
        (this.useServe && !plan.owned) ||
        !active ||
        JSON.stringify({ ...receipt, phase: "active" }) !==
          JSON.stringify(active)
      )
        throw Error("All Spaces must share the verified server and visibility");
    } else {
      await unlink(this.file).catch((e) => {
        if (e.code !== "ENOENT") throw e;
      });
      try {
        if (this.useServe)
          active = await i.enable(settings, (r) => this.listen(r));
        else {
          await this.listen(receipt);
          active = { ...receipt, phase: "active" };
          await i.save(active);
        }
      } catch (e) {
        await (this.server as Bun.Server<undefined> | undefined)?.stop(true);
        this.server = undefined;
        throw e;
      }
    }
    const key = "rakazo_key_" + randomBytes(32).toString("base64url");
    await this.save(
      [
        ...others,
        {
          spaceBank,
          brainId: i.brainId,
          visibility: active.visibility,
          approvedCommit,
          keyHash: digest(key),
        },
      ],
      active,
    );
    return { url, spaceBank, key };
  }
  async close() {
    this.closed = true;
    clearInterval(this.renewal);
    this.revoke();
    await this.pending;
    await (this.server as Bun.Server<undefined> | undefined)?.stop(true);
    this.revoke();
  }
}
