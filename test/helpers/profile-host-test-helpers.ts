// Test-only helpers moved out of production `services/pirate-profile-host.ts`:
//  - `InMemoryProfileHostLookup`: in-memory double implementing ProfileHostLookupPort
//  - `fetchDaneVerifiedHttps`: TLS 1.3 DANE-EE + exact-name hostname test client
import { createHash, X509Certificate } from "node:crypto";
import { checkServerIdentity, connect as tlsConnect } from "node:tls";
import { getAddress } from "viem";
import { parseProfileHostname } from "../../packages/community-names/profile-host-certs.ts";
import type {
  ClaimedNameLink,
  MemberProfileSummary,
  ProfileHostLookupPort,
} from "../../services/pirate-profile-host.ts";

/** In-memory test double for ProfileHostLookupPort (takes `(tld, label)` and never a wallet). */
export class InMemoryProfileHostLookup implements ProfileHostLookupPort {
  readonly #claims = new Map<string, ClaimedNameLink>();
  readonly #profiles = new Map<string, MemberProfileSummary>();
  readonly #blockedAuthors = new Set<string>();

  #key(tld: string, label: string): string {
    return `${tld.trim().toLowerCase()}|${label.trim().toLowerCase()}`;
  }

  registerClaimedName(link: ClaimedNameLink): void {
    const tld = link.tld.trim().toLowerCase();
    const label = link.label.trim().toLowerCase();
    this.#claims.set(this.#key(tld, label), {
      ...link,
      tld,
      label,
      claimedWallet: getAddress(link.claimedWallet),
    });
  }

  setProfile(authorId: string, profile: MemberProfileSummary): void {
    this.#profiles.set(authorId, structuredClone(profile));
  }

  setBlocked(authorId: string, blocked: boolean): void {
    if (blocked) this.#blockedAuthors.add(authorId);
    else this.#blockedAuthors.delete(authorId);
  }

  async findClaimedName(tld: string, label: string): Promise<ClaimedNameLink | null> {
    return this.#claims.get(this.#key(tld, label)) ?? null;
  }

  async readPublicProfile(authorId: string): Promise<MemberProfileSummary | null> {
    if (this.#blockedAuthors.has(authorId)) return null;
    return this.#profiles.get(authorId) ?? null;
  }

  hostedOwnersForTld(tld: string): Map<string, string> {
    const normalizedTld = tld.trim().toLowerCase();
    const out = new Map<string, string>();
    for (const link of this.#claims.values()) {
      if (link.tld === normalizedTld && !this.#blockedAuthors.has(link.authorId)) {
        out.set(link.label, link.claimedWallet.toLowerCase());
      }
    }
    return out;
  }
}

export interface DaneHttpsResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  peerSpkiSha256: string;
  peerSan: string | undefined;
  tlsProtocol: string | null;
}

/** Handshake/DANE HTTPS client helper for tests: connects to a resolved IP, enforces TLS 1.3,
 * verifies exact hostname identity (`tls.checkServerIdentity` and `X509Certificate.checkHost`
 * with wildcards disabled), verifies the peer DER SPKI SHA-256 matches the DNSSEC-verified
 * `TLSA 3 1 1` record, and reads the HTTP response. */
export async function fetchDaneVerifiedHttps(options: {
  connectHost: string;
  connectPort: number;
  hostname: string;
  expectedTlsaRecords: readonly string[];
  path?: string;
  accept?: string;
  hostHeader?: string;
  timeoutMs?: number;
}): Promise<DaneHttpsResult> {
  const parsed = parseProfileHostname(options.hostname);
  if (!parsed) throw new Error(`invalid_hostname: ${options.hostname}`);
  const expectedPins = new Set(
    options.expectedTlsaRecords
      .map((raw) => raw.trim().toLowerCase().replace(/\s+/g, " "))
      .filter((r) => r.startsWith("3 1 1 "))
      .map((r) => r.slice("3 1 1 ".length)),
  );
  if (expectedPins.size === 0) {
    throw new Error("dane_tlsa_pin_required");
  }

  return new Promise<DaneHttpsResult>((resolve, reject) => {
    const socket = tlsConnect({
      host: options.connectHost,
      port: options.connectPort,
      servername: parsed.hostname,
      rejectUnauthorized: false, // Self-signed DANE-EE leaf; verified explicitly below!
      minVersion: "TLSv1.3",
      ALPNProtocols: ["http/1.1"],
    });
    const timer = setTimeout(() => {
      socket.destroy(new Error("dane_https_timeout"));
    }, options.timeoutMs ?? 10_000);

    const fail = (err: Error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };

    socket.once("error", fail);
    socket.once("secureConnect", () => {
      try {
        const peer = socket.getPeerCertificate(true);
        if (!peer || !peer.raw || peer.raw.length === 0) {
          throw new Error("dane_missing_peer_cert");
        }
        const hostErr = checkServerIdentity(parsed.hostname, peer);
        if (hostErr) {
          throw new Error(`dane_hostname_mismatch: ${hostErr.message}`);
        }
        const x509 = new X509Certificate(peer.raw);
        if (x509.checkHost(parsed.hostname, { wildcards: false, subject: "never" }) === undefined) {
          throw new Error(`dane_exact_hostname_mismatch: ${parsed.hostname}`);
        }
        const spkiDer = x509.publicKey.export({ format: "der", type: "spki" });
        if (!spkiDer || spkiDer.length === 0) {
          throw new Error("dane_missing_peer_spki");
        }
        const peerSpkiSha256 = createHash("sha256").update(spkiDer).digest("hex");
        if (!expectedPins.has(peerSpkiSha256)) {
          throw new Error(`dane_tlsa_mismatch: peer=${peerSpkiSha256}`);
        }

        const reqPath = options.path ?? "/";
        const hostHdr = options.hostHeader ?? parsed.hostname;
        const acceptHdr = options.accept ?? "text/html, application/xhtml+xml";
        socket.write(
          `GET ${reqPath} HTTP/1.1\r\nHost: ${hostHdr}\r\nAccept: ${acceptHdr}\r\nConnection: close\r\n\r\n`,
        );

        const chunks: Buffer[] = [];
        socket.on("data", (chunk: Buffer) => chunks.push(chunk));
        socket.once("end", () => {
          clearTimeout(timer);
          const raw = Buffer.concat(chunks).toString("utf8");
          const sep = raw.indexOf("\r\n\r\n");
          if (sep === -1) {
            reject(new Error("dane_malformed_http_response"));
            return;
          }
          const headerBlock = raw.slice(0, sep).split("\r\n");
          const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(headerBlock[0] ?? "");
          if (!statusMatch) {
            reject(new Error("dane_malformed_http_status"));
            return;
          }
          const headers: Record<string, string> = {};
          for (const line of headerBlock.slice(1)) {
            const idx = line.indexOf(":");
            if (idx > 0) {
              headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
            }
          }
          resolve({
            status: Number(statusMatch[1]),
            headers,
            body: raw.slice(sep + 4),
            peerSpkiSha256,
            peerSan: peer.subjectaltname,
            tlsProtocol: socket.getProtocol(),
          });
        });
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}
