// Disposable, locally generated leaf. No public CA or DNS authority is involved.
import { execFile } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { chmod, mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

export async function sharedLeaf(root: string, sans = "DNS:club.hns-test") {
  const dir = await mkdtemp(join(root, "redirect-"));
  const tlsCertFile = join(dir, "leaf.pem"), tlsKeyFile = join(dir, "leaf.key");
  await promisify(execFile)("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
    "-nodes", "-days", "1", "-subj", "/CN=club.hns-test",
    "-addext", "subjectAltName=" + sans, "-addext", "basicConstraints=critical,CA:FALSE",
    "-addext", "extendedKeyUsage=serverAuth", "-keyout", tlsKeyFile, "-out", tlsCertFile,
  ], { timeout: 10000, maxBuffer: 65536 });
  await chmod(tlsKeyFile, 0o600);
  await chmod(tlsCertFile, 0o600);
  const bytes = await readFile(tlsCertFile);
  const spki = new X509Certificate(bytes).publicKey.export({ type: "spki", format: "der" });
  return {
    hnsHostname: "club.hns-test",
    tlsCertFile, tlsKeyFile,
    tlsCertSha256: createHash("sha256").update(bytes).digest("hex"),
    allowedSpkiSha256: [createHash("sha256").update(spki).digest("hex")],
  };
}
