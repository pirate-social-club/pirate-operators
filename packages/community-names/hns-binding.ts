// Handshake `names-v5=` binding record codec, deterministic V5 attestation evaluator,
// checker quorum collector, and shared tip-bracketed HNS proof ports.
import {
  encodeAbiParameters,
  getAddress,
  hashTypedData,
  keccak256,
  recoverTypedDataAddress,
  stringToHex,
  type Address,
  type Hex,
} from "viem";
import {
  HnsObservationUnavailableError,
  type HnsNameBindingObservation,
  type HsdRpcClient,
} from "./hns-regtest-dns.ts";
import {
  attestationTypedDataV5,
  type AuthorityStateV4,
  type NamespaceAttestationV5,
  type ScopeAuthorizationV4,
  type V4NamespaceProofPort,
  type V4ScopeProofPort,
} from "./v4-claims.ts";
import {
  AttestationActionV5,
  encodeName,
  isCanonicalTldLabel,
  MAX_AUTHORITY_LIFETIME_V5,
  parseEvmDelegation,
  requireNonzeroAddress,
  sharedNamespaceIdFor,
  V4RegistryError,
  type AttestationActionCodeV5,
} from "./v4-codec.ts";
import { verifySharedSourceV4, type SharedV4SourceOptions } from "./v4-source.ts";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;
const NAMESPACE_UNKNOWN_SELECTOR = keccak256(stringToHex("NamespaceUnknown()")).slice(0, 10).toLowerCase();

export const HNS_BINDING_PREFIX = "names-v5=";
export const HNS_MAX_TXT_STRING_BYTES = 255;
export const HNS_MAX_RESOURCE_BYTES = 512;
export const HNS_BLOCK_TARGET_SECONDS_V5 = 600n;
export const HNS_SUBMIT_WINDOW_SECONDS_V5 = 4n * 3600n;
export const HNS_MIN_SUBMIT_MARGIN_SECONDS_V5 = 1800n;
export const HNS_OPEN_MIN_CONFIRMATIONS = 1;
export const HNS_REFRESH_MIN_CONFIRMATIONS = 1;
export const HNS_REBIND_MIN_CONFIRMATIONS = 12;
export const HNS_PAUSE_PROVEN_CHANGE_MIN_CONFIRMATIONS = 12;
export const HNS_PAUSE_MISSING_RECORD_MIN_CONFIRMATIONS = 144;
export const HNS_DEFAULT_MIN_REMAINING_BLOCKS = 144;

const HNS_NETWORK_BECH32_HRP: Readonly<Record<"main" | "regtest", string>> = Object.freeze({
  main: "hs",
  regtest: "rs",
});
const VALID_HNS_BECH32_HRPS = new Set(["hs", "rs", "ts", "ss"]);

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_TABLE = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < BECH32_CHARSET.length; i++) {
    table[BECH32_CHARSET.charCodeAt(i)] = i;
  }
  return table;
})();

function bech32Polymod(pre: number): number {
  const b = pre >>> 25;
  let chk = (pre & 0x1ffffff) << 5;
  if (b & 1) chk ^= 0x3b6a57b2;
  if (b & 2) chk ^= 0x26508e6d;
  if (b & 4) chk ^= 0x1ea119fa;
  if (b & 8) chk ^= 0x3d4233dd;
  if (b & 16) chk ^= 0x2a1462b3;
  return chk >>> 0;
}

function bech32HrpExpand(hrp: string): number {
  let chk = 1;
  for (let i = 0; i < hrp.length; i++) {
    chk = bech32Polymod(chk) ^ (hrp.charCodeAt(i) >> 5);
  }
  chk = bech32Polymod(chk);
  for (let i = 0; i < hrp.length; i++) {
    chk = bech32Polymod(chk) ^ (hrp.charCodeAt(i) & 0x1f);
  }
  return chk >>> 0;
}

function bech32ConvertBits(data: readonly number[], fromBits: number, toBits: number, pad: boolean): number[] {
  let acc = 0;
  let bits = 0;
  const maxv = (1 << toBits) - 1;
  const out: number[] = [];
  for (const val of data) {
    if (val < 0 || val >> fromBits !== 0) {
      throw new V4RegistryError("invalid_hns_holder", "invalid bech32 bit group");
    }
    acc = (acc << fromBits) | val;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      out.push((acc >>> bits) & maxv);
    }
  }
  if (pad) {
    if (bits > 0) out.push((acc << (toBits - bits)) & maxv);
  } else {
    if (bits >= fromBits || ((acc << (toBits - bits)) & maxv) !== 0) {
      throw new V4RegistryError("invalid_hns_holder", "invalid bech32 padding bits");
    }
  }
  return out;
}

/** Encode a valid BIP-173 Handshake Bech32 address matching `hsd/lib/primitives/address.js`. */
export function encodeHnsBech32Address(
  hrp: "hs" | "rs" | "ts" | "ss",
  version: number,
  hash: Uint8Array,
): string {
  if (!Number.isInteger(version) || version < 0 || version > 31) {
    throw new V4RegistryError("invalid_hns_holder", `invalid witness version ${String(version)}`);
  }
  if (hash.length < 2 || hash.length > 40 || (version === 0 && hash.length !== 20 && hash.length !== 32)) {
    throw new V4RegistryError("invalid_hns_holder", `invalid witness program length ${hash.length} for v${version}`);
  }
  const data = [version, ...bech32ConvertBits(Array.from(hash), 8, 5, true)];
  let chk = bech32HrpExpand(hrp);
  let out = `${hrp}1`;
  for (const v of data) {
    chk = bech32Polymod(chk) ^ v;
    out += BECH32_CHARSET[v]!;
  }
  for (let i = 0; i < 6; i++) chk = bech32Polymod(chk);
  chk = (chk ^ 1) >>> 0;
  for (let i = 0; i < 6; i++) {
    out += BECH32_CHARSET[(chk >>> ((5 - i) * 5)) & 31]!;
  }
  return out;
}

const BINDING_RECORD_RE =
  /^names-v5=chain:([1-9][0-9]{0,18});registry:(0x[0-9a-fA-F]{40});controller:(0x[0-9a-fA-F]{40});holder:((?:hs|rs|ts|ss)1[023456789acdefghjklmnpqrstuvwxyz]{7,87});nonce:([0-9a-f]{32})$/;

export interface ParsedHnsBindingRecordV5 {
  readonly chainId: number;
  readonly registry: Address;
  readonly controller: Address;
  readonly holder: string;
  /** Canonical 0x-prefixed 16-byte nonce (`bytes16`). */
  readonly nonce: Hex;
  readonly raw: string;
}

export type HnsBindingParseResult =
  | { readonly status: "valid"; readonly record: ParsedHnsBindingRecordV5 }
  | { readonly status: "other_target"; readonly record: ParsedHnsBindingRecordV5 }
  | { readonly status: "missing" }
  | { readonly status: "duplicate"; readonly count: number }
  | { readonly status: "malformed"; readonly reason: string };

export function normalizeHnsNonce16(nonce: string): Hex {
  const cleaned = nonce.trim().toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{32}$/.test(cleaned) || /^0{32}$/.test(cleaned)) {
    throw new V4RegistryError("invalid_binding_nonce", "nonce must be a non-zero 16-byte (32-hex) string");
  }
  return `0x${cleaned}` as Hex;
}

/** Strictly validate a Handshake Bech32 address: HRP, BIP-173 polymod checksum,
 * witness version (0..31), and witness program length (2..40, with v0 strictly 20 or 32 bytes),
 * matching `hsd/lib/primitives/address.js` + `bcrypto/lib/js/bech32.js`. */
