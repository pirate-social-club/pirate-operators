import assert from "node:assert/strict";
import { randomUUID, X509Certificate } from "node:crypto";
import { readdirSync } from "node:fs";
import { readdir, rename, unlink } from "node:fs/promises";
import { isIPv4, isIPv6 } from "node:net";
import { dirname, join } from "node:path";
import { exact, object } from "../../packages/community/common.ts";
import { primaryRegistrarKeys } from "../../packages/community-setup/primary-registrar.ts";
import { hash, privateDirectory, rawDigest, syncDirectory, writePrivateFileOnce } from "./backend-state.ts";
import { canonicalPublicKeyIdentity, readPrivateText, verifyRecord, type SignedRecord } from "./installed-records.ts";
import { privateDirectoryNow, readFileNow } from "./private-files-now.ts";
import { canonicalProfile } from "./profile-canonical.ts";
import type { PublicIngress } from "./public-ingress.ts";
import { openRegularNoSymlinkFile } from "./hns-redirect-entrance.ts";

export interface PrimaryIdentity { communityId: string; installationId: string; enrollmentId: string }
export interface PrimaryPlacement { ipv4: string; ipv6: string | null; hostFingerprint: string }
interface Approval extends PrimaryIdentity, PrimaryPlacement {
  schema: "pirate.hns-primary-approval/1";
  origin: string;
  spkiSha256: string;
  issuedAt: number;
  sequence: number;
}
export type PrimaryRefusal = "hns_primary_approval_missing" | "hns_primary_approval_damaged" |
  "hns_primary_approval_mismatch" | "hns_primary_approval_older" | "hns_primary_approval_unreadable";

export function primaryPlacement(value: unknown): PrimaryPlacement {
  const row = object(value);
  exact(row, ["ipv4", "ipv6", "hostFingerprint"]);
  const { ipv4, ipv6, hostFingerprint } = row;
  assert(typeof ipv4 === "string" && isIPv4(ipv4) && (ipv6 === null ||
    (typeof ipv6 === "string" && isIPv6(ipv6) && new URL("https://[" + ipv6 + "]").hostname === "[" + ipv6 + "]")) &&
    typeof hostFingerprint === "string" && rawDigest(hostFingerprint), "hns_primary_placement_invalid");
  return { ipv4, ipv6, hostFingerprint };
}

/** A community must come back on another machine. The old one, or a snapshot of it, would open
 * on the approval that it already has. A rebuilt server is another machine and may keep its address. */
export function requireOtherMachine(policy: { hostFingerprint: string; ingress: PublicIngress }, next: PrimaryPlacement) {
  const { tls } = policy.ingress;
  assert(tls.kind === "hns-primary", "hns_primary_placement_invalid");
  const prior = primaryPlacement(tls.placement);
  assert(prior.hostFingerprint === policy.hostFingerprint && prior.hostFingerprint !== next.hostFingerprint &&
    prior.ipv6 === next.ipv6, "community_return_other_machine");
  return prior;
}

/** No address belongs to both servers, except the one that this server took over. */
export function requireReturnAddresses(site: { own: string[]; old: string[] }, prior: PrimaryPlacement, next: PrimaryPlacement) {
  assert(site.own.includes(next.ipv4) && site.old.includes(prior.ipv4) &&
    site.old.every(ip => ip === next.ipv4 || !site.own.includes(ip)), "community_return_site_invalid");
}

export function requireRegistrarPins() {
  const keys = primaryRegistrarKeys;
  assert(keys.length >= 1 && keys.length <= 2 && new Set(keys.map(k => k.keyId)).size === keys.length &&
    new Set(keys.map(canonicalPublicKeyIdentity)).size === keys.length, "hns_primary_trust_unavailable");
  return keys;
}

