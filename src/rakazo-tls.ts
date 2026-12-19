import { isIPv4 } from "node:net";
import { X509Certificate } from "node:crypto";
import type { DeviceReceipt, TailscaleRunner } from "./device-installation";

function tailnet(ip: string) {
  return (
    isIPv4(ip) &&
    ip.startsWith("100.") &&
    Number(ip.split(".")[1]) >= 64 &&
    Number(ip.split(".")[1]) < 128
  );
}
export async function authorizePeer(
  run: TailscaleRunner,
  r: DeviceReceipt,
  ip: string,
) {
  if (!tailnet(ip)) return false;
  const { Node: n } = JSON.parse(await run(["whois", "--json", ip]));
  // Modern Tailscale omits MachineAuthorized for approved peers.
  return (
    !!n &&
    n.MachineAuthorized !== false &&
    !n.Expired &&
    n.Addresses?.includes(ip + "/32") &&
    r.deviceIds.includes(n.StableID)
  );
}
export async function tailnetTLS(run: TailscaleRunner, r: DeviceReceipt) {
  const status = JSON.parse(await run(["status", "--json"]));
  const hostname = status.Self.DNSName.replace(/\.$/, "").toLowerCase();
  const ip = status.Self.TailscaleIPs.find(tailnet);
  if (!ip || status.BackendState !== "Running" || hostname !== r.hostname)
    throw Error("Private Tailscale address unavailable");
  const pem = await run([
    "cert",
    "--min-validity=168h",
    "--cert-file=-",
    "--key-file=-",
    hostname,
  ]);
  const key = pem.match(
    /-----BEGIN (?:EC |RSA )?PRIVATE KEY-----[\s\S]+?-----END (?:EC |RSA )?PRIVATE KEY-----/,
  )?.[0];
  const cert = pem
    .match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)
    ?.join("\n");
  if (!key || !cert || !new X509Certificate(cert).checkHost(hostname))
    throw Error("Invalid tailnet certificate");
  return { hostname: ip, port: r.httpsPort, tls: { key, cert } };
}