export function validateHnsHolderBech32(holder: string, expectedNetwork?: "main" | "regtest"): string {
  if (typeof holder !== "string") {
    throw new V4RegistryError("invalid_hns_holder", "Handshake address must be a string");
  }
  const trimmed = holder.trim();
  if (trimmed.length < 8 || trimmed.length > 90) {
    throw new V4RegistryError("invalid_hns_holder", `invalid Handshake bech32 address length: ${holder}`);
  }
  let hasLower = false;
  let hasUpper = false;
  let sepIdx = -1;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed.charCodeAt(i);
    if (ch < 33 || ch > 126) {
      throw new V4RegistryError("invalid_hns_holder", `invalid Handshake bech32 character: ${holder}`);
    }
    if (ch >= 97 && ch <= 122) hasLower = true;
    else if (ch >= 65 && ch <= 90) hasUpper = true;
    else if (ch === 49) sepIdx = i;
  }
  if (hasLower && hasUpper) {
    throw new V4RegistryError("invalid_hns_holder", `mixed-case Handshake bech32 address: ${holder}`);
  }
  if (sepIdx <= 0 || trimmed.length - (sepIdx + 1) < 6) {
    throw new V4RegistryError("invalid_hns_holder", `invalid Handshake bech32 separator/data: ${holder}`);
  }
  const normalized = trimmed.toLowerCase();
  const hrp = normalized.slice(0, sepIdx);
  if (!VALID_HNS_BECH32_HRPS.has(hrp)) {
    throw new V4RegistryError("invalid_hns_holder", `unsupported Handshake address prefix: ${hrp}`);
  }
  if (expectedNetwork && hrp !== HNS_NETWORK_BECH32_HRP[expectedNetwork]) {
    throw new V4RegistryError(
      "invalid_hns_holder",
      `holder ${normalized} does not match expected Handshake network ${expectedNetwork} (${HNS_NETWORK_BECH32_HRP[expectedNetwork]}1...)`,
    );
  }
  const dataPart = normalized.slice(sepIdx + 1);
  if (dataPart.length - 6 < 1 || dataPart.length - 6 > 65) {
    throw new V4RegistryError("invalid_hns_holder", `invalid Handshake bech32 payload length: ${holder}`);
  }
  let chk = bech32HrpExpand(hrp);
  const payload: number[] = [];
  for (let i = 0; i < dataPart.length; i++) {
    const code = dataPart.charCodeAt(i);
    const val = code < 128 ? BECH32_TABLE[code]! : -1;
    if (val === -1) {
      throw new V4RegistryError("invalid_hns_holder", `invalid Handshake bech32 character in data: ${holder}`);
    }
    chk = bech32Polymod(chk) ^ val;
    if (i < dataPart.length - 6) payload.push(val);
  }
  if (chk !== 1) {
    throw new V4RegistryError("invalid_hns_holder", `invalid Handshake bech32 checksum: ${holder}`);
  }
  const version = payload[0]!;
  if (version < 0 || version > 31) {
    throw new V4RegistryError("invalid_hns_holder", `invalid Handshake witness version ${version}`);
  }
  const program = bech32ConvertBits(payload.slice(1), 5, 8, false);
  if (program.length < 2 || program.length > 40) {
    throw new V4RegistryError("invalid_hns_holder", `invalid Handshake witness program length ${program.length}`);
  }
  if (version === 0 && program.length !== 20 && program.length !== 32) {
    throw new V4RegistryError("invalid_hns_holder", `invalid v0 Handshake witness program length ${program.length}`);
  }
  return normalized;
}

/** Format the canonical `names-v5=` Handshake TXT record using a 16-byte nonce so even
 * worst-case multisig holder addresses fit inside DNS's 255-byte TXT character-string limit. */
export function formatHnsBindingRecordV5(input: {
  chainId: number;
  registry: Address;
  controller: Address;
  holder: string;
  nonce: string;
  expectedNetwork?: "main" | "regtest";
}): string {
  if (!Number.isSafeInteger(input.chainId) || input.chainId <= 0) {
    throw new V4RegistryError("invalid_chain_id", `invalid chainId: ${String(input.chainId)}`);
  }
  const registry = requireNonzeroAddress(input.registry, "invalid_address").toLowerCase();
  const controller = requireNonzeroAddress(input.controller, "invalid_address").toLowerCase();
  const holder = validateHnsHolderBech32(input.holder, input.expectedNetwork);
  const nonceHex = normalizeHnsNonce16(input.nonce).slice(2);
  const text = `${HNS_BINDING_PREFIX}chain:${input.chainId};registry:${registry};controller:${controller};holder:${holder};nonce:${nonceHex}`;
  const byteLength = Buffer.byteLength(text, "utf8");
  if (byteLength > HNS_MAX_TXT_STRING_BYTES) {
    throw new V4RegistryError(
      "binding_record_too_long",
      `names-v5 TXT record is ${byteLength} bytes, exceeding 255-byte TXT character-string limit`,
    );
  }
  return text;
}

/** Parse TXT records while preserving per-RR boundaries so multi-string TXT records or
 * duplicate `names-v5=` records are never flattened or silently accepted. */
export function parseHnsBindingRecordsV5(
  txtRecords: readonly (readonly string[])[],
  expectedNetwork: "main" | "regtest",
  expected: { chainId: number; registry: Address },
): HnsBindingParseResult {
  const candidates: Array<readonly string[]> = [];
  for (const rr of txtRecords) {
    if (!Array.isArray(rr) || rr.length === 0) continue;
    const joined = rr.join("");
    if (/^names-v5=/i.test(rr[0] ?? "") || /names-v5=/i.test(joined)) {
      candidates.push(rr);
    }
  }
  if (candidates.length === 0) return { status: "missing" };
  if (candidates.length > 1) return { status: "duplicate", count: candidates.length };

  const single = candidates[0]!;
  if (single.length !== 1) {
    return { status: "malformed", reason: "binding TXT record must be a single character-string" };
  }
  const raw = single[0]!;
  if (Buffer.byteLength(raw, "utf8") > HNS_MAX_TXT_STRING_BYTES) {
    return { status: "malformed", reason: "binding TXT record exceeds 255 bytes" };
  }
  const match = BINDING_RECORD_RE.exec(raw);
  if (!match) {
    return { status: "malformed", reason: "binding TXT record syntax is invalid" };
  }
  const chainId = Number(match[1]!);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    return { status: "malformed", reason: "binding TXT record has invalid chainId" };
  }
  let registry: Address;
  let controller: Address;
  let holder: string;
  let nonce: Hex;
  try {
    registry = requireNonzeroAddress(match[2]!, "invalid_address");
    controller = requireNonzeroAddress(match[3]!, "invalid_address");
    holder = validateHnsHolderBech32(match[4]!, expectedNetwork);
    nonce = normalizeHnsNonce16(match[5]!);
  } catch (error) {
    return { status: "malformed", reason: error instanceof Error ? error.message : String(error) };
  }

  const parsed: ParsedHnsBindingRecordV5 = {
    chainId,
    registry,
    controller,
    holder,
    nonce,
    raw,
  };
  if (chainId !== expected.chainId || getAddress(registry) !== getAddress(expected.registry)) {
    return { status: "other_target", record: parsed };
  }
  return { status: "valid", record: parsed };
}

export type HnsResourceRecordForSize =
  | { type: "NS"; ns: string }
  | { type: "GLUE4"; ns: string; address: string }
  | { type: "GLUE6"; ns: string; address: string }
  | { type: "SYNTH4"; address: string }
  | { type: "SYNTH6"; address: string }
  | { type: "DS"; keyTag: number; algorithm: number; digestType: number; digest: string }
  | { type: "TXT"; txt: readonly string[] };

/** Exact conservative wire-size calculation for a Handshake resource (`hsd/lib/dns/resource.js`),
 * without relying on name-compression savings. Handshake rejects resources over 512 bytes. */
export function estimateHnsResourceWireBytes(records: readonly HnsResourceRecordForSize[]): number {
  let bytes = 1; // resource version byte
  for (const rec of records) {
    bytes += 1; // record type byte
    switch (rec.type) {
      case "NS":
        bytes += encodeName(rec.ns).length;
        break;
      case "GLUE4":
        bytes += encodeName(rec.ns).length + 4;
        break;
      case "GLUE6":
        bytes += encodeName(rec.ns).length + 16;
        break;
      case "SYNTH4":
        bytes += 4;
        break;
      case "SYNTH6":
        bytes += 16;
        break;
      case "DS": {
        const digestHex = rec.digest.trim().replace(/^0x/, "");
        if (digestHex.length === 0 || digestHex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(digestHex)) {
          throw new V4RegistryError("record_malformed", `invalid DS digest: ${rec.digest}`);
        }
        bytes += 2 + 1 + 1 + 1 + digestHex.length / 2;
        break;
      }
      case "TXT":
        bytes += 1; // string count byte
        for (const chunk of rec.txt) {
          const len = Buffer.byteLength(chunk, "utf8");
          if (len > HNS_MAX_TXT_STRING_BYTES) {
            throw new V4RegistryError("record_malformed", `TXT string exceeds ${HNS_MAX_TXT_STRING_BYTES} bytes`);
          }
          bytes += 1 + len;
        }
        break;
    }
  }
  return bytes;
}

