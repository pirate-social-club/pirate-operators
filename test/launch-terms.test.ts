// Compares synthetic terms with a synthetic registration input and with a
// registration that carries a real fixture signature. The expected digest comes
// from hand-written canonical text.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { launchFiles, refused, runLaunch } from "./fixtures/launch-cli.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";

const SCRIPT = "launch-terms.ts";
const validFrom = 1_800_000_000, expiresAt = 2_115_360_000;
// The same limits and cap that the fixture's registration is signed with.
const limits = { songs: 2, pinAdds: 10, pinBytes: "16777216", recognitionRequests: 8, postFeeWei: "90000000000000" };
const terms = { schema: "pirate.managed-launch-terms/1", limits, validFrom, expiresAt, requestCap: 1,
  quotas: { service: 1000, community: 500 } };
const digest = "0x" + createHash("sha256").update('{"expiresAt":2115360000,"limits":{"pinAdds":10,' +
  '"pinBytes":"16777216","postFeeWei":"90000000000000","recognitionRequests":8,"songs":2},' +
  '"quotas":{"community":500,"service":1000},"requestCap":1,"schema":"pirate.managed-launch-terms/1",' +
  '"validFrom":1800000000}').digest("hex");

test("the terms record has one digest and refuses an incomplete or loose record", async (t) => {
  const files = await launchFiles(t);
  let count = 0;
  const record = async (value: object) => {
    const file = await files.json(`terms-${++count}.json`, value);
    return runLaunch(SCRIPT, ["record", "--terms", file.path, "--terms-sha256", file.sha256]);
  };
  const accepted = await record(terms);
  assert.equal(accepted.code, 0, accepted.stderr);
  const { warnings, ...recorded } = JSON.parse(accepted.stdout);
  assert.deepEqual(recorded, { ok: true, termsDigest: digest, terms, windowSeconds: 315_360_000 });
  // Every limit of these terms is small, and each is named with the songs it is enough for.
  assert.deepEqual(warnings.map((line: string) => /^(\S+) is enough for about (\d+) songs/.exec(line)?.slice(1)), [["songs", "2"], ["pinAdds", "3"],
    ["pinBytes", "0"], ["recognitionRequests", "4"], ["postFeeWei", "3"], ["quotas.service", "250"], ["quotas.community", "125"]]);
  // A thousand songs a day for these ten years, each of the largest size with the longest lyrics, need 98,550,000 MiB.
  const room = async (mib: bigint) => JSON.parse((await record({ ...terms, limits: { ...limits, pinBytes: String(mib * 1024n ** 2n) } })).stdout)
    .warnings.filter((line: string) => line.startsWith("pinBytes"));
  assert.match((await room(98_549_999n)).join(), /^pinBytes is enough for about 3649999 songs, fewer than 1000 a day/);
  assert.deepEqual(await room(98_550_000n), []);
  // People copy the examples, so a site made from one must not stop early.
  for (const [guide, title] of [["docs/BARE-SERVER-GUIDE.md", "### Publishing terms"], ["docs/self-hosting/launch-commands.md", "## Launch terms"]] as const) {
    const example = (await readFile(guide, "utf8")).split(title + "\n")[1]!.split("```json\n")[1]!.split("```")[0]!;
    const copied = await record(JSON.parse(example));
    assert.equal(copied.code, 0, guide + copied.stderr);
    assert.deepEqual(JSON.parse(copied.stdout).warnings, [], guide);
  }

  const { quotas: _quotas, ...withoutQuotas } = terms;
  for (const [value, code] of [
    [withoutQuotas, "invalid_fields"],
    [{ ...terms, note: "synthetic" }, "invalid_fields"],
    [{ ...terms, schema: "other" }, "terms_schema_invalid"],
    [{ ...terms, limits: { ...limits, songs: "2" } }, "invalid_integer"],
    [{ ...terms, limits: { ...limits, pinBytes: 16777216 } }, "invalid_amount"],
    [{ ...terms, limits: { ...limits, postFeeWei: "0" } }, "terms_total_invalid"],
    [{ ...terms, expiresAt: validFrom }, "terms_window_invalid"],
  ] as const) assert.deepEqual(await record(value), refused(code), code);
});