/** This admits only a closed start. The member gate always needs primaryAdmission. */
export function requireCanonicalTrust(p: PublicIngress) {
  if (p.tls.kind === "public-acme" || p.tls.kind === "local-fixture-ca") return;
  assert(p.tls.kind === "hns-primary" && p.tls.placement, "hns_primary_trust_unavailable");
  requireRegistrarPins();
  return primaryPlacement(p.tls.placement);
}

export function primaryIdentity(ids: PrimaryIdentity) {
  const { communityId, installationId, enrollmentId } = ids;
  for (const id of [communityId, installationId, enrollmentId])
    assert(typeof id === "string" && /^0x[0-9a-f]{64}$/.test(id), "hns_primary_identity_invalid");
  return { communityId, installationId, enrollmentId };
}

/** Use the actual key, never a rollover pin. The same file digest binds the
 * checked private key, the listener's descriptors and loopback HTTPS. */
export async function primaryCa(p: PublicIngress) {
  if (p.tls.kind !== "hns-primary") return undefined;
  requireCanonicalTrust(p);
  const h = p.tls.entrance;
  const file = await openRegularNoSymlinkFile(h.tlsCertFile, 65536, "hns_tls_cert_file_invalid");
  try {
    const bytes = await file.readFile();
    assert.equal(hash(bytes), h.tlsCertSha256, "hns_tls_cert_changed");
    return bytes;
  } finally { await file.close(); }
}

function checked(value: unknown) {
  const row = object(value);
  exact(row, ["schema", "keyId", "body", "signature"]);
  const key = requireRegistrarPins().find(k => k.keyId === row.keyId);
  assert(key);
  const body = verifyRecord(value as SignedRecord<Approval>, key);
  exact(object(body), ["schema", "origin", "communityId", "installationId", "enrollmentId", "hostFingerprint",
    "ipv4", "ipv6", "spkiSha256", "issuedAt", "sequence"]);
  assert(body.schema === "pirate.hns-primary-approval/1" && Number.isSafeInteger(body.issuedAt) &&
    body.issuedAt > 0 &&
    Number.isSafeInteger(body.sequence) && body.sequence > 0);
  return body;
}

/** A status reply may name a newer server. Its signed sequence can be
 * used to ask again, but the approval itself still has to pass intake. */
export function primarySequence(p: PublicIngress, ids: PrimaryIdentity, value: unknown) {
  const body = checked(value);
  assert(body.origin === p.origin && body.communityId === ids.communityId &&
    body.installationId === ids.installationId && body.enrollmentId === ids.enrollmentId,
    "hns_primary_approval_mismatch");
  const { ipv4, ipv6, hostFingerprint, spkiSha256 } = body;
  primaryPlacement({ ipv4, ipv6, hostFingerprint });
  assert(typeof spkiSha256 === "string" && rawDigest(spkiSha256), "hns_primary_approval_invalid");
  return body.sequence;
}

async function matches(p: PublicIngress, ids: PrimaryIdentity, body: Approval) {
  const placement = requireCanonicalTrust(p);
  assert(placement && p.tls.kind === "hns-primary");
  const cert = new X509Certificate((await primaryCa(p))!);
  const spkiSha256 = hash(cert.publicKey.export({ type: "spki", format: "der" }));
  return canonicalProfile(body) === canonicalProfile({ schema: "pirate.hns-primary-approval/1",
    origin: p.origin, ...primaryIdentity(ids), ...placement, spkiSha256, issuedAt: body.issuedAt, sequence: body.sequence });
}

const directory = (p: PublicIngress) => join(dirname(p.configurationFile), "wizard");
const current = "primary-approval.json";
const archive = (n: number) => "primary-approval-" + n + ".json";
const encode = (value: unknown) => canonicalProfile(value) + "\n";
const committed = (n: number) => "primary-approval-" + n + ".done";
async function history(dir: string) {
  await privateDirectory(dir);
  return historyAmong(await readdir(dir));
}
function historyAmong(names: string[]) {
  let latest = 0;
  for (const name of names) {
    const found = /^primary-approval-([1-9][0-9]*)[.](json|done)$/.exec(name);
    if (found) latest = Math.max(latest, Number(found[1]));
  }
  return { latest, present: names.includes(current), complete: names.includes(committed(latest)) };
}