export function computeHnsAuthorizationHashV5(params: {
  network: "main" | "regtest";
  tld: string;
  holder: string;
  nonce: string;
  controller: Address;
}): Hex {
  const tld = params.tld.trim().toLowerCase().replace(/\.$/, "");
  if (!isCanonicalTldLabel(tld)) {
    throw new V4RegistryError("label_invalid", `invalid tld: ${params.tld}`);
  }
  const holder = validateHnsHolderBech32(params.holder, params.network);
  const nonce = normalizeHnsNonce16(params.nonce);
  const controller = requireNonzeroAddress(params.controller, "invalid_address");
  return keccak256(
    encodeAbiParameters(
      [
        { type: "string" },
        { type: "string" },
        { type: "string" },
        { type: "string" },
        { type: "bytes16" },
        { type: "address" },
      ],
      ["pirate.names-v5.authorization/1", params.network, tld, holder, nonce, controller],
    ),
  );
}

export type HnsLossReasonV5 =
  | "name_revoked"
  | "covenant_transfer"
  | "covenant_finalize"
  | "holder_mismatch"
  | "controller_mismatch"
  | "target_mismatch"
  | "binding_replaced"
  | "binding_missing"
  | "binding_duplicate"
  | "binding_malformed";

export function computeHnsEvidenceHashV5(
  params:
    | {
        kind: "binding";
        network: "main" | "regtest";
        tld: string;
        blockHeight: number;
        blockHash: Hex;
        outpoint: string;
        holder: string;
        recordRaw: string;
      }
    | {
        kind: "loss";
        network: "main" | "regtest";
        tld: string;
        blockHeight: number;
        blockHash: Hex;
        lossReason: HnsLossReasonV5;
        nameState: string;
        covenant: string;
        transferHeight: number;
        outpoint: string;
        holder: string;
        recordRaw: string;
      },
): Hex {
  const tld = params.tld.trim().toLowerCase().replace(/\.$/, "");
  if (params.kind === "binding") {
    return keccak256(
      encodeAbiParameters(
        [
          { type: "string" },
          { type: "string" },
          { type: "string" },
          { type: "uint64" },
          { type: "bytes32" },
          { type: "string" },
          { type: "string" },
          { type: "string" },
        ],
        [
          "pirate.names-v5.evidence.binding/1",
          params.network,
          tld,
          BigInt(params.blockHeight),
          params.blockHash,
          params.outpoint.toLowerCase(),
          params.holder.toLowerCase(),
          params.recordRaw,
        ],
      ),
    );
  }
  return keccak256(
    encodeAbiParameters(
      [
        { type: "string" },
        { type: "string" },
        { type: "string" },
        { type: "uint64" },
        { type: "bytes32" },
        { type: "string" },
        { type: "string" },
        { type: "string" },
        { type: "uint64" },
        { type: "string" },
        { type: "string" },
        { type: "string" },
      ],
      [
        "pirate.names-v5.evidence.loss/1",
        params.network,
        tld,
        BigInt(params.blockHeight),
        params.blockHash,
        params.lossReason,
        params.nameState.toUpperCase(),
        params.covenant.toUpperCase(),
        BigInt(params.transferHeight),
        params.outpoint.toLowerCase(),
        params.holder.toLowerCase(),
        params.recordRaw,
      ],
    ),
  );
}

export type CheckerActionNameV5 = "open" | "refresh" | "rebind" | "pause";

export function checkerActionCode(action: CheckerActionNameV5): AttestationActionCodeV5 {
  switch (action) {
    case "open":
      return AttestationActionV5.Open;
    case "refresh":
      return AttestationActionV5.Refresh;
    case "rebind":
      return AttestationActionV5.Rebind;
    case "pause":
      return AttestationActionV5.Pause;
  }
}

export interface EvaluateHnsAttestationInput {
  action: CheckerActionNameV5;
  tld: string;
  chainId: number;
  registry: Address;
  observation: HnsNameBindingObservation;
  authority: AuthorityStateV4 | null;
  checkerEpoch: bigint;
  safeEvmTimestamp: bigint;
  nowSeconds: bigint;
  expectedController?: Address;
  minRemainingHnsBlocks?: number;
}

export type EvaluateHnsAttestationResult =
  | {
      readonly ok: true;
      readonly attestation: NamespaceAttestationV5;
      readonly holderAddress?: string;
      readonly nonce?: Hex;
      readonly lossReason?: HnsLossReasonV5;
      readonly confirmations: number;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly retryable: boolean;
      readonly details?: Record<string, unknown>;
    };

function isSteadyBindingCovenant(covenant: string | null): boolean {
  return covenant === "REGISTER" || covenant === "UPDATE" || covenant === "RENEW";
}

function computeDeterministicValidUntil(observedAt: bigint, remainingBlocks: number): bigint {
  const hnsRemainingSeconds = BigInt(Math.max(0, remainingBlocks)) * HNS_BLOCK_TARGET_SECONDS_V5;
  const lifetime =
    hnsRemainingSeconds < MAX_AUTHORITY_LIFETIME_V5 ? hnsRemainingSeconds : MAX_AUTHORITY_LIFETIME_V5;
  return observedAt + lifetime;
}

/** Pure, deterministic V5 checker decision function. Every timestamp and hash depends ONLY on
 * confirmed Handshake chain state and on-chain V5 state so independent checkers produce
 * byte-identical statements and signatures. */
