// One service start on the real ports 80 and 443. Its parent gives it a private
// network namespace, a port floor and the capability of the installed unit.
import { X509Certificate } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { connect } from "node:tls";
import { startPublicIngress } from "../../deploy/linux/public-ingress.ts";
import { ingressFixture } from "./linux-web2-installation.ts";
import { sharedLeaf } from "./shared-ingress.ts";

const f = await ingressFixture();
try {
  const hnsRedirect = await sharedLeaf(f.root, "DNS:club.18p", "club.18p");
  const edge = await startPublicIngress({ ...f.ingress, hnsRedirect, origin: "https://community.test", httpPort: 80, httpsPort: 443,
    tls: { kind: "public-acme", directory: "https://127.0.0.1:1/directory" } }, f.lease, () => f.lease.assertHeld());
  try {
    /** The certificate that a visitor of the name is offered, if any. */
    const offered = await new Promise<string | null>(resolve => {
      const socket = connect({ host: "127.0.0.1", port: 443, servername: "club.18p", rejectUnauthorized: false }, () => {
        resolve(new X509Certificate(socket.getPeerCertificate().raw).subjectAltName ?? "");
        socket.destroy();
      }).once("error", () => resolve(null));
    });
    const sets = (text: string) => Object.fromEntries([...text.matchAll(/^(Cap(?:Inh|Prm|Eff|Amb)):\s*(\w+)$/gm)].map(row => [row[1], row[2]]));
    const names = await Promise.all((await readdir(f.lease.directory)).map(async name =>
      JSON.parse(await readFile(join(f.lease.directory, name), "utf8"))));
    process.stdout.write(JSON.stringify({
      floor: Number(await readFile("/proc/sys/net/ipv4/ip_unprivileged_port_start", "utf8")), offered,
      service: sets(await readFile("/proc/self/status", "utf8")),
      caddy: sets(await readFile(`/proc/${edge.identity.hostPid}/status`, "utf8")),
      disabled: names.filter(row => row.phase === "public-ingress-redirect-disabled").map(row => row.facts),
    }) + "\n");
  } finally { await edge.stop(); }
} finally { await f.close(); }
