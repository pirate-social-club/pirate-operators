import type { X509Certificate } from "node:crypto";
import type { Hex } from "viem";
import type { HsdDsRecord } from "../../packages/community-names/hns-custody-verifier.ts";
import type { verifyEntranceDnssecChain } from "../../packages/community-names/hns-entrance-records.ts";
import type { ObservedPeer, VerifierKeys } from "../../packages/community/hns-verifier-exchange.ts";

import type { NetworkStage } from "../network.ts";

export type ObservationMode = "web2" | "hns-primary";
export type ObservationAuthority = "web2-dns" | "handshake-control-and-resolution";

export interface InstallationObservationRequest {
  schema: "pirate.installation-observation-request/1";
  network: NetworkStage;
  chainId: number;
  serviceOrigin: string;
  verifierId: string;
  mode: ObservationMode;
  enrollmentId: Hex;
  communityId: Hex;
  installationId: Hex;
  origin: string;
  planCommitment: Hex;
  challenge: string;
  nonce: Hex;
  authorizationHash: Hex;
  previousSequence: number;
  issuedAt: number;
  validUntil: number;
}

export interface InstallationObservation {
  requestHash: Hex;
  verifierId: string;
  observedAt: number;
  validUntil: number;
  authority: ObservationAuthority;
  tlsVerified: true;
  peer: ObservedPeer;
}

export interface Web2DnsResolution {
  resolverId: string;
  hostname: string;
  ipv4Addresses: readonly string[];
  observedAt: number;
  expiresAt: number;
}

export interface Web2Resolver {
  readonly resolverId: string;
  resolve(query: {
    hostname: string;
    requestHash: Hex;
    signal: AbortSignal;
  }): Promise<Web2DnsResolution>;
}

export type EntranceDnssecResponses = Parameters<typeof verifyEntranceDnssecChain>[0]["responses"];

export interface HandshakeControlAndResolution {
  authorityId: string;
  hostname: string;
  tld: string;
  controlConfirmed: true;
  independentConfirmed: true;
  ipv4: string;
  expectedSpkiSha256: readonly string[];
  observedAt: number;
  expiresAt: number;
  /** Optional raw DNSSEC snapshot to re-verify against the parent DS records. */
  dnssec?: {
    parentDs: readonly HsdDsRecord[];
    responses: EntranceDnssecResponses;
  };
}

export interface HandshakeAuthorityResolver {
  readonly authorityId: string;
  resolve(query: {
    hostname: string;
    tld: string;
    requestHash: Hex;
    signal: AbortSignal;
  }): Promise<HandshakeControlAndResolution>;
}

export interface PinnedDestinationRequest {
  ipv4: string;
  port: 443;
  hostname: string;
  path: string;
  mode: ObservationMode;
  expectedSpkiSha256?: readonly string[];
  signal: AbortSignal;
  maxBytes: number;
}

export interface PinnedTlsResponse {
  status: number;
  redirected: boolean;
  headers: Headers | Record<string, string>;
  body: Uint8Array;
  tlsVerified: boolean;
  tlsProtocol: string;
  peerIpv4: string;
  peerIpv6: string | null;
  /** Verified leaf certificate, when available from the TLS peer. */
  peerCertificate?: string | Buffer | Uint8Array | X509Certificate;
  /** SHA-256 hex digest of the leaf certificate SPKI. */
  peerSpkiSha256?: string;
}

export interface PinnedInstallationTransport {
  read(target: PinnedDestinationRequest): Promise<PinnedTlsResponse>;
}

export interface InstallationVerifierOptions extends VerifierKeys {
  verifierId: string;
  network: NetworkStage;
  chainId: number;
  serviceOrigin: string;
  /** Independently trusted Web2 DNS resolver. Required to serve mode "web2". */
  web2?: Web2Resolver;
  /** Validated Handshake control and resolution authority. Required to serve mode "hns-primary". */
  handshake?: HandshakeAuthorityResolver;
  /** Pinned destination transport. Never falls back to ambient fetch. */
  transport: PinnedInstallationTransport;
  /** Verifier clock in Unix seconds. Defaults to wall-clock seconds. */
  clock?: () => number;
  /** Maximum tolerated clock skew in seconds (default 1, max 5). */
  maxClockSkewSeconds?: number;
  /** Maximum concurrent observations (default 4, max 32). */
  maxConcurrent?: number;
}