export function evaluateHnsAttestationV5(input: EvaluateHnsAttestationInput): EvaluateHnsAttestationResult {
  const tld = input.tld.trim().toLowerCase().replace(/\.$/, "");
  if (!isCanonicalTldLabel(tld)) {
    return { ok: false, code: "invalid_tld", message: `invalid tld: ${input.tld}`, retryable: false };
  }
  const obs = input.observation;
  if (!obs.synced) {
    return { ok: false, code: "node_not_synced", message: "Handshake node is not synced", retryable: true };
  }
  if (obs.tld !== tld) {
    return { ok: false, code: "tld_mismatch", message: "observation TLD does not match request", retryable: false };
  }

  const namespaceId = sharedNamespaceIdFor(tld);
  const observedAt = BigInt(obs.blockTimeSeconds);
  const submitBy = observedAt + HNS_SUBMIT_WINDOW_SECONDS_V5;

  // Never clamp observedAt to EVM time; wait for MegaETH safe block to pass HNS block time.
  if (observedAt > input.safeEvmTimestamp) {
    return {
      ok: false,
      code: "waiting_evm_safe_block",
      message: `HNS block time ${observedAt.toString()} is ahead of safe EVM block time ${input.safeEvmTimestamp.toString()}`,
      retryable: true,
      details: {
        observedAt: observedAt.toString(),
        safeEvmTimestamp: input.safeEvmTimestamp.toString(),
      },
    };
  }
  // Refuse to sign unless at least 30 minutes remain before submitBy against both local clock and safe EVM time.
  if (
    input.nowSeconds + HNS_MIN_SUBMIT_MARGIN_SECONDS_V5 > submitBy ||
    input.safeEvmTimestamp + HNS_MIN_SUBMIT_MARGIN_SECONDS_V5 > submitBy
  ) {
    return {
      ok: false,
      code: "waiting_fresh_hns_block",
      message: "less than 30 minutes remain before deterministic submitBy; waiting for next HNS block",
      retryable: true,
      details: {
        observedAt: observedAt.toString(),
        submitBy: submitBy.toString(),
        nowSeconds: input.nowSeconds.toString(),
        safeEvmTimestamp: input.safeEvmTimestamp.toString(),
      },
    };
  }

  const parsedBinding = parseHnsBindingRecordsV5(obs.txtRecords, obs.network, {
    chainId: input.chainId,
    registry: input.registry,
  });
  const minRemaining = input.minRemainingHnsBlocks ?? HNS_DEFAULT_MIN_REMAINING_BLOCKS;
  const authority = input.authority;

  if (input.action === "open") {
    if (authority !== null) {
      return {
        ok: false,
        code: "namespace_already_exists",
        message: `namespace .${tld} is already open on chain`,
        retryable: false,
      };
    }
    if (obs.nameState !== "CLOSED" || obs.expired) {
      return {
        ok: false,
        code: "hns_root_not_closed",
        message: `TLD .${tld} is not CLOSED on Handshake (state=${obs.nameState})`,
        retryable: false,
      };
    }
    if (obs.transferHeight > 0 || !isSteadyBindingCovenant(obs.covenant)) {
      return {
        ok: false,
        code: "hns_transfer_or_finalize_active",
        message: `TLD .${tld} cannot open while covenant=${String(obs.covenant)} transfer=${obs.transferHeight}`,
        retryable: false,
      };
    }
    if (obs.confirmations === null || obs.confirmations < HNS_OPEN_MIN_CONFIRMATIONS) {
      return {
        ok: false,
        code: "waiting_open_confirmations",
        message: `TLD .${tld} needs at least ${HNS_OPEN_MIN_CONFIRMATIONS} confirmation`,
        retryable: true,
      };
    }
    if (!obs.holderAddress || !obs.outpoint) {
      return { ok: false, code: "holder_unverified", message: "missing verified live HNS holder", retryable: true };
    }
    if (obs.remainingBlocks === null || obs.remainingBlocks < minRemaining) {
      return {
        ok: false,
        code: "hns_tld_near_expiry",
        message: `TLD .${tld} has fewer than ${minRemaining} remaining Handshake blocks`,
        retryable: false,
      };
    }
    if (parsedBinding.status !== "valid") {
      return {
        ok: false,
        code: `binding_record_${parsedBinding.status}`,
        message: `valid names-v5 TXT record required to open .${tld} (${parsedBinding.status})`,
        retryable: false,
      };
    }
    const rec = parsedBinding.record;
    if (rec.holder !== obs.holderAddress) {
      return {
        ok: false,
        code: "holder_mismatch",
        message: `names-v5 holder ${rec.holder} does not match live HNS owner ${obs.holderAddress}`,
        retryable: false,
      };
    }
    if (input.expectedController && getAddress(rec.controller) !== getAddress(input.expectedController)) {
      return {
        ok: false,
        code: "controller_mismatch",
        message: `names-v5 controller ${rec.controller} does not match requested controller ${input.expectedController}`,
        retryable: false,
      };
    }
    const validUntil = computeDeterministicValidUntil(observedAt, obs.remainingBlocks);
    if (validUntil <= observedAt || validUntil <= input.safeEvmTimestamp) {
      return {
        ok: false,
        code: "hns_tld_near_expiry",
        message: "computed validUntil is not in the future",
        retryable: false,
      };
    }
    const authorizationHash = computeHnsAuthorizationHashV5({
      network: obs.network,
      tld,
      holder: obs.holderAddress,
      nonce: rec.nonce,
      controller: rec.controller,
    });
    const evidenceHash = computeHnsEvidenceHashV5({
      kind: "binding",
      network: obs.network,
      tld,
      blockHeight: obs.chainHeight,
      blockHash: obs.bestBlockHash,
      outpoint: obs.outpoint,
      holder: obs.holderAddress,
      recordRaw: rec.raw,
    });
    return {
      ok: true,
      holderAddress: obs.holderAddress,
      nonce: rec.nonce,
      confirmations: obs.confirmations,
      attestation: {
        action: AttestationActionV5.Open,
        namespaceId,
        controller: getAddress(rec.controller),
        authorizationHash,
        evidenceHash,
        observedAt,
        validUntil,
        submitBy,
        checkerEpoch: input.checkerEpoch,
        expectedRevision: 0n,
      },
    };
  }

  // Refresh, Rebind, and Pause all require an existing namespace authority.
  if (authority === null || authority.tld !== tld || authority.bindingRevision === 0n) {
    return {
      ok: false,
      code: "namespace_unknown",
      message: `namespace .${tld} is not open on chain`,
      retryable: false,
    };
  }

  if (input.action === "refresh") {
    if (authority.paused) {
      return {
        ok: false,
        code: "namespace_paused",
        message: `namespace .${tld} is paused and requires explicit rebind`,
        retryable: false,
      };
    }
    if (observedAt <= authority.observedAt) {
      return {
        ok: false,
        code: "waiting_fresh_hns_block",
        message: `HNS block time ${observedAt.toString()} is not newer than authority.observedAt ${authority.observedAt.toString()}`,
        retryable: true,
      };
    }
    if (obs.nameState !== "CLOSED" || obs.expired) {
      return {
        ok: false,
        code: "hns_root_not_closed",
        message: `TLD .${tld} is not CLOSED on Handshake (state=${obs.nameState})`,
        retryable: false,
      };
    }
    if (obs.transferHeight > 0 || !isSteadyBindingCovenant(obs.covenant)) {
      return {
        ok: false,
        code: "hns_transfer_or_finalize_active",
        message: `TLD .${tld} cannot refresh while covenant=${String(obs.covenant)} transfer=${obs.transferHeight}`,
        retryable: false,
      };
    }
    if (obs.confirmations === null || obs.confirmations < HNS_REFRESH_MIN_CONFIRMATIONS) {
      return {
        ok: false,
        code: "waiting_refresh_confirmations",
        message: `TLD .${tld} needs at least ${HNS_REFRESH_MIN_CONFIRMATIONS} confirmation`,
        retryable: true,
      };
    }
    if (!obs.holderAddress || !obs.outpoint) {
      return { ok: false, code: "holder_unverified", message: "missing verified live HNS holder", retryable: true };
    }
    if (obs.remainingBlocks === null || obs.remainingBlocks <= 0) {
      return { ok: false, code: "hns_tld_expired", message: `TLD .${tld} has expired on Handshake`, retryable: false };
    }
    if (parsedBinding.status !== "valid") {
      return {
        ok: false,
        code: `binding_record_${parsedBinding.status}`,
        message: `names-v5 TXT record is ${parsedBinding.status}; refusing refresh`,
        retryable: false,
        details: { confirmations: obs.confirmations },
      };
    }
    const rec = parsedBinding.record;
    if (rec.holder !== obs.holderAddress) {
      return {
        ok: false,
        code: "holder_mismatch",
        message: `names-v5 holder ${rec.holder} differs from live HNS owner ${obs.holderAddress}`,
        retryable: false,
      };
    }
    if (getAddress(rec.controller) !== getAddress(authority.controller)) {
      return {
        ok: false,
        code: "controller_mismatch",
        message: `names-v5 controller ${rec.controller} differs from active controller ${authority.controller}`,
        retryable: false,
      };
    }
    const authorizationHash = computeHnsAuthorizationHashV5({
      network: obs.network,
      tld,
      holder: obs.holderAddress,
      nonce: rec.nonce,
      controller: rec.controller,
    });
    if (authorizationHash !== authority.authorizationHash) {
      return {
        ok: false,
        code: "authorization_hash_mismatch",
        message: "names-v5 binding authorizationHash differs from active authority",
        retryable: false,
      };
    }
    const validUntil = computeDeterministicValidUntil(observedAt, obs.remainingBlocks);
    if (validUntil < authority.validUntil) {
      return {
        ok: false,
        code: "valid_until_shorter_than_current",
        message: `computed validUntil ${validUntil.toString()} is earlier than current ${authority.validUntil.toString()}`,
        retryable: false,
      };
    }
    if (validUntil <= observedAt || validUntil <= input.safeEvmTimestamp) {
      return {
        ok: false,
        code: "hns_tld_near_expiry",
        message: "computed validUntil is not in the future",
        retryable: false,
      };
    }
    const evidenceHash = computeHnsEvidenceHashV5({
      kind: "binding",
      network: obs.network,
      tld,
      blockHeight: obs.chainHeight,
      blockHash: obs.bestBlockHash,
      outpoint: obs.outpoint,
      holder: obs.holderAddress,
      recordRaw: rec.raw,
    });
    return {
      ok: true,
      holderAddress: obs.holderAddress,
      nonce: rec.nonce,
      confirmations: obs.confirmations,
      attestation: {
        action: AttestationActionV5.Refresh,
        namespaceId,
        controller: getAddress(authority.controller),
        authorizationHash,
        evidenceHash,
        observedAt,
        validUntil,
        submitBy,
        checkerEpoch: input.checkerEpoch,
        expectedRevision: authority.bindingRevision,
      },
    };
  }

  if (input.action === "rebind") {
    if (observedAt <= authority.observedAt) {
      return {
        ok: false,
        code: "waiting_fresh_hns_block",
        message: `HNS block time ${observedAt.toString()} is not newer than authority.observedAt ${authority.observedAt.toString()}`,
        retryable: true,
      };
    }
    if (obs.nameState !== "CLOSED" || obs.expired) {
      return {
        ok: false,
        code: "hns_root_not_closed",
        message: `TLD .${tld} is not CLOSED on Handshake (state=${obs.nameState})`,
        retryable: false,
      };
    }
    if (obs.transferHeight > 0 || !isSteadyBindingCovenant(obs.covenant)) {
      return {
        ok: false,
        code: "hns_transfer_or_finalize_active",
        message: `TLD .${tld} cannot rebind while covenant=${String(obs.covenant)} transfer=${obs.transferHeight}`,
        retryable: false,
      };
    }
    if (obs.confirmations === null || obs.confirmations < HNS_REBIND_MIN_CONFIRMATIONS) {
      return {
        ok: false,
        code: "waiting_rebind_confirmations",
        message: `rebind requires at least ${HNS_REBIND_MIN_CONFIRMATIONS} confirmations (observed ${String(obs.confirmations)})`,
        retryable: true,
        details: { confirmations: obs.confirmations ?? 0, requiredConfirmations: HNS_REBIND_MIN_CONFIRMATIONS },
      };
    }
    if (!obs.holderAddress || !obs.outpoint) {
      return { ok: false, code: "holder_unverified", message: "missing verified live HNS holder", retryable: true };
    }
    if (obs.remainingBlocks === null || obs.remainingBlocks < minRemaining) {
      return {
        ok: false,
        code: "hns_tld_near_expiry",
        message: `TLD .${tld} has fewer than ${minRemaining} remaining Handshake blocks`,
        retryable: false,
      };
    }
    if (parsedBinding.status !== "valid") {
      return {
        ok: false,
        code: `binding_record_${parsedBinding.status}`,
        message: `valid names-v5 TXT record required to rebind .${tld} (${parsedBinding.status})`,
        retryable: false,
      };
    }
    const rec = parsedBinding.record;
    if (rec.holder !== obs.holderAddress) {
      return {
        ok: false,
        code: "holder_mismatch",
        message: `names-v5 holder ${rec.holder} differs from live HNS owner ${obs.holderAddress}`,
        retryable: false,
      };
    }
    if (input.expectedController && getAddress(rec.controller) !== getAddress(input.expectedController)) {
      return {
        ok: false,
        code: "controller_mismatch",
        message: `names-v5 controller ${rec.controller} differs from requested controller ${input.expectedController}`,
        retryable: false,
      };
    }
    const validUntil = computeDeterministicValidUntil(observedAt, obs.remainingBlocks);
    if (validUntil <= observedAt || validUntil <= input.safeEvmTimestamp) {
      return {
        ok: false,
        code: "hns_tld_near_expiry",
        message: "computed validUntil is not in the future",
        retryable: false,
      };
    }
    const authorizationHash = computeHnsAuthorizationHashV5({
      network: obs.network,
      tld,
      holder: obs.holderAddress,
      nonce: rec.nonce,
      controller: rec.controller,
    });
    const evidenceHash = computeHnsEvidenceHashV5({
      kind: "binding",
      network: obs.network,
      tld,
      blockHeight: obs.chainHeight,
      blockHash: obs.bestBlockHash,
      outpoint: obs.outpoint,
      holder: obs.holderAddress,
      recordRaw: rec.raw,
    });
    return {
      ok: true,
      holderAddress: obs.holderAddress,
      nonce: rec.nonce,
      confirmations: obs.confirmations,
      attestation: {
        action: AttestationActionV5.Rebind,
        namespaceId,
        controller: getAddress(rec.controller),
        authorizationHash,
        evidenceHash,
        observedAt,
        validUntil,
        submitBy,
        checkerEpoch: input.checkerEpoch,
        expectedRevision: authority.bindingRevision,
      },
    };
  }

  // Action === "pause":
  if (authority.paused) {
    return {
      ok: false,
      code: "already_paused",
      message: `namespace .${tld} is already paused`,
      retryable: false,
    };
  }
  if (observedAt <= authority.observedAt) {
    return {
      ok: false,
      code: "waiting_fresh_hns_block",
      message: `HNS block time ${observedAt.toString()} is not newer than authority.observedAt ${authority.observedAt.toString()}`,
      retryable: true,
    };
  }

  let lossReason: HnsLossReasonV5 | null = null;
  let requiredConfirmations = HNS_PAUSE_MISSING_RECORD_MIN_CONFIRMATIONS;
  let observedConfirmations = obs.confirmations ?? 0;
  let lossRecordRaw = "";

  // 1. Revoked TLD: chain proves revocation irreversibly -> 12 confirmations from revocation height.
  //    Bare absence / non-CLOSED (including expired names where real hsd returns info: null) signs NOTHING.
  if (obs.nameState === "REVOKED" || obs.revokedHeight !== null) {
    if (obs.revokedHeight === null || obs.chainHeight < obs.revokedHeight) {
      return {
        ok: false,
        code: "revocation_height_unproven",
        message: `TLD .${tld} is REVOKED without a confirmed revocation block height`,
        retryable: true,
      };
    }
    lossReason = "name_revoked";
    requiredConfirmations = HNS_PAUSE_PROVEN_CHANGE_MIN_CONFIRMATIONS;
    observedConfirmations = obs.chainHeight - obs.revokedHeight + 1;
  } else if (obs.nameState !== "CLOSED") {
    return {
      ok: false,
      code: "name_not_closed",
      message: `TLD .${tld} is ${obs.nameState} (not CLOSED/REVOKED); checkers sign nothing on bare absence`,
      retryable: true,
    };
  } else {
    // 2. CLOSED TLD:
    //    - 12 confirmations ONLY when the chain proves TRANSFER/FINALIZE or one valid record names
    //      another holder or another controller.
    //    - 144 confirmations (with owner warning) in EVERY other case: missing/duplicate/malformed
    //      record (including bad Bech32 checksum), new nonce with same holder & controller, or
    //      different chain/registry with same holder & controller.
    if (obs.confirmations === null || obs.confirmations < 1 || !obs.holderAddress || !obs.outpoint) {
      return {
        ok: false,
        code: "utxo_unconfirmed",
        message: `live confirmed UTXO unavailable for .${tld}`,
        retryable: true,
      };
    }
    if ((obs.covenant === "TRANSFER") !== (obs.transferHeight > 0)) {
      return {
        ok: false,
        code: "inconsistent_hns_observation",
        message: `inconsistent HNS transfer observation for .${tld}: covenant=${String(obs.covenant)} transferHeight=${obs.transferHeight}`,
        retryable: true,
      };
    }
    observedConfirmations = obs.confirmations;
    if (obs.covenant === "FINALIZE") {
      lossReason = "covenant_finalize";
      requiredConfirmations = HNS_PAUSE_PROVEN_CHANGE_MIN_CONFIRMATIONS;
    } else if (obs.covenant === "TRANSFER") {
      lossReason = "covenant_transfer";
      requiredConfirmations = HNS_PAUSE_PROVEN_CHANGE_MIN_CONFIRMATIONS;
    } else if (parsedBinding.status === "valid") {
      const rec = parsedBinding.record;
      lossRecordRaw = rec.raw;
      if (rec.holder !== obs.holderAddress) {
        lossReason = "holder_mismatch";
        requiredConfirmations = HNS_PAUSE_PROVEN_CHANGE_MIN_CONFIRMATIONS;
      } else if (getAddress(rec.controller) !== getAddress(authority.controller)) {
        lossReason = "controller_mismatch";
        requiredConfirmations = HNS_PAUSE_PROVEN_CHANGE_MIN_CONFIRMATIONS;
      } else {
        const liveAuthHash = computeHnsAuthorizationHashV5({
          network: obs.network,
          tld,
          holder: obs.holderAddress,
          nonce: rec.nonce,
          controller: rec.controller,
        });
        if (liveAuthHash === authority.authorizationHash) {
          return {
            ok: false,
            code: "binding_intact",
            message: `TLD .${tld} Handshake binding is intact; pause refused`,
            retryable: false,
          };
        }
        // Same holder and same controller with a new nonce: warn owner and wait 144 confirmations.
        lossReason = "binding_replaced";
        requiredConfirmations = HNS_PAUSE_MISSING_RECORD_MIN_CONFIRMATIONS;
      }
    } else if (parsedBinding.status === "other_target") {
      const rec = parsedBinding.record;
      lossRecordRaw = rec.raw;
      if (rec.holder !== obs.holderAddress) {
        lossReason = "holder_mismatch";
        requiredConfirmations = HNS_PAUSE_PROVEN_CHANGE_MIN_CONFIRMATIONS;
      } else if (getAddress(rec.controller) !== getAddress(authority.controller)) {
        lossReason = "controller_mismatch";
        requiredConfirmations = HNS_PAUSE_PROVEN_CHANGE_MIN_CONFIRMATIONS;
      } else {
        // Same holder and same controller targeting another chain/registry: warn owner and wait 144.
        lossReason = "target_mismatch";
        requiredConfirmations = HNS_PAUSE_MISSING_RECORD_MIN_CONFIRMATIONS;
      }
    } else {
      // Missing, duplicate, or malformed record on a CLOSED non-transferring name: wait 144 confirmations.
      lossReason =
        parsedBinding.status === "missing"
          ? "binding_missing"
          : parsedBinding.status === "duplicate"
            ? "binding_duplicate"
            : "binding_malformed";
      requiredConfirmations = HNS_PAUSE_MISSING_RECORD_MIN_CONFIRMATIONS;
    }
  }

  if (observedConfirmations < requiredConfirmations) {
    const isMissingRecordWait = requiredConfirmations === HNS_PAUSE_MISSING_RECORD_MIN_CONFIRMATIONS;
    return {
      ok: false,
      code: isMissingRecordWait ? "waiting_missing_record_confirmations" : "waiting_pause_confirmations",
      message: `confirmed loss (${lossReason}) has ${observedConfirmations}/${requiredConfirmations} confirmations`,
      retryable: true,
      details: {
        lossReason,
        confirmations: observedConfirmations,
        requiredConfirmations,
      },
    };
  }

  const evidenceHash = computeHnsEvidenceHashV5({
    kind: "loss",
    network: obs.network,
    tld,
    blockHeight: obs.chainHeight,
    blockHash: obs.bestBlockHash,
    lossReason,
    nameState: obs.nameState,
    covenant: obs.covenant ?? "NONE",
    transferHeight: obs.transferHeight,
    outpoint: obs.outpoint ?? "",
    holder: obs.holderAddress ?? "",
    recordRaw: lossRecordRaw,
  });

  return {
    ok: true,
    lossReason,
    confirmations: observedConfirmations,
    attestation: {
      action: AttestationActionV5.Pause,
      namespaceId,
      controller: ZERO_ADDRESS,
      authorizationHash: authority.authorizationHash,
      evidenceHash,
      observedAt,
      validUntil: 0n,
      submitBy,
      checkerEpoch: input.checkerEpoch,
      expectedRevision: authority.bindingRevision,
    },
  };
}

