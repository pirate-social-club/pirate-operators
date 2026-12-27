import type { Address } from "viem";
import { bytes32, canonical, exact, hashJson, insist, object } from "../../../packages/community/common.ts";
import {
  MOSS_WINDOW_PROTOCOL, checkedMossWindowRequest, mossSigningPurpose, signingWire, type MossWindowRequest,
} from "./web2-moss-window.ts";

// Both sides of the installation window check this additional typed request.
// Keep the Worker’s shared protocol module and the other purposes unchanged.
const recheck = (data: unknown) => (data as { primaryType?: unknown } | null)?.primaryType === "PrimaryRecheck";
const account = (v: unknown) => typeof v === "string" && /^0x[0-9a-f]{40}$/.test(v) && !/^0x0+$/.test(v);
const positive = (v: unknown) => typeof v === "string" && /^[1-9][0-9]{0,15}$/.test(v) && Number.isSafeInteger(Number(v));

export function installationSigningPurpose(data: unknown, expected: Address) {
  return recheck(data) ? "installation-plan" as const : mossSigningPurpose(data, expected);
}

export function checkedSigningRequest(value: unknown, openerOrigin: string, signingOrigin: string): MossWindowRequest {
  const r = object(value);
  if (!recheck(r.data)) return checkedMossWindowRequest(value, openerOrigin, signingOrigin);
  exact(r, ["protocol", "kind", "channel", "requestDigest", "purpose", "expectedController", "network", "data"]);
  insist(r.protocol === MOSS_WINDOW_PROTOCOL && r.kind === "request" && r.network === "testnet" &&
    r.purpose === "installation-plan" && account(r.expectedController) && bytes32(r.channel) &&
    JSON.stringify(signingWire(r)).length <= 196608 && hashJson(signingWire(r.data)) === r.requestDigest,
    "web2_wallet_request_invalid");
  const d = object(r.data), domain = object(d.domain), types = object(d.types), message = object(d.message);
  exact(d, ["domain", "primaryType", "types", "message"]);
  exact(domain, ["name", "version", "chainId", "verifyingContract"]);
  exact(types, ["PrimaryRecheck"]);
  const fields = ["origin:string", "communityId:bytes32", "installationId:bytes32", "enrollmentId:bytes32",
    "hostFingerprint:bytes32", "previousSequence:uint64", "nonce:bytes32", "validUntil:uint64"]
    .map(field => { const [name, type] = field.split(":"); return { name, type }; });
  exact(message, fields.map(field => field.name!));
  const labels = typeof message.origin === "string" && message.origin.startsWith("https://")
    ? message.origin.slice(8).split(".") : [];
  insist(domain.name === "Pirate Handshake Primary" && domain.version === "1" && domain.chainId === 6343 &&
    account(domain.verifyingContract) && canonical(types.PrimaryRecheck) === canonical(fields) &&
    labels.length === 2 && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    labels[1] !== "localhost" && /[a-z]/.test(labels[1]!) &&
    typeof message.origin === "string" && new URL(message.origin).origin === message.origin &&
    positive(message.previousSequence) && positive(message.validUntil), "web2_wallet_request_invalid");
  for (const field of ["communityId", "installationId", "enrollmentId", "hostFingerprint", "nonce"]) bytes32(message[field]);
  return structuredClone(r) as unknown as MossWindowRequest;
}
