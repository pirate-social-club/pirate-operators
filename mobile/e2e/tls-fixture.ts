// Fresh ephemeral test CA and leaf server certificate for Stage 1 E2E (SAN: DNS:listener.test).
// Private keys stay in a disposable run directory and are never embedded in any APK.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface EphemeralTlsMaterial {
  readonly hostname: string;
  readonly caDerB64: string;
  readonly caPem: string;
  readonly serverCertPem: string;
  readonly serverKeyPem: string;
}

export function createEphemeralTls(hostname = "listener.test"): EphemeralTlsMaterial {
  const dir = mkdtempSync(join(tmpdir(), "pirate-e2e-tls-"));
  try {
    const caKey = join(dir, "ca.key.pem");
    const caCert = join(dir, "ca.cert.pem");
    const caDer = join(dir, "ca.cert.der");
    const srvKey = join(dir, "srv.key.pem");
    const srvCsr = join(dir, "srv.csr.pem");
    const srvCert = join(dir, "srv.cert.pem");
    const caExt = join(dir, "ca.ext");
    const srvExt = join(dir, "srv.ext");

    writeFileSync(
      caExt,
      [
        "[v3_ca]",
        "basicConstraints = critical, CA:TRUE, pathlen:0",
        "keyUsage = critical, keyCertSign, cRLSign",
        "subjectKeyIdentifier = hash",
        "",
      ].join("\n"),
    );
    writeFileSync(
      srvExt,
      [
        "[v3_srv]",
        "basicConstraints = critical, CA:FALSE",
        "keyUsage = critical, digitalSignature, keyEncipherment",
        "extendedKeyUsage = serverAuth",
        `subjectAltName = DNS:${hostname}`,
        "authorityKeyIdentifier = keyid,issuer",
        "",
      ].join("\n"),
    );

    // Ephemeral P-256 root CA
    execFileSync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", caKey], {
      stdio: "pipe",
    });
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-new", "-sha256", "-days", "2",
        "-key", caKey,
        "-subj", `/CN=Pirate E2E Test CA ${Date.now()}`,
        "-config", caExt, "-extensions", "v3_ca",
        "-out", caCert,
      ],
      { stdio: "pipe" },
    );
    execFileSync("openssl", ["x509", "-in", caCert, "-outform", "DER", "-out", caDer], {
      stdio: "pipe",
    });

    // Leaf server cert signed by the ephemeral CA with exact SAN
    execFileSync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", srvKey], {
      stdio: "pipe",
    });
    execFileSync(
      "openssl",
      ["req", "-new", "-key", srvKey, "-subj", `/CN=${hostname}`, "-out", srvCsr],
      { stdio: "pipe" },
    );
    execFileSync(
      "openssl",
      [
        "x509", "-req", "-sha256", "-days", "2",
        "-in", srvCsr,
        "-CA", caCert, "-CAkey", caKey, "-CAcreateserial",
        "-extfile", srvExt, "-extensions", "v3_srv",
        "-out", srvCert,
      ],
      { stdio: "pipe" },
    );

    const caDerBytes = readFileSync(caDer);
    const caDerB64 = caDerBytes.toString("base64url");
    return {
      hostname,
      caDerB64,
      caPem: readFileSync(caCert, "utf8"),
      serverCertPem: readFileSync(srvCert, "utf8"),
      serverKeyPem: readFileSync(srvKey, "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