// --- Quorum collector: asks independent checkers and groups by exact canonical statement ---

export interface CheckerReplyPayloadV5 {
  schema: "pirate.v5-checker-attestation/1";
  checker: Address;
  digest: Hex;
  attestation: {
    action: number;
    namespaceId: Hex;
    controller: Address;
    authorizationHash: Hex;
    evidenceHash: Hex;
    observedAt: string | bigint;
    validUntil: string | bigint;
    submitBy: string | bigint;
    checkerEpoch: string | bigint;
    expectedRevision: string | bigint;
  };
  signature: Hex;
  holderAddress?: string;
  lossReason?: HnsLossReasonV5;
  confirmations?: number;
}

export interface CheckerRefusalDetail {
  readonly endpoint: string;
  readonly status?: number;
  readonly code: string;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export interface CheckerQuorumSuccess {
  readonly status: "quorum_met";
  readonly digest: Hex;
  readonly attestation: NamespaceAttestationV5;
  /** Signer addresses strictly sorted ascending by uint160 (`BigInt(addr)`). */
  readonly signers: readonly Address[];
  /** Checker signatures aligned 1-to-1 with `signers`. */
  readonly signatures: readonly Hex[];
  readonly threshold: number;
  readonly checkerEpoch: bigint;
  readonly holderAddress?: string;
  readonly lossReason?: HnsLossReasonV5;
  readonly refusals: readonly CheckerRefusalDetail[];
}

export interface CheckerQuorumFailure {
  readonly status: "no_quorum";
  readonly threshold: number;
  readonly checkerEpoch: bigint;
  readonly matchingCounts: readonly { digest: Hex; signers: readonly Address[]; observedAt: string }[];
  readonly refusals: readonly CheckerRefusalDetail[];
}

export type CheckerQuorumResult = CheckerQuorumSuccess | CheckerQuorumFailure;

export interface CollectCheckerQuorumOptions {
  sourceOptions: SharedV4SourceOptions;
  checkerUrls: readonly string[];
  action: CheckerActionNameV5;
  tld: string;
  controller?: Address;
  timeoutMs?: number;
  nowSeconds?: () => bigint;
  fetchImpl?: typeof fetch;
}

function parseAttestationFromReply(raw: CheckerReplyPayloadV5["attestation"]): NamespaceAttestationV5 {
  return {
    action: Number(raw.action),
    namespaceId: raw.namespaceId,
    controller: getAddress(raw.controller),
    authorizationHash: raw.authorizationHash,
    evidenceHash: raw.evidenceHash,
    observedAt: BigInt(raw.observedAt),
    validUntil: BigInt(raw.validUntil),
    submitBy: BigInt(raw.submitBy),
    checkerEpoch: BigInt(raw.checkerEpoch),
    expectedRevision: BigInt(raw.expectedRevision),
  };
}

function sameAttestation(a: NamespaceAttestationV5, b: NamespaceAttestationV5): boolean {
  return (
    a.action === b.action &&
    a.namespaceId === b.namespaceId &&
    getAddress(a.controller) === getAddress(b.controller) &&
    a.authorizationHash === b.authorizationHash &&
    a.evidenceHash === b.evidenceHash &&
    a.observedAt === b.observedAt &&
    a.validUntil === b.validUntil &&
    a.submitBy === b.submitBy &&
    a.checkerEpoch === b.checkerEpoch &&
    a.expectedRevision === b.expectedRevision
  );
}

/** Query each independent checker with ONLY `{ tld, controller? }`, verify every recovered
 * signature against the pinned V5 contract's live `checkers()`, `checkerEpoch()`, and
 * `authority(namespaceId).bindingRevision`, group replies by exact typed statement, and
 * return strictly ascending signer-ordered signatures once a group meets `checkerThreshold`. */
export async function collectCheckerQuorumV5(options: CollectCheckerQuorumOptions): Promise<CheckerQuorumResult> {
  const tld = options.tld.trim().toLowerCase().replace(/\.$/, "");
  if (!isCanonicalTldLabel(tld)) {
    throw new V4RegistryError("label_invalid", `invalid tld: ${options.tld}`);
  }
  const namespaceId = sharedNamespaceIdFor(tld);
  const expectedAction = checkerActionCode(options.action);
  const v = await verifySharedSourceV4(options.sourceOptions);
  const [liveCheckersRaw, liveThresholdRaw, liveCheckerEpoch] = await Promise.all([
    v.reader.read(v.source.registry, v.abi, "checkers", []) as Promise<readonly Address[]>,
    v.reader.read(v.source.registry, v.abi, "checkerThreshold", []) as Promise<number | bigint>,
    v.reader.read(v.source.registry, v.abi, "checkerEpoch", []) as Promise<bigint>,
  ]);
  let authority: AuthorityStateV4 | null = null;
  try {
    const rawAuth = (await v.reader.read(v.source.registry, v.abi, "authority", [namespaceId])) as AuthorityStateV4;
    if (rawAuth.tld && rawAuth.tld.length > 0) authority = rawAuth;
  } catch (error) {
    const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    if (!msg.includes("namespaceunknown") && !msg.includes(NAMESPACE_UNKNOWN_SELECTOR)) throw error;
  }
  await v.finish();

  const liveCheckerSet = new Set(liveCheckersRaw.map((addr) => getAddress(addr)));
  const threshold = Number(liveThresholdRaw);
  const expectedRevision = options.action === "open" ? 0n : (authority?.bindingRevision ?? 0n);
  const nowSec = (options.nowSeconds ?? (() => BigInt(Math.floor(Date.now() / 1000))))();
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8_000;

  const requestBody: Record<string, string> = { tld };
  if ((options.action === "open" || options.action === "rebind") && options.controller) {
    requestBody.controller = getAddress(options.controller);
  }

  const refusals: CheckerRefusalDetail[] = [];
  const groups = new Map<
    string,
    {
      digest: Hex;
      attestation: NamespaceAttestationV5;
      bySigner: Map<Address, Hex>;
      holderAddress?: string;
      lossReason?: HnsLossReasonV5;
    }
  >();

  await Promise.all(
    options.checkerUrls.map(async (rawUrl) => {
      const base = rawUrl.replace(/\/+$/, "");
      const endpoint = `${base}/v5/attest/${options.action}`;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetchFn(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(requestBody),
          signal: ctrl.signal,
        });
        const text = await res.text();
        let json: Record<string, unknown>;
        try {
          json = JSON.parse(text) as Record<string, unknown>;
        } catch {
          refusals.push({
            endpoint,
            status: res.status,
            code: "invalid_json",
            message: `checker returned non-JSON HTTP ${res.status}`,
          });
          return;
        }
        if (!res.ok) {
          refusals.push({
            endpoint,
            status: res.status,
            code: typeof json.error === "string" ? json.error : `http_${res.status}`,
            message: typeof json.message === "string" ? json.message : `checker HTTP ${res.status}`,
            ...(json.details && typeof json.details === "object"
              ? { details: json.details as Record<string, unknown> }
              : {}),
          });
          return;
        }
        const payload = json as unknown as CheckerReplyPayloadV5;
        if (
          payload.schema !== "pirate.v5-checker-attestation/1" ||
          !payload.attestation ||
          typeof payload.signature !== "string"
        ) {
          refusals.push({ endpoint, code: "invalid_reply", message: "malformed checker attestation reply" });
          return;
        }
        const att = parseAttestationFromReply(payload.attestation);
        if (att.action !== expectedAction || att.namespaceId !== namespaceId) {
          refusals.push({ endpoint, code: "statement_mismatch", message: "reply action or namespaceId differs" });
          return;
        }
        if (att.checkerEpoch !== liveCheckerEpoch) {
          refusals.push({ endpoint, code: "checker_epoch_mismatch", message: "reply checkerEpoch differs from chain" });
          return;
        }
        if (options.action === "open" && att.expectedRevision !== 0n) {
          refusals.push({ endpoint, code: "revision_mismatch", message: "open attestation expectedRevision must be 0" });
          return;
        }
        if (options.action !== "open" && authority && att.expectedRevision !== expectedRevision) {
          refusals.push({
            endpoint,
            code: "revision_mismatch",
            message: `reply expectedRevision ${att.expectedRevision.toString()} != bindingRevision ${expectedRevision.toString()}`,
          });
          return;
        }
        if (options.action === "pause" && (getAddress(att.controller) !== ZERO_ADDRESS || att.validUntil !== 0n)) {
          refusals.push({ endpoint, code: "invalid_pause_statement", message: "pause must have zero controller and validUntil=0" });
          return;
        }
        if (options.action !== "pause" && getAddress(att.controller) === ZERO_ADDRESS) {
          refusals.push({ endpoint, code: "invalid_controller", message: "non-pause attestation has zero controller" });
          return;
        }
        if (options.controller && getAddress(att.controller) !== getAddress(options.controller)) {
          refusals.push({ endpoint, code: "controller_mismatch", message: "reply controller differs from requested controller" });
          return;
        }
        if (att.submitBy <= nowSec) {
          refusals.push({ endpoint, code: "attestation_expired", message: "reply submitBy already passed" });
          return;
        }
        const typedData = attestationTypedDataV5(v.abi, v.preparationSource, att);
        const computedDigest = hashTypedData(typedData);
        if (typeof payload.digest === "string" && payload.digest.toLowerCase() !== computedDigest.toLowerCase()) {
          refusals.push({ endpoint, code: "digest_mismatch", message: "reply digest does not match typed data" });
          return;
        }
        const recovered = getAddress(
          await recoverTypedDataAddress({ ...typedData, signature: payload.signature }),
        );
        if (!liveCheckerSet.has(recovered)) {
          refusals.push({ endpoint, code: "unknown_checker_signer", message: `signer ${recovered} is not an active checker` });
          return;
        }
        let normalizedHolder: string | undefined;
        if (options.action === "open") {
          if (typeof payload.holderAddress !== "string" || payload.holderAddress.trim().length === 0) {
            refusals.push({
              endpoint,
              code: "missing_holder",
              message: "open attestation reply is missing holderAddress",
            });
            return;
          }
          try {
            normalizedHolder = validateHnsHolderBech32(payload.holderAddress);
          } catch (err) {
            refusals.push({
              endpoint,
              code: "invalid_holder",
              message: err instanceof Error ? err.message : String(err),
            });
            return;
          }
        } else if (typeof payload.holderAddress === "string" && payload.holderAddress.trim().length > 0) {
          try {
            normalizedHolder = validateHnsHolderBech32(payload.holderAddress);
          } catch {
            normalizedHolder = payload.holderAddress.trim().toLowerCase();
          }
        }
        const groupKey = options.action === "open" ? `${computedDigest}:${normalizedHolder}` : computedDigest;
        const existingGroup = groups.get(groupKey);
        if (existingGroup) {
          if (!sameAttestation(existingGroup.attestation, att)) {
            refusals.push({ endpoint, code: "digest_collision", message: "attestation fields differed for same digest" });
            return;
          }
          existingGroup.bySigner.set(recovered, payload.signature);
        } else {
          const bySigner = new Map<Address, Hex>();
          bySigner.set(recovered, payload.signature);
          groups.set(groupKey, {
            digest: computedDigest,
            attestation: att,
            bySigner,
            ...(normalizedHolder ? { holderAddress: normalizedHolder } : {}),
            ...(payload.lossReason ? { lossReason: payload.lossReason } : {}),
          });
        }
      } catch (error) {
        refusals.push({
          endpoint,
          code: "transport_error",
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        clearTimeout(timer);
      }
    }),
  );

  const qualifying = Array.from(groups.values())
    .filter((group) => group.bySigner.size >= threshold)
    .sort((a, b) => {
      if (a.attestation.observedAt !== b.attestation.observedAt) {
        return a.attestation.observedAt > b.attestation.observedAt ? -1 : 1;
      }
      if (a.attestation.validUntil !== b.attestation.validUntil) {
        return a.attestation.validUntil > b.attestation.validUntil ? -1 : 1;
      }
      if (a.digest !== b.digest) {
        return a.digest.localeCompare(b.digest);
      }
      return (a.holderAddress ?? "").localeCompare(b.holderAddress ?? "");
    });

  if (qualifying.length === 0) {
    if (options.action === "open") {
      const holdersByDigest = new Map<Hex, Set<string>>();
      for (const group of groups.values()) {
        if (!group.holderAddress) continue;
        let set = holdersByDigest.get(group.digest);
        if (!set) {
          set = new Set();
          holdersByDigest.set(group.digest, set);
        }
        set.add(group.holderAddress);
      }
      for (const [digest, holders] of holdersByDigest.entries()) {
        if (holders.size > 1) {
          refusals.push({
            endpoint: "quorum",
            code: "holder_disagreement",
            message: `checkers disagreed on holderAddress for open digest ${digest}: ${Array.from(holders).sort().join(", ")}`,
          });
        }
      }
    }
    return {
      status: "no_quorum",
      threshold,
      checkerEpoch: liveCheckerEpoch,
      matchingCounts: Array.from(groups.values()).map((g) => ({
        digest: g.digest,
        signers: Array.from(g.bySigner.keys()).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)),
        observedAt: g.attestation.observedAt.toString(),
      })),
      refusals,
    };
  }

  const winningGroup = qualifying[0]!;
  const ordered = Array.from(winningGroup.bySigner.entries()).sort((a, b) =>
    BigInt(a[0]) < BigInt(b[0]) ? -1 : BigInt(a[0]) > BigInt(b[0]) ? 1 : 0,
  );
  return {
    status: "quorum_met",
    digest: winningGroup.digest,
    attestation: winningGroup.attestation,
    signers: ordered.map(([signer]) => signer),
    signatures: ordered.map(([, sig]) => sig),
    threshold,
    checkerEpoch: liveCheckerEpoch,
    ...(winningGroup.holderAddress ? { holderAddress: winningGroup.holderAddress } : {}),
    ...(winningGroup.lossReason ? { lossReason: winningGroup.lossReason } : {}),
    refusals,
  };
}

