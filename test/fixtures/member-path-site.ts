import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { memberInstall, pageOrigin, ipv4 } from "./member-install.ts";
import { createPhoneKey } from "../../deploy/linux/phone-address.ts";
import { openPhoneEntrance, primaryStartupGate, publicIngressFrom, renderPublicIngress } from "../../deploy/linux/public-ingress.ts";
import { openSharedIngressFiles, withoutCapabilities } from "../../deploy/linux/shared-ingress.ts";
import type { ingressFixture } from "./linux-web2-installation.ts";
import { phoneIssuer } from "./phone-issuer.ts";
import { sharedLeaf } from "./shared-ingress.ts";

export { pageOrigin };
export const host = new URL(pageOrigin).hostname;
export const service = "https://" + ipv4;

// Serve the unmodified pack on an isolated HTTPS subdomain. Chrome maps the
// subdomain to this socket. All requests to the service go to Caddy.
export async function memberSite(f: Awaited<ReturnType<typeof ingressFixture>>, communityId: string, origin: string) {
  const name = new URL(origin).hostname;
  const publicKey = await createPhoneKey(f.ingress.dataDirectory);
  const cleanup: (() => Promise<void>)[] = [];
  const installer = await memberInstall({ after(fn) { cleanup.push(fn); } }, communityId, publicKey);
  const { site, rootCid, admission } = await installer.install();
  assert.equal(admission.canonicalOrigin, origin);
  const entrance = await sharedLeaf(f.root, "DNS:" + name, name);
  const p = publicIngressFrom({ ...f.ingress, origin, httpPort: 80, httpsPort: 443,
    tls: { kind: "hns-primary", entrance }, phone: { ipv4, publicKey, revision: 2, origins: [pageOrigin] } });
  return serveMemberSite(f, communityId, p, site, rootCid, cleanup);
}

export async function serveMemberSite(f: Awaited<ReturnType<typeof ingressFixture>>,
  communityId: string, p: ReturnType<typeof publicIngressFrom>, site: string, rootCid: string, cleanup: (() => Promise<void>)[] = []) {
  const leaf = await sharedLeaf(f.root, "DNS:" + host, host);
  const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
    ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json" };
  const gateway = createServer({ key: await readFile(leaf.tlsKeyFile), cert: await readFile(leaf.tlsCertFile) },
    async (req, res) => {
      const path = new URL(req.url!, pageOrigin).pathname;
      const file = path === "/" ? "/index.html" : path;
      const bytes = req.headers.host === host && await readFile(join(site, file)).catch(() => null);
      if (!bytes) return void res.writeHead(404).end();
      res.writeHead(200, { "Content-Type": types[extname(file)] ?? "application/octet-stream" }).end(bytes);
    });
  await writeFile(join(f.root, "server.crt"), await readFile(f.ingress.upstreamCaFile), { mode: 0o600 });
  const config = renderPublicIngress(p);
  await writeFile(p.configurationFile, config, { mode: 0o600, flag: "wx" });
  const adapted = JSON.parse(execFileSync(p.executable, ["adapt", "--config", p.configurationFile, "--adapter", "caddyfile"],
    { encoding: "utf8", env: { HOME: f.root } }));
  const { files } = await openSharedIngressFiles(p, config);
  const gate = primaryStartupGate(f.lease.directory);
  const phone = await openPhoneEntrance(p, gate.fd, f.lease, communityId);
  const issuer = await phoneIssuer(f.root, ipv4);
  issuer.state.failing = false;
  adapted.apps.tls.automation.policies.find((v: { subjects?: string[] }) => v.subjects?.includes(ipv4)).issuers[0].ca = issuer.directory;
  const [command, ...args] = withoutCapabilities("/proc/self/fd/7", ["run", "--config", "-"]);
  const child = spawn(command, args, {
    cwd: p.dataDirectory, env: { HOME: f.root, XDG_CONFIG_HOME: f.root, XDG_DATA_HOME: f.root },
    stdio: ["pipe", "ignore", "pipe", ...files.map(file => file.fd), gate.fd],
  });
  const exited = once(child, "exit");
  phone.observe(child.stderr!);
  child.stdin!.end(JSON.stringify(adapted));
  const close = async () => {
    gateway.closeAllConnections();
    gateway.close();
    if (child.exitCode === null) child.kill("SIGTERM");
    await exited;
    issuer.close();
    for (const remove of cleanup) await remove();
    await phone.close();
    gate.dispose();
    await Promise.all(files.map(file => file.close()));
  };
  try {
    await once(gateway.listen(0, "127.0.0.1"), "listening");
    const socket = gateway.address();
    assert(socket && typeof socket !== "string");
    for (let i = 0; i < 200 && !issuer.state.issued && child.exitCode === null; i++) await delay(100);
    assert(issuer.state.issued && child.exitCode === null, "IP certificate not issued");
    gate.release();
    return { rootCid, port: socket.port, marker: "/proc/self/fd/" + gate.fd + "/ready", close };
  } catch (error) { await close(); throw error; }
}
