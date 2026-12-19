const service = "com.manas.fathom.personal.v1";
const account = "personal";
type Runner = (input: string) => Promise<{ code: number; stdout: string }>;
async function native(input: string) {
 if (process.platform !== "darwin") throw new Error("Fathom credentials require macOS Keychain");
 const child = Bun.spawn(["/usr/bin/security", "-i"], { stdin: new Blob([input]), stdout: "pipe", stderr: "ignore" });
 const stdout = await new Response(child.stdout).text();
 return { code: await child.exited, stdout: stdout.trim() };
}
export class MacFathomCredentialStore {
 constructor(private readonly runner: Runner = native) {}
 async run(input: string) { return this.runner(input); }
 async put(key: string) {
  if (!key || key.length > 4096 || key.includes("\n") || key.includes("\r")) throw new Error("invalid Fathom API key");
  const encoded = Buffer.from(key).toString("base64");
  const result = await this.run(`add-generic-password -U -s ${service} -a ${account} -w ${encoded}\nfind-generic-password -s ${service} -a ${account} -w\n`);
  if (result.code !== 0 || result.stdout.trim() !== encoded) throw new Error("Keychain verification failed");
 }
 async get() {
  const result = await this.run(`find-generic-password -s ${service} -a ${account} -w\n`);
  if (result.code === 44) throw Object.assign(new Error("Fathom API key is unavailable in Keychain"), { code: "credential_not_found", retryable: false });
  if (result.code !== 0) throw new Error("Fathom Keychain access failed");
  try { const encoded = result.stdout.trim(); if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error(); const key = Buffer.from(encoded, "base64").toString("utf8"); if (!key || key.length > 4096 || Buffer.from(key).toString("base64") !== encoded) throw new Error(); return key; } catch { throw new Error("Fathom API key is invalid in Keychain"); }
 }
 async remove() {
  const result = await this.run(`delete-generic-password -s ${service} -a ${account}\n`);
  if (result.code !== 0 && result.code !== 44) throw new Error("Fathom Keychain removal failed");
 }
}
