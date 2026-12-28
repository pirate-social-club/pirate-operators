import { X509Certificate } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/** When the certificate for the server's address became late, for the owner's bell, or null.
 * Caddy renews it halfway through its life and keeps trying after a failure. With less than a
 * third left (about two days of six and a half) the renewal is not merely due: it has failed for
 * a day, and the old certificate still works. A renewed one ends this by itself. Before the
 * first certificate there is nothing to renew. */
export async function phoneCertificateLateAt(dataDirectory: string, ipv4: string, now = Date.now()): Promise<number | null> {
  // Caddy keeps one folder for each issuer.
  const root = join(dataDirectory, "certificates");
  let newest: X509Certificate | undefined;
  for (const issuer of await readdir(root).catch(() => [])) {
    try {
      const leaf = new X509Certificate(await readFile(join(root, issuer, ipv4, ipv4 + ".crt")));
      if (!newest || leaf.validToDate > newest.validToDate) newest = leaf;
    } catch {} // Another name's issuer, or a file that Caddy replaces.
  }
  if (!newest) return null;
  const end = newest.validToDate.getTime();
  const lateAt = Math.floor(end - (end - newest.validFromDate.getTime()) / 3);
  return now > lateAt ? lateAt : null;
}