// --- Shared tip-bracketed HNS proof ports (issuance vs holder resolution) ----

export interface HsdProofPortOptions {
  client: HsdRpcClient;
  proofValiditySeconds?: number;
  requireEvmDelegation?: boolean;
  expectedGlueAddresses?: readonly string[];
  expectedHolderAddress?: string;
  nowSec?: () => bigint;
}

function checkDelegationAndGlue(
  obs: HnsNameBindingObservation,
  registry: Address,
  chainId: number,
  options: Pick<HsdProofPortOptions, "requireEvmDelegation" | "expectedGlueAddresses">,
): void {
  if (options.requireEvmDelegation) {
    const evm = parseEvmDelegation(obs.nsTargets);
    if (getAddress(evm.registry) !== getAddress(registry) || evm.chainId !== BigInt(chainId)) {
      throw new V4RegistryError("authority_stale", "HNS _evm delegation does not match V5 registry");
    }
  }
  if (options.expectedGlueAddresses && options.expectedGlueAddresses.length > 0) {
    const observedGlue = new Set([
      ...obs.glue4.map((g) => g.address.trim().toLowerCase()),
      ...obs.glue6.map((g) => g.address.trim().toLowerCase()),
    ]);
    for (const expectedIp of options.expectedGlueAddresses) {
      if (!observedGlue.has(expectedIp.trim().toLowerCase())) {
        throw new V4RegistryError("authority_stale", `expected HNS glue ${expectedIp} missing on ${obs.tld}`);
      }
    }
  }
}