// The installed service owns the operation lease. Serialize delivery and
// local recovery so the watch cannot race a publication in the same service.
let writing = Promise.resolve();
function serialized<T>(action: () => Promise<T>) {
  const result = writing.then(action);
  writing = result.then(() => {}, () => {});
  return result;
}

// Never replace a valid newer current file even if its archive was lost.
// A malformed current file cannot lower the numbered history's floor.
function checkReplacement(saved: string | undefined, bytes: string, sequence: number) {
  if (!saved || saved === bytes) return;
  let prior: Approval;
  try {
    const parsed = JSON.parse(saved);
    prior = checked(parsed);
    if (encode(parsed) === bytes) return;
  } catch { return; }
  assert(sequence > prior.sequence, "hns_primary_approval_older");
}

/** The installed service holds the lease. Never remove an active writer's
 * private staging file or a different kind of Wizard artifact. */
export function clearPrimaryWrites(p: PublicIngress) {
  return serialized(async () => {
    const dir = directory(p);
    await privateDirectory(dir);
    for (const name of await readdir(dir))
      if (/^\.primary-[0-9a-f-]{36}$|^\.unfinished-\.primary-[0-9a-f-]{36}\.[0-9a-f-]{36}$/.test(name))
        await unlink(join(dir, name));
  });
}

async function replace(dir: string, path: string, bytes: string) {
  const pending = join(dir, ".primary-" + randomUUID());
  try {
    await writePrivateFileOnce(pending, Buffer.from(bytes));
    await rename(pending, path);
    await syncDirectory(dir);
  } finally { await unlink(pending).catch(() => {}); }
}

/** The signed request stays on this installation. Use the same private
 * staging, startup cleanup and writer as the numbered records. */
