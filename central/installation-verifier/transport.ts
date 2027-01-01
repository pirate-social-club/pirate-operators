import { once } from "node:events";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { isIP } from "node:net";
import type { TLSSocket } from "node:tls";
import { canonicalizeIpAddress } from "../../packages/community-names/hns-ds-lifecycle.ts";
import {
  assertPublicIpv4,
  MAX_READBACK_BYTES,
  refuse,
  spkiSha256FromX509,
  verifyPeerLeafCertificate,
} from "./safety.ts";
import type {
  PinnedDestinationRequest,
  PinnedInstallationTransport,
  PinnedTlsResponse,
} from "./types.ts";

export interface PinnedTlsConnectOptions {
  host: string;
  port: 443;
  servername: string;
  minVersion: "TLSv1.3";
  rejectUnauthorized: true;
  signal: AbortSignal;
  ca?: string;
}

export type PinnedTlsConnector = (options: PinnedTlsConnectOptions) => TLSSocket;

/** Build a pinned HTTPS transport over an explicitly supplied TLS connector.
 * Connects directly to the already approved public IPv4 address, verifies TLS
 * 1.3, peer address, leaf certificate and SPKI before issuing a single
 * HTTP/1.1 GET on that exact socket with no redirects or connection pooling. */
export function createPinnedTlsTransport(options: {
  connectTls: PinnedTlsConnector;
  clock?: () => number;
  caForTarget?: (target: PinnedDestinationRequest) => string | undefined;
}): PinnedInstallationTransport {
  refuse(typeof options.connectTls === "function", 500, "transport_connector_required");
  const clock = options.clock ?? (() => Math.floor(Date.now() / 1000));

  return {
    async read(target: PinnedDestinationRequest): Promise<PinnedTlsResponse> {
      const pinnedIpv4 = assertPublicIpv4(target.ipv4, "destination_not_public");
      refuse(target.port === 443, 503, "destination_port_invalid");
      refuse(
        target.path.startsWith("/.well-known/pirate-community.json?") && !target.path.includes("\r") && !target.path.includes("\n"),
        503,
        "challenge_path_invalid",
      );
      refuse(
        Number.isSafeInteger(target.maxBytes) && target.maxBytes > 0 && target.maxBytes <= MAX_READBACK_BYTES,
        503,
        "readback_limit_invalid",
      );
      target.signal.throwIfAborted();

      const ca = options.caForTarget?.(target);
      const socket = options.connectTls({
        host: pinnedIpv4,
        port: 443,
        servername: target.hostname,
        minVersion: "TLSv1.3",
        rejectUnauthorized: true,
        signal: target.signal,
        ...(ca ? { ca } : {}),
      });

      try {
        await once(socket, "secureConnect", { signal: target.signal });
        target.signal.throwIfAborted();

        const protocol = socket.getProtocol();
        refuse(socket.authorized === true && protocol === "TLSv1.3", 503, "tls_verification_failed");

        const peer = socket.remoteAddress;
        refuse(
          typeof peer === "string" &&
            !peer.includes("%") &&
            isIP(peer) === 4 &&
            canonicalizeIpAddress(peer) === pinnedIpv4,
          503,
          "peer_address_mismatch",
        );

        const cert = socket.getPeerX509Certificate();
        refuse(cert !== undefined, 503, "tls_certificate_missing");
        const primary = target.mode === "hns-primary";
        const { spkiSha256 } = verifyPeerLeafCertificate({
          cert,
          hostname: target.hostname,
          primary,
          nowMs: clock() * 1000,
        });
        if (target.expectedSpkiSha256) {
          refuse(target.expectedSpkiSha256.includes(spkiSha256), 503, "peer_spki_mismatch");
        }

        const request = httpRequest({
          createConnection: () => socket,
          method: "GET",
          path: target.path,
          signal: target.signal,
          headers: {
            Host: target.hostname,
            Accept: "application/json",
            "Cache-Control": "no-store",
            Connection: "close",
          },
        });
        const responsePromise = new Promise<IncomingMessage>((resolve, reject) => {
          request.once("response", resolve);
          request.once("error", reject);
        });
        request.end();
        const message = await responsePromise;

        refuse(message.statusCode === 200, 503, "site_status_invalid");
        refuse(!message.headers.location, 503, "site_redirect_refused");
        refuse(!message.headers["content-encoding"], 503, "site_encoding_refused");

        const headers = new Headers();
        for (const field of ["content-type", "cache-control", "age"]) {
          const values = message.headersDistinct[field];
          if (values) {
            refuse(values.length === 1, 503, "site_header_duplicate");
            headers.set(field, values[0]!);
          }
        }

        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of message) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buf.length;
          refuse(size <= target.maxBytes, 503, "site_response_too_large");
          chunks.push(buf);
        }
        refuse(message.complete, 503, "site_response_truncated");

        return {
          status: 200,
          redirected: false,
          headers,
          body: new Uint8Array(Buffer.concat(chunks)),
          tlsVerified: true,
          tlsProtocol: protocol,
          peerIpv4: pinnedIpv4,
          peerIpv6: null,
          peerCertificate: cert,
          peerSpkiSha256: spkiSha256FromX509(cert),
        };
      } finally {
        socket.destroy();
      }
    },
  };
}
