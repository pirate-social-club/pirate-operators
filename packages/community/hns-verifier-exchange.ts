// Private registrar protocol. A tag authenticates the exact bytes, including
// the complete challenge URL. The answer covers that tag and the observed peer and site bytes.
export const lifetimeMs = 10_000;
export type VerifierKeys = { requestKey: string; answerKey: string };

export type VerifierReason = "hns_verifier_busy" | "hns_sources_disagree" | "hns_name_missing" | "hns_verifier_unavailable";

export function isVerifierReason(value: unknown): value is VerifierReason {
  return value === "hns_verifier_busy" || value === "hns_sources_disagree" ||
    value === "hns_name_missing" || value === "hns_verifier_unavailable";
}

export class VerifierFailure extends Error {
  readonly reason: VerifierReason;
  constructor(reason: VerifierReason = "hns_verifier_unavailable") {
    super(reason);
    this.reason = reason;
  }
}

export function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("hns_verifier_unavailable");
}

const challenge = /^enrollmentId=0x[a-f0-9]{64}&communityId=0x[a-f0-9]{64}&installationId=0x[a-f0-9]{64}&nonce=0x[a-f0-9]{64}$/;

export function checkChallenge(url: unknown, origin: string): asserts url is string {
  const prefix = origin + "/.well-known/pirate-community.json?";
  requireValid(typeof url === "string" && url.startsWith(prefix) && challenge.test(url.slice(prefix.length)));
}

export function remaining(issuedAt: number) {
  const elapsed = Date.now() - issuedAt;
  requireValid(Number.isSafeInteger(issuedAt) && elapsed >= 0 && elapsed < lifetimeMs);
  return lifetimeMs - elapsed;
}

// Only the verifier compares different clocks. The issuing Worker still
// enforces remaining() against its own clock, including the return trip.
export function verifierWindow(issuedAt: number, receivedAt: number) {
  const skewMs = 1000;
  requireValid(Number.isSafeInteger(issuedAt) && issuedAt <= receivedAt + skewMs);
  const rememberUntil = issuedAt + lifetimeMs + skewMs;
  // A repeated request could arrive after this read's local deadline.
  return { deadline: Math.min(receivedAt + lifetimeMs, rememberUntil), rememberUntil };
}

function unhex(value: unknown) {
  requireValid(typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
  return new Uint8Array(value.match(/../g)!.map(pair => parseInt(pair, 16)));
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function newExchangeId() {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

export function verifierKeys({ requestKey, answerKey }: VerifierKeys) {
  requireValid(requestKey !== answerKey);
  return { request: unhex(requestKey), answer: unhex(answerKey) };
}

function macInput(body: Uint8Array, requestTag?: string) {
  const direction = requestTag === undefined ? "request" : "answer:" + requestTag;
  const prefix = new TextEncoder().encode("pirate.hns-verifier/1:" + direction + "\n");
  const bytes = new Uint8Array(prefix.length + body.length);
  bytes.set(prefix);
  bytes.set(body, prefix.length);
  return bytes;
}

const algorithm = { name: "HMAC", hash: "SHA-256" };
export async function authenticate(secret: Uint8Array<ArrayBuffer>, body: Uint8Array, requestTag?: string) {
  const key = await crypto.subtle.importKey("raw", secret, algorithm, false, ["sign"]);
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, macInput(body, requestTag))));
}

export async function verifyTag(secret: Uint8Array<ArrayBuffer>, tag: unknown, body: Uint8Array, requestTag?: string) {
  const key = await crypto.subtle.importKey("raw", secret, algorithm, false, ["verify"]);
  requireValid(await crypto.subtle.verify("HMAC", key, unhex(tag), macInput(body, requestTag)));
}

// Preserve the exact site bytes after a single bounded metadata line. Never
// infer observations from the site's headers or JSON, even on an HTTPS read.
export interface ObservedPeer { ipv4: string; ipv6: string | null; spkiSha256: string }
export const observationLimit = 256;
const peers = new WeakMap<Response, Readonly<ObservedPeer>>();
export function observedPeer(response: Response) { return peers.get(response); }
export function peerResponse(response: Response, observed: ObservedPeer) {
  peers.set(response, Object.freeze(observed));
  return response;
}