function verifyLiveIssuanceBinding(
  obs: HnsNameBindingObservation,
  params: {
    tld: string;
    chainId: number;
    registry: Address;
    expectedController: Address;
    expectedAuthorizationHash: Hex;
    expectedHolderAddress?: string;
    requireEvmDelegation?: boolean;
    expectedGlueAddresses?: readonly string[];
  },
): { liveAuthorizationHash: Hex; holderAddress: string } {
  if (!obs.synced || obs.nameState !== "CLOSED" || obs.expired) {
    throw new V4RegistryError("authority_stale", `HNS namespace ${params.tld} is not synced and CLOSED`);
  }
  if (obs.transferHeight > 0 || !isSteadyBindingCovenant(obs.covenant)) {
    throw new V4RegistryError(
      "authority_stale",
      `HNS namespace ${params.tld} has non-issuable covenant=${String(obs.covenant)} transfer=${obs.transferHeight}`,
    );
  }
  if (obs.confirmations === null || obs.confirmations < 1 || !obs.holderAddress) {
    throw new V4RegistryError("authority_stale", `HNS namespace ${params.tld} has no confirmed live holder`);
  }
  if (params.expectedHolderAddress && obs.holderAddress !== params.expectedHolderAddress.trim().toLowerCase()) {
    throw new V4RegistryError("authority_stale", `HNS holder changed on ${params.tld}`);
  }
  checkDelegationAndGlue(obs, params.registry, params.chainId, params);
  const parsed = parseHnsBindingRecordsV5(obs.txtRecords, obs.network, {
    chainId: params.chainId,
    registry: params.registry,
  });
  if (parsed.status !== "valid") {
    throw new V4RegistryError(
      "authority_stale",
      `HNS names-v5 binding record is ${parsed.status} on ${params.tld}`,
    );
  }
  if (parsed.record.holder !== obs.holderAddress) {
    throw new V4RegistryError("authority_stale", `HNS names-v5 holder mismatch on ${params.tld}`);
  }
  if (getAddress(parsed.record.controller) !== getAddress(params.expectedController)) {
    throw new V4RegistryError("authority_stale", `HNS names-v5 controller mismatch on ${params.tld}`);
  }
  const liveAuthorizationHash = computeHnsAuthorizationHashV5({
    network: obs.network,
    tld: params.tld,
    holder: obs.holderAddress,
    nonce: parsed.record.nonce,
    controller: parsed.record.controller,
  });
  if (liveAuthorizationHash !== params.expectedAuthorizationHash) {
    throw new V4RegistryError("authority_stale", `HNS names-v5 binding hash differs from active authority on ${params.tld}`);
  }
  return { liveAuthorizationHash, holderAddress: obs.holderAddress };
}

