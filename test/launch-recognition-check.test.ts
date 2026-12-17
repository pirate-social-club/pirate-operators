// Lab only, with disposable keys and synthetic values.
//
// Ways the separate check could fail, written before the command:
// 1. It accepts another issuer's record when given that issuer's trust record.
// 2. It reads the saved record, or runs the stock reader, before it has
//    established the trust record.
// 3. It accepts a changed record, or a valid record that was not the reviewed one.
// 4. It accepts a digest in the wrong form, or an option such as a key.
// 5. It opens a connection, writes a file, or prints a path.
// 6. It reads a file that other users can read.
// 7. It verifies only the outer signature, and so accepts a correctly signed
//    record around a registration that another issuer signed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { canonicalDigest, signRecord, verifyRecord } from "../deploy/linux/installed-records.ts";
import { hashJson } from "../packages/community/common.ts";
import { disposableIssuer, finished, privateFiles, root, syntheticCommunity } from "./fixtures/synthetic-launch-signing.ts";

const blocked = 97;
const noNetwork = "data:text/javascript," + encodeURIComponent(
  `import net from "node:net"; net.Socket.prototype.connect = () => process.exit(${blocked});`);
const node = (args: string[]) => finished(process.execPath, ["--import", noNetwork, ...args]);
const harness = (name: string) => join(root, "harness", name);
const refused = (code: string) => ({ code: 1, signal: null, stdout: "", stderr: JSON.stringify({ error: code }) + "\n" });

interface Options { trust: string; record: string; "trust-digest": string; "record-digest": string; "body-digest": string }