export function primaryRecheckFile(p: PublicIngress) {
  const dir = directory(p), file = join(dir, "primary-recheck.json");
  return {
    read: () => serialized(async (): Promise<unknown> => {
      await privateDirectory(dir);
      try { return JSON.parse(await readPrivateText(file, 65536)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return null;
      }
    }),
    write: (value: unknown) => serialized(async () => {
      await privateDirectory(dir);
      await replace(dir, file, encode(value));
    }),
    clear: () => serialized(async () => {
      await privateDirectory(dir);
      await unlink(file).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
      await syncDirectory(dir);
    }),
  };
}

async function publish(dir: string, bytes: string, sequence: number, complete: boolean) {
  await replace(dir, join(dir, current), bytes);
  // Only a cut before this point allows local recovery. A subsequent
  // deletion or rollback of current must close the site.
  if (!complete) await writePrivateFileOnce(join(dir, committed(sequence)), Buffer.from(hash(bytes)));
}

/** No network, clock expiry or inherited readiness. Never fall back to an
 * earlier approval, even if it happens to match this address again. */
export function primaryAdmission(p: PublicIngress, ids: PrimaryIdentity, readOnly = false,
  onMismatch?: (sequence: number) => void) {
  return serialized(async (): Promise<PrimaryRefusal | null> => {
    const dir = directory(p);
    try {
      const { latest, present, complete } = await history(dir);
      if (!latest) return present ? "hns_primary_approval_damaged" : "hns_primary_approval_missing";
      const bytes = await readPrivateText(join(dir, archive(latest)), 8192);
      const signed = JSON.parse(bytes), body = checked(signed);
      assert(body.sequence === latest && bytes === encode(signed));
      const saved = present ? await readPrivateText(join(dir, current), 8192) : undefined;
      const recover = !complete && !readOnly;
      if (recover) checkReplacement(saved, bytes, latest);
      else {
        if (saved === undefined) return "hns_primary_approval_missing";
        if (saved !== bytes) {
          if (checked(JSON.parse(saved)).sequence < latest) return "hns_primary_approval_older";
          return "hns_primary_approval_damaged";
        }
        if (!complete) return "hns_primary_approval_damaged";
      }
      if (!await matches(p, ids, body)) {
        if (onMismatch) onMismatch(primarySequence(p, ids, signed));
        return "hns_primary_approval_mismatch";
      }
      if (recover) {
        await publish(dir, bytes, latest, false);
        assert.equal(await readPrivateText(join(dir, current), 8192), bytes);
      }
      assert.equal(await readPrivateText(join(dir, committed(latest)), 64), hash(bytes));
      return null;
    } catch (error) {
      const { code, syscall } = error as NodeJS.ErrnoException;
      if (code === "ENOENT") return "hns_primary_approval_missing";
      if (syscall && code && !["ENOTDIR", "EISDIR", "ELOOP", "ENAMETOOLONG"].includes(code)) {
        console.warn({ event: "hns_primary_approval_unreadable", code });
        return "hns_primary_approval_unreadable";
      }
      return "hns_primary_approval_damaged";
    }
  });
}

/** All that a read-only `primaryAdmission` looks at, in one turn. It asks no
 * clock, so equal bytes give the same answer there. A missing file throws. */
export function primaryAdmissionBytes(p: PublicIngress): Buffer[] {
  assert(p.tls.kind === "hns-primary");
  const dir = directory(p);
  privateDirectoryNow(dir);
  const { latest, present, complete } = historyAmong(readdirSync(dir));
  return [Buffer.from(JSON.stringify([latest, present, complete])), readFileNow(join(dir, archive(latest)), 8192),
    readFileNow(join(dir, current), 8192), readFileNow(join(dir, committed(latest)), 64),
    readFileNow(p.tls.entrance.tlsCertFile, 65536, true)];
}

/** Whether intake of these bytes would change nothing. The registrar repeats a
 * delivered approval on every status read. Never an admission by itself. */
export function primaryApprovalSaved(p: PublicIngress, value: unknown) {
  return serialized(async () => {
    try {
      const { sequence } = checked(value), bytes = encode(value), dir = directory(p);
      const { latest, present, complete } = await history(dir);
      return present && complete && latest === sequence &&
        await readPrivateText(join(dir, current), 8192) === bytes &&
        await readPrivateText(join(dir, archive(latest)), 8192) === bytes;
    } catch { return false; }
  });
}

export function acceptPrimaryApproval(p: PublicIngress, ids: PrimaryIdentity, value: unknown) {
  const candidate = structuredClone(value);
  const identity = primaryIdentity(ids);
  return serialized(async () => {
    const body = checked(candidate);
    assert(await matches(p, identity, body), "hns_primary_approval_mismatch");
    const dir = directory(p), bytes = encode(candidate);
    const { latest, present, complete } = await history(dir);
    assert(body.sequence >= latest, "hns_primary_approval_older");
    const saved = present ? await readPrivateText(join(dir, current), 8192) : undefined;
    checkReplacement(saved, bytes, body.sequence);
    const file = join(dir, archive(body.sequence));
    const published = body.sequence === latest && complete;
    if (published) {
      // The commit digest must agree before replacing either damaged copy.
      assert.equal(await readPrivateText(join(dir, committed(latest)), 64), hash(bytes), "hns_primary_approval_older");
      const prior = await readPrivateText(file, 8192).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (prior !== bytes) {
        checkReplacement(prior, bytes, body.sequence);
        await replace(dir, file, bytes);
      }
    } else if (body.sequence > latest) await writePrivateFileOnce(file, Buffer.from(bytes));
    assert.equal(await readPrivateText(file, 8192), bytes, "hns_primary_approval_older");
    if (published && saved === bytes) return;
    await publish(dir, bytes, body.sequence, published);
    assert.equal(await readPrivateText(join(dir, current), 8192), bytes);
  });
}
