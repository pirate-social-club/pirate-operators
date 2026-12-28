// A replacement cannot inherit setup consent, move the installed identity,
// change after review, authorize publication or fork on interrupted approval.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { canonicalDigest } from "../deploy/linux/installed-records.ts";
import {
  checkMemberReservation, memberSuccessorReview, reserveMemberSuccessor,
  type MemberSuccessorFacts,
} from "../deploy/linux/member-successor.ts";

const pin = (digit: string) => digit.repeat(64);
const pairing = { purpose: "replace-member" as const, reviewId: pin("a") };

// Shape-only public values. No issuer, phone, pairing service or packer runs.
function facts(): MemberSuccessorFacts {
  const installationId = "upstream-test", canonicalOrigin = "https://upstream.test";
  const communityId = "0x" + pin("1"), ens = "community.eth";
  const origins = ["https://community.eth", "https://community.eth.limo"];
  const phone = { ipv4: "192.0.2.8", revision: 2, publicKey: "A".repeat(43), origins };
  const member = { schema: "pirate.member-install/1", installationId, canonicalOrigin,
    expectedCommunityId: communityId, ens, phone, generation: 2, sourceCommit: "b".repeat(40),
    version: "1+bbbbbbbb", inventorySha256: pin("2"), packerSha256: pin("3") };
  return {
    installed: { installationId, canonicalOrigin, communityId, ens, member, policyGeneration: 7,
      policyDigest: pin("4"), admissionSha256: pin("5"), publicationPin: pin("6"), trustDigest: pin("7"),
      ingress: { kind: "hns-primary", origin: canonicalOrigin, ipv4: phone.ipv4, phone: structuredClone(phone) },
      savedOrigins: origins.slice() },
    issuerTrustDigest: pin("7"), installedPhonePublicKey: phone.publicKey,
    release: { bootstrapDigest: pin("8"), sourceHead: "c".repeat(40), version: "2+cccccccc",
      inventorySha256: pin("9"), packerSha256: pin("d") },
  };
}

test("only a separate paired choice reserves the reviewed member replacement", async t => {
  const directory = await mkdtemp(join(tmpdir(), "member-successor-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = facts();
  const { review, digest } = memberSuccessorReview(input, pairing);
  const choice = { action: "approve-replacement", digest };
  const expected = {
    schema: "pirate.member-replacement-review/1", reviewId: pin("a"),
    policyGeneration: 7, policyDigest: pin("4"), admissionSha256: pin("5"), publicationPin: pin("6"),
    trustDigest: pin("7"), bootstrapDigest: pin("8"),
    member: { ...input.installed.member, generation: 2, sourceCommit: "c".repeat(40),
      version: "2+cccccccc", inventorySha256: pin("9"), packerSha256: pin("d") },
  };
  assert.deepEqual(review, expected);
  assert.equal(digest, canonicalDigest(expected));
  await assert.rejects(checkMemberReservation(directory, input, pairing, digest), { code: "ENOENT" });
  for (const body of [input.installed.member, { digest }, { ...choice, publish: true },
    { ...choice, digest: canonicalDigest(input.installed.member) },
    { ...choice, digest: canonicalDigest(review.member) }]) {
    await assert.rejects(reserveMemberSuccessor(directory, input, pairing, body));
  }
  for (const other of [{ ...pairing, purpose: "setup" }, { ...pairing, reviewId: pin("f") }]) {
    await assert.rejects(reserveMemberSuccessor(directory, input, other, choice));
  }
  const changes: Array<(f: MemberSuccessorFacts) => void> = [
    f => { f.installed.member.schema = "pirate.listener-offline-check/1"; },
    f => { f.installed.installationId = "another-test"; },
    f => { f.installed.canonicalOrigin = "https://another.test"; },
    f => { f.installed.communityId = "0x" + pin("2"); },
    f => { f.installed.ens = "COMMUNITY.eth"; },
    f => { f.installed.ingress.kind = "web2"; },
    f => { f.installed.ingress.origin = "https://another.test"; },
    f => { f.installed.ingress.ipv4 = "192.0.2.9"; },
    f => { f.installed.ingress.phone.revision++; },
    f => { f.installed.ingress.phone.origins.pop(); },
    f => { f.installed.savedOrigins.reverse(); },
    f => { f.installedPhonePublicKey = "B".repeat(42) + "A"; },
    f => { f.issuerTrustDigest = pin("0"); },
    f => { f.installed.trustDigest = f.issuerTrustDigest = pin("0"); },
    f => { f.installed.policyGeneration++; },
    f => { f.installed.policyDigest = pin("0"); },
    f => { f.installed.admissionSha256 = pin("0"); },
    f => { f.installed.publicationPin = pin("0"); },
    f => { f.release.bootstrapDigest = pin("0"); },
    f => { f.release.sourceHead = "cccccccc" + "d".repeat(32); },
    f => { f.release.version = "3+cccccccc"; },
    f => { f.release.inventorySha256 = pin("0"); },
    f => { f.release.packerSha256 = pin("0"); },
  ];
  for (const change of changes) {
    const changed = facts();
    change(changed);
    await assert.rejects(reserveMemberSuccessor(directory, changed, pairing, choice));
  }
  const old = facts();
  old.release.sourceHead = "b".repeat(40);
  old.release.version = "1+bbbbbbbb";
  assert.throws(() => memberSuccessorReview(old, pairing));
  assert.deepEqual(await readdir(directory), []);

  // Lose the first reply and reconstruct all inputs from scratch.
  await reserveMemberSuccessor(directory, input, pairing, choice);
  const [name] = await readdir(directory);
  const file = join(directory, name), original = await readFile(file);
  assert.equal(await checkMemberReservation(directory, facts(), pairing, digest), digest);
  await assert.rejects(reserveMemberSuccessor(directory, facts(), pairing, choice), { code: "EEXIST" });
  const alternative = facts();
  alternative.release.packerSha256 = pin("e");
  const revised = memberSuccessorReview(alternative, pairing);
  await assert.rejects(reserveMemberSuccessor(directory, alternative, pairing,
    { ...choice, digest: revised.digest }), { code: "EEXIST" });
  await assert.rejects(checkMemberReservation(directory, alternative, pairing, digest));
  const next = { ...pairing, reviewId: pin("f") };
  const other = memberSuccessorReview(input, next);
  await assert.rejects(reserveMemberSuccessor(directory, input, next,
    { ...choice, digest: other.digest }), { code: "EEXIST" });
  await assert.rejects(checkMemberReservation(directory, input, next, other.digest));
  assert.deepEqual(await readdir(directory), [name]);
  assert.deepEqual(await readFile(file), original);
  await writeFile(file, "{}\n");
  await assert.rejects(checkMemberReservation(directory, input, pairing, digest));
  await assert.rejects(reserveMemberSuccessor(directory, input, pairing, choice), { code: "EEXIST" });
  assert.equal(await readFile(file, "utf8"), "{}\n");
  t.diagnostic(JSON.stringify({ digest, reservations: 1 }));
});