test("the registration input must carry every accepted limit, date and cap explicitly", async (t) => {
  const files = await launchFiles(t), accepted = await files.json("terms.json", terms);
  const grant = { limits, validFrom, expiresAt }, moderation = { budgetPeriod: "synthetic", requestCap: 1 };
  const input = { schema: "pirate.managed-registration-input/1", grant, moderation };
  let count = 0;
  const compare = async (value: object, termsDigest = digest) => {
    const file = await files.json(`registration-${++count}.json`, value);
    return runLaunch(SCRIPT, ["registration", "--terms", accepted.path, "--terms-sha256", accepted.sha256,
      "--terms-digest", termsDigest, "--registration", file.path, "--registration-sha256", file.sha256]);
  };
  const same = await compare(input);
  assert.equal(same.code, 0, same.stderr);
  assert.deepEqual(JSON.parse(same.stdout), { ok: true, check: "registration-input", termsDigest: digest,
    compared: ["limits", "validFrom", "expiresAt", "requestCap"], notInThisFile: ["quotas"] });

  assert.deepEqual(await compare(input, "0x" + "1".repeat(64)), refused("terms_digest_mismatch"));
  for (const [name, value] of Object.entries({ songs: 3, pinAdds: 11, pinBytes: "16777217",
    recognitionRequests: 9, postFeeWei: "90000000000001" }))
    assert.deepEqual(await compare({ ...input, grant: { ...grant, limits: { ...limits, [name]: value } } }),
      refused("terms_limits_mismatch"), name);
  for (const [value, code] of [
    [{ ...input, grant: { ...grant, validFrom: validFrom + 1 } }, "terms_window_mismatch"],
    [{ ...input, grant: { ...grant, expiresAt: expiresAt - 1 } }, "terms_window_mismatch"],
    [{ ...input, moderation: { ...moderation, requestCap: 2 } }, "terms_request_cap_mismatch"],
    // The registration command would choose these dates itself.
    [{ ...input, grant: { limits, validFrom } }, "terms_grant_not_explicit"],
    [{ ...input, grant: { limits, provisioningNowSeconds: validFrom, expiresAt } }, "terms_grant_not_explicit"],
    [{ ...input, grant: { ...grant, provisioningNowSeconds: validFrom } }, "terms_grant_not_explicit"],
  ] as const) assert.deepEqual(await compare(value), refused(code), code);
});

test("the recognition configuration must carry both quotas and the same signed terms", async (t) => {
  const files = await launchFiles(t), accepted = await files.json("terms.json", terms), f = await renewalFixture();
  const signed = (from = validFrom, to = expiresAt) => f.config("synthetic", from, to).registrations[0]!;
  const body = { schema: "pirate.shared-recognition-service/1", profile: {}, binding: {}, journal: {},
    quotas: terms.quotas, communities: [signed()] };
  let count = 0;
  const compare = async (value: object) => {
    const file = await files.json(`configuration-${++count}.json`, value);
    return runLaunch(SCRIPT, ["recognition", "--terms", accepted.path, "--terms-sha256", accepted.sha256,
      "--terms-digest", digest, "--configuration", file.path, "--configuration-sha256", file.sha256]);
  };
  const same = await compare(body);
  assert.equal(same.code, 0, same.stderr);
  assert.deepEqual(JSON.parse(same.stdout), { ok: true, check: "recognition-configuration", termsDigest: digest,
    compared: ["quotas", "limits", "validFrom", "expiresAt", "requestCap"], notInThisFile: [] });

  // The daily number of songs can change with each deployment, so it is no term.
  assert.equal((await compare({ ...body, dailySongs: 50 })).code, 0);

  const songs = signed(), cap = signed();
  songs.body.grant.limits.songs = 3;
  cap.body.moderation.requestCap = 2;
  for (const [value, code] of [
    [{ ...body, quotas: { service: 1001, community: 500 } }, "terms_quotas_mismatch"],
    [{ ...body, quotas: { service: 1000, community: 501 } }, "terms_quotas_mismatch"],
    [{ ...body, communities: [songs] }, "terms_limits_mismatch"],
    [{ ...body, communities: [signed(validFrom, expiresAt - 1)] }, "terms_window_mismatch"],
    [{ ...body, communities: [cap] }, "terms_request_cap_mismatch"],
    [{ ...body, communities: [signed(), signed()] }, "terms_configuration_invalid"],
  ] as const) assert.deepEqual(await compare(value), refused(code), code);
});