test("a new process verifies the saved recognition record against the pinned issuer only", async (t) => {
  const probe = await node(["--input-type=module", "--eval", `await fetch("http://127.0.0.1:19090").catch(() => {});`]);
  assert.equal(probe.code, blocked, "the network guard does not work");

  const files = await privateFiles(t), c = await syntheticCommunity();

  // Both records are made by the stock commands.
  async function signedBy(name: string, keyId: string) {
    const issuer = disposableIssuer(keyId);
    const trust = await files.save(`${name}-trust.json`, issuer.trust), key = await files.save(`${name}-key.der`, issuer.der);
    const registration = files.path(`${name}-registration.json`), record = files.path(`${name}-recognition.json`);
    const first = await node([harness("managed-registration-cli.ts"), "generate",
      "--input", await files.save(`${name}-input.json`, c.registrationInput), "--trust", trust, "--key", key, "--output", registration]);
    assert.equal(first.code, 0, first.stderr);
    const signed: unknown = JSON.parse(await readFile(registration, "utf8")), body = c.recognitionBody(signed);
    const second = await node([harness("managed-recognition-signer-cli.ts"),
      "--trust", trust, "--trust-digest", hashJson(issuer.trust),
      "--registration", registration, "--registration-digest", JSON.parse(first.stdout).recordDigest,
      "--body", await files.save(`${name}-body.json`, body), "--body-digest", canonicalDigest(body),
      "--binding-digest", c.bindingDigest, "--community", c.communityId, "--project-id", "1", "--bucket-id", "2",
      "--key", key, "--output", record]);
    assert.equal(second.code, 0, second.stderr);
    // Canonical text written by hand, so the pin does not come from the code under test.
    const trustDigest = "0x" + createHash("sha256")
      .update(`{"keyId":"${keyId}","spki":"${issuer.trust.spki}"}`).digest("hex");
    const { recordDigest, bodyDigest } = JSON.parse(second.stdout);
    const options: Options = { trust, record, "trust-digest": trustDigest, "record-digest": recordDigest, "body-digest": bodyDigest };
    return { issuer, signed, options };
  }
  const launchSet = await signedBy("launch", "synthetic-service"), otherSet = await signedBy("other", "synthetic-other");
  const sameNameSet = await signedBy("same-name", "synthetic-service");
  const launch = launchSet.options, other = otherSet.options, sameName = sameNameSet.options;

  // The launch key signs a body that carries another issuer's registration. The
  // signing command refuses this, so signRecord makes it directly. Every pin is
  // right, so only the stock reader's check of the registration can refuse it.
  async function wrapping(name: string, registration: unknown): Promise<Options> {
    const { trust, der } = launchSet.issuer, body = c.recognitionBody(registration);
    const record = signRecord(body, trust, der);
    assert.deepEqual(verifyRecord(record, trust), body, "the outer signature must be valid");
    return { ...launch, record: await files.save(`${name}.json`, record),
      "record-digest": hashJson(record), "body-digest": canonicalDigest(body) };
  }
  // The same construction with the launch registration is accepted below.
  const control = await wrapping("control", launchSet.signed);
  const foreign = await wrapping("foreign", otherSet.signed), sameNameInside = await wrapping("same-name-inside", sameNameSet.signed);

  const altered = JSON.parse(await readFile(launch.record, "utf8"));
  altered.body.quotas.community = 9;
  const alteredRecord = await files.save("altered.json", altered);
  const exposed = await files.save("exposed.json", JSON.parse(await readFile(launch.trust, "utf8")));
  await chmod(exposed, 0o644);

  const before = (await readdir(files.directory)).sort();
  const check = async (change: Partial<Options> = {}, extra: string[] = []) => {
    const result = await node([harness("launch-recognition-check.ts"),
      ...Object.entries({ ...launch, ...change }).flatMap(([name, value]) => ["--" + name, value]), ...extra]);
    assert(!(result.stdout + result.stderr).includes(files.directory), "the check printed a path");
    return result;
  };

  const accepted = await check();
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.equal(accepted.stderr, "");
  assert.deepEqual(JSON.parse(accepted.stdout), { ok: true, check: "recognition-record",
    trustDigest: launch["trust-digest"], recordDigest: launch["record-digest"], bodyDigest: launch["body-digest"] });

  // A complete, valid set from another issuer passes only under its own pin.
  assert.equal((await check(other)).code, 0);
  assert.equal((await check(control)).code, 0);
  const absent = files.path("absent.json"), wrong = "0x" + "1".repeat(64);
  const cases: [string, Parameters<typeof check>, string][] = [
    ["another issuer's valid set under the launch pin", [{ ...other, "trust-digest": launch["trust-digest"] }], "recognition_check_trust_mismatch"],
    // The record does not exist, so this answer comes before any attempt to read it.
    ["the trust pin is checked before the record is opened", [{ "trust-digest": wrong, record: absent }], "recognition_check_trust_mismatch"],
    ["another issuer's record under the launch trust", [{ record: other.record, "record-digest": other["record-digest"] }], "record_issuer_mismatch"],
    ["another key with the launch key ID", [{ record: sameName.record, "record-digest": sameName["record-digest"] }], "record_signature_invalid"],
    ["another issuer's registration inside a correctly signed record", [foreign], "record_issuer_mismatch"],
    ["a registration by another key with the launch key ID inside one", [sameNameInside], "record_signature_invalid"],
    ["a changed record under its old digest", [{ record: alteredRecord }], "recognition_check_record_mismatch"],
    ["a changed record under its new digest", [{ record: alteredRecord, "record-digest": hashJson(altered) }], "record_signature_invalid"],
    ["another reviewed body", [{ "body-digest": "1".repeat(64) }], "recognition_check_body_mismatch"],
    ["a body digest with 0x", [{ "body-digest": "0x" + launch["body-digest"] }], "recognition_check_body_digest_invalid"],
    ["a trust digest without 0x", [{ "trust-digest": launch["trust-digest"].slice(2) }], "invalid_bytes32"],
    ["a trust file others can read", [{ trust: exposed }], "backend_private_file_required"],
    ["a key option", [{}, ["--key", absent]], "launch_arguments_invalid"],
  ];
  for (const [name, input, code] of cases) assert.deepEqual(await check(...input), refused(code), name);

  assert.deepEqual((await readdir(files.directory)).sort(), before, "the check wrote a file");
  t.diagnostic(JSON.stringify({ schema: "pirate.synthetic-recognition-check-proof/1", accepted: 3, refused: cases.length }));
});