/** Shared live issuance proof port (for claim server): verifies live confirmed HNS holder,
 * non-TRANSFER/non-FINALIZE covenant, exact `names-v5=` TXT binding matching authority,
 * optional `_evm`/glue delegation, and re-verifies on `finish()`. */
export function createHsdIssuanceScopeProofPort(
  options: HsdProofPortOptions,
  authorization: ScopeAuthorizationV4,
): V4ScopeProofPort {
  const validity = BigInt(options.proofValiditySeconds ?? 3600);
  const nowSec = options.nowSec ?? (() => BigInt(Math.floor(Date.now() / 1000)));
  const observeAndVerify = async (ctx: {
    tld: string;
    source: { chainId: number; registry: Address };
    authority: AuthorityStateV4;
  }) => {
    let obs: HnsNameBindingObservation;
    try {
      obs = await options.client.observeNameBinding(ctx.tld);
    } catch (error) {
      if (error instanceof HnsObservationUnavailableError) {
        throw new V4RegistryError("authority_stale", error.message);
      }
      throw new V4RegistryError("authority_stale", error instanceof Error ? error.message : String(error));
    }
    const verified = verifyLiveIssuanceBinding(obs, {
      tld: ctx.tld,
      chainId: ctx.source.chainId,
      registry: ctx.source.registry,
      expectedController: ctx.authority.controller,
      expectedAuthorizationHash: authorization.namespaceAuthorizationHash,
      expectedHolderAddress: options.expectedHolderAddress,
      requireEvmDelegation: options.requireEvmDelegation,
      expectedGlueAddresses: options.expectedGlueAddresses,
    });
    const now = nowSec();
    const hnsExpiry =
      obs.remainingBlocks !== null
        ? BigInt(obs.blockTimeSeconds) + BigInt(Math.max(0, obs.remainingBlocks)) * HNS_BLOCK_TARGET_SECONDS_V5
        : now + validity;
    const validUntil = now + validity < hnsExpiry ? now + validity : hnsExpiry;
    return { obs, verified, validUntil };
  };

  return {
    async verifyNamespace(ctx) {
      const first = await observeAndVerify(ctx);
      return {
        namespaceAuthorizationHash: first.verified.liveAuthorizationHash,
        validUntil: first.validUntil,
        finish: async () => {
          const second = await observeAndVerify(ctx);
          if (second.verified.holderAddress !== first.verified.holderAddress) {
            throw new V4RegistryError("authority_stale", `HNS holder changed during quote on ${ctx.tld}`);
          }
          if (second.verified.liveAuthorizationHash !== first.verified.liveAuthorizationHash) {
            throw new V4RegistryError("authority_stale", `HNS binding changed during quote on ${ctx.tld}`);
          }
        },
      };
    },
    async verifyScope(ctx) {
      if (
        ctx.authorization.namespaceAuthorizationHash !== authorization.namespaceAuthorizationHash ||
        ctx.authorization.evidenceHash !== authorization.evidenceHash
      ) {
        throw new V4RegistryError("source_mismatch", "scope authorization differs from configured scope");
      }
      const first = await observeAndVerify(ctx);
      return {
        evidenceHash: authorization.evidenceHash,
        validUntil: first.validUntil,
        finish: async () => {
          const second = await observeAndVerify(ctx);
          if (second.verified.liveAuthorizationHash !== first.verified.liveAuthorizationHash) {
            throw new V4RegistryError("authority_stale", `HNS binding changed during scope verification on ${ctx.tld}`);
          }
        },
      };
    },
  };
}

/** Shared live holder-resolution proof port (for DNS zone sync): verifies live confirmed HNS
 * CLOSED root and optional `_evm`/glue delegation, with a real `finish()` recheck, while
 * keeping existing holder resolution separate from issuance eligibility during pause or lapse. */
export function createHsdResolutionNamespaceProofPort(
  options: HsdProofPortOptions & { expectedNamespaceAuthorizationHash?: Hex },
): V4NamespaceProofPort {
  const validity = BigInt(options.proofValiditySeconds ?? 3600);
  const nowSec = options.nowSec ?? (() => BigInt(Math.floor(Date.now() / 1000)));
  const observeForResolution = async (ctx: {
    tld: string;
    source: { chainId: number; registry: Address };
    authority: AuthorityStateV4;
  }) => {
    let obs: HnsNameBindingObservation;
    try {
      obs = await options.client.observeNameBinding(ctx.tld);
    } catch (error) {
      if (error instanceof HnsObservationUnavailableError) {
        throw new V4RegistryError("authority_stale", error.message);
      }
      throw new V4RegistryError("authority_stale", error instanceof Error ? error.message : String(error));
    }
    if (!obs.synced || obs.nameState !== "CLOSED" || obs.expired) {
      throw new V4RegistryError("authority_stale", `HNS namespace ${ctx.tld} is not synced and CLOSED`);
    }
    checkDelegationAndGlue(obs, ctx.source.registry, ctx.source.chainId, options);
    if (
      options.expectedNamespaceAuthorizationHash &&
      ctx.authority.authorizationHash !== options.expectedNamespaceAuthorizationHash
    ) {
      throw new V4RegistryError("namespace_mismatch", `authority authorizationHash differs from pinned expectation on ${ctx.tld}`);
    }
    const now = nowSec();
    const hnsExpiry =
      obs.remainingBlocks !== null
        ? BigInt(obs.blockTimeSeconds) + BigInt(Math.max(0, obs.remainingBlocks)) * HNS_BLOCK_TARGET_SECONDS_V5
        : now + validity;
    const validUntil = now + validity < hnsExpiry ? now + validity : hnsExpiry;
    return { obs, validUntil };
  };

  return {
    async verifyNamespace(ctx) {
      const first = await observeForResolution(ctx);
      return {
        namespaceAuthorizationHash: ctx.authority.authorizationHash,
        validUntil: first.validUntil,
        finish: async () => {
          await observeForResolution(ctx);
        },
      };
    },
  };
}
