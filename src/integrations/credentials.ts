import type { GoogleCredential } from "../sources/google-oauth";
import { IntegrationError, type Provider } from "./types";
export type Credential = {
  provider: Provider;
  google?: GoogleCredential;
  token?: string;
  team?: string;
  region?: string;
  organization?: string;
  app?: string;
  installation?: string;
  privateKey?: string;
  expires?: string;
};
export interface Vault {
  get(name: string): Promise<Credential>;
  put(name: string, credential: Credential): Promise<void>;
  remove(name: string): Promise<void>;
}
function entry(name: string) {
  if (
    process.platform !== "darwin" ||
    !/^([a-f0-9]{64}|setup-[a-f0-9-]{36})$/.test(name)
  )
    throw new Error("Integration credentials require macOS Keychain");
  return { service: "com.manas.integrations.v1", name };
}
export const keychain: Vault = {
  async get(name) {
    const value = await Bun.secrets.get(entry(name));
    if (!value) throw new IntegrationError("auth_required");
    try {
      return JSON.parse(value);
    } catch {
      throw new IntegrationError("auth_required");
    }
  },
  async put(name, c) {
    const value = JSON.stringify(c);
    await Bun.secrets.set({ ...entry(name), value });
    if ((await Bun.secrets.get(entry(name))) !== value)
      throw new Error("Keychain verification failed");
  },
  async remove(name) {
    await Bun.secrets.delete(entry(name));
  },
};
const locks = new Map<string, Promise<void>>();
export async function serialized<T>(
  id: string,
  run: () => Promise<T>,
): Promise<T> {
  const prior = locks.get(id);
  let release!: () => void;
  const next = new Promise<void>((r) => (release = r));
  locks.set(id, next);
  await prior;
  try {
    return await run();
  } finally {
    release();
    if (locks.get(id) === next) locks.delete(id);
  }
}
