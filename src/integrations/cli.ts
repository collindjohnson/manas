import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { authorizeGoogleAccount } from "../sources/google-authorization";
import { keychain, type Credential, type Vault } from "./credentials";
import { providerNames, type Provider, type Resource } from "./types";

async function ask(label: string, hidden = false): Promise<string> {
  const tty = process.stdin;
  if (!tty.isTTY || !tty.setRawMode)
    throw Error("Use an interactive terminal for integration setup");
  process.stderr.write(label + " ");
  tty.setRawMode(true);
  try {
    return await new Promise<string>((resolve, reject) => {
      let value = "";
      function stop() {
        tty.off("data", read);
        tty.pause();
      }
      function read(chunk: Buffer) {
        for (const ch of chunk.toString()) {
          if (ch === "\u0003" || ch === "\u0004") {
            stop();
            reject(Error("Cancelled"));
            return;
          }
          if (ch === "\r" || ch === "\n") {
            stop();
            resolve(value.trim());
            return;
          }
          if (ch === "\x7f" || ch === "\b") {
            if (value && !hidden) process.stderr.write("\b \b");
            value = value.slice(0, -1);
          } else if (ch >= " " && value.length < 8192) {
            value += ch;
            if (!hidden) process.stderr.write(ch);
          }
        }
      }
      tty.on("data", read);
      tty.resume();
    });
  } finally {
    tty.setRawMode(false);
    process.stderr.write("\n");
  }
}
async function chooseFile() {
  try {
    const { stdout } = await promisify(execFile)("/usr/bin/osascript", [
      "-e",
      "POSIX path of (choose file)",
    ]);
    const file = Bun.file(stdout.trim());
    if (file.size > 65536) throw Error();
    return await file.text();
  } catch {
    throw Error("Could not read the selected credential file");
  }
}
type Ask = typeof ask;
async function collect(provider: Provider, prompt: Ask): Promise<Credential> {
  if (provider === "drive" || provider === "ga4" || provider === "gsc") {
    const email = await prompt("Google account email");
    process.stderr.write("Choose the Google Desktop OAuth client JSON file.\n");
    let client;
    try {
      const { installed } = JSON.parse(await chooseFile());
      client = {
        clientId: installed.client_id,
        clientSecret: installed.client_secret,
      };
    } catch {
      throw Error("Choose a valid Desktop OAuth client file");
    }
    return {
      provider,
      google: await authorizeGoogleAccount({
        client,
        email,
        services: [provider],
      }),
    };
  }
  if (provider === "github") {
    const app = await prompt("GitHub App ID"),
      installation = await prompt("Installation ID");
    process.stderr.write("Choose the GitHub App private key file.\n");
    return { provider, app, installation, privateKey: await chooseFile() };
  }
  const extra =
    provider === "sentry"
      ? {
          organization: await prompt("Organization slug"),
          region: await prompt("Region (us, de or global)"),
        }
      : provider === "vercel"
        ? {
            team: await prompt("Team ID"),
            expires: await prompt("Token expiry date (optional)"),
          }
        : {};
  const token = await prompt(provider + " read credential (hidden)", true);
  if (!token || /\s/.test(token)) throw Error("Invalid credential");
  return { provider, token, ...extra };
}
const kinds: Record<Provider, string[]> = {
  drive: ["folder", "drive"],
  ga4: ["property"],
  gsc: ["site"],
  stripe: ["account"],
  github: ["repo"],
  asana: ["project"],
  notion: ["page", "database"],
  linear: ["team", "project"],
  vercel: ["project"],
  sentry: ["project"],
};
type Call = (
  operation: string,
  input: Record<string, unknown>,
) => Promise<unknown>;
export async function integrationCli(
  args: string[],
  call: Call,
  io: {
    prompt?: Ask;
    vault?: Vault;
    collect?: typeof collect;
    show?: (x: unknown) => void;
  } = {},
) {
  const [p, action, ...rest] = args,
    provider = p as Provider;
  if (!providerNames.includes(provider))
    throw Error("Choose a provider from " + providerNames.join(", "));
  const allowed: Record<string, string[]> = {
    setup: [],
    connect: ["name"],
    discover: ["connection"],
    select: [
      "connection",
      "as",
      "client",
      ...kinds[provider],
      ...(provider === "sentry" ? ["environment"] : []),
      ...(provider === "stripe" ? ["live"] : []),
    ],
    sync: ["source", "dry-run", "from", "to"],
    status: ["source", "connection"],
    schedule: ["source", "daily", "off"],
    disconnect: ["connection"],
  };
  if (!Object.hasOwn(allowed, action))
    throw Error(
      "Choose setup, connect, discover, select, sync, schedule, status or disconnect",
    );
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i].slice(2);
    if (
      !rest[i].startsWith("--") ||
      !["json", ...allowed[action]].includes(flag) ||
      flags.has(flag)
    )
      throw Error("Unsupported or duplicate integration flag");
    const value = ["json", "daily", "off", "dry-run", "live"].includes(flag)
      ? "true"
      : rest[++i];
    if (!value || value.startsWith("--")) throw Error("Missing flag value");
    flags.set(flag, value);
  }
  const need = (key: string) => {
    const value = flags.get(key);
    if (!value) throw Error("Missing --" + key);
    return value;
  };
  const prompt = io.prompt ?? ask,
    vault = io.vault ?? keychain,
    show = io.show ?? ((x) => console.error(JSON.stringify(x, null, 2)));
  const send = (name: string, data: Record<string, unknown>) =>
    call("integrations." + name, { provider, ...data });
  if (action === "setup" || action === "connect") {
    const connection =
      action === "setup" ? await prompt("Connection name") : need("name");
    await send("status", {});
    const credential = await (io.collect ?? collect)(provider, prompt);
    const ticket = "setup-" + crypto.randomUUID();
    let result;
    try {
      await vault.put(ticket, credential);
      result = await send("connect", { name: connection, ticket });
    } finally {
      await vault.remove(ticket);
    }
    if (action === "connect") return result;
    const discovery = (await send("discover", { connection })) as {
      resources: Resource[];
    };
    show(discovery);
    const kind =
      kinds[provider].length === 1
        ? kinds[provider][0]
        : await prompt("Resource kind (" + kinds[provider].join(", ") + ")");
    const resource = await prompt("Resource ID"),
      client = await prompt("Client alias"),
      source = await prompt("Source alias");
    const live =
      provider === "stripe" &&
      (await prompt("Type LIVE to select a live Stripe account")) === "LIVE";
    const environment =
      provider === "sentry" ? await prompt("Environment (optional)") : "";
    await send("select", {
      connection,
      kind,
      resource,
      client,
      alias: source,
      ...(live ? { live } : {}),
      ...(environment ? { environment } : {}),
    });
    show(await send("sync", { source, dryRun: true }));
    if (
      (await prompt(
        "Import now and enable daily sync after success? [y/N]",
      )) !== "y"
    )
      return { cancelled: true, source };
    return send("sync", { source, daily: true });
  }
  if (action === "select") {
    const choices = kinds[provider].filter((k) => flags.has(k));
    if (choices.length !== 1) throw Error("Choose exactly one resource");
    return send(action, {
      connection: need("connection"),
      kind: choices[0],
      resource: need(choices[0]),
      client: need("client"),
      alias: need("as"),
      ...(flags.has("environment") ? { environment: need("environment") } : {}),
      ...(flags.has("live") ? { live: true } : {}),
    });
  }
  if (action === "disconnect") {
    const connection = need("connection");
    show(await send(action, { connection }));
    if (
      (await prompt("Type the connection name to archive these selections")) !==
      connection
    )
      return { cancelled: true };
    return send(action, { connection, confirm: true });
  }
  if (action === "schedule") {
    if (flags.has("daily") === flags.has("off"))
      throw Error("Choose --daily or --off");
    return send(action, {
      source: need("source"),
      enabled: flags.has("daily"),
    });
  }
  if (action === "sync")
    return send(action, {
      source: need("source"),
      dryRun: flags.has("dry-run"),
      ...(flags.has("from") || flags.has("to")
        ? { from: need("from"), to: need("to") }
        : {}),
    });
  flags.delete("json");
  if (action === "discover") need("connection");
  return send(action, Object.fromEntries(flags));
}
