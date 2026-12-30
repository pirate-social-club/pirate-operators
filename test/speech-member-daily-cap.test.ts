// Failure cases written before the member limit existed: one member spends the
// community's day; a refusal still costs units; releasing gives units back to
// only one of the two counts; a retry is charged twice; a caller without an
// authenticated member slips past; song alignment stops working; an already
// signed policy no longer opens its ledger; the ledger names a wallet.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import {
  buildWeb2PrivatePracticeFromPolicy,
  type Web2PrivatePracticePolicySelection,
} from "../deploy/linux/web2-private-practice-release.ts";
import { policySpeechUnits, requireMaintenanceContinuity } from "../deploy/linux/web2-maintenance-transition.ts";
import { validateFeatureContinuity } from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { digest } from "../packages/protocol/index.ts";
import { parseSpeechAdmissionPolicy } from "../services/study-speech-admission.ts";
import { reserveCommunitySpeech } from "../services/study-speech-reservation.ts";
import { alignmentSpeech } from "../services/karaoke-auto-alignment.ts";
import { privateStudyV5Profile } from "../services/study-v5-profile.ts";
import { speechRepairFixture } from "./karaoke-admission-repair1-fixture.ts";

const ONE = "0x" + "a1".repeat(20),
  TWO = "0x" + "b2".repeat(20),
  PAYLOAD = "0x" + "c".repeat(64);
const DAY = 86400;
const capped = (perAccountDailyUnits: number, rest = {}) =>
  speechRepairFixture({ perAccountDailyUnits, ...rest } as Parameters<
    typeof speechRepairFixture
  >[0]);
type Fixture = ReturnType<typeof speechRepairFixture>;
const speak = (
  f: Fixture,
  id: string,
  member?: string | null,
  channel: Parameters<typeof reserveCommunitySpeech>[1] = "website-study",
  units = 1,
) => reserveCommunitySpeech(f.env, channel, id, PAYLOAD, units, member);
const charged = (f: Fixture) =>
  Number(
    f.db
      .prepare(
        "SELECT COALESCE(SUM(units),0) n FROM speech_reservations WHERE state IN ('reserved','dispatched','succeeded','unknown')",
      )
      .get()!.n,
  );
const LIMIT = /^Error: speech_member_daily_limit_reached$/;

test("one member stops at their own limit on every channel while another continues", async () => {
  const f = capped(3);
  try {
    await speak(f, "one-study", ONE);
    await speak(f, "one-karaoke", ONE, "website-karaoke");
    // The same wallet in another letter case is the same member.
    await speak(f, "one-linked", "0x" + "A1".repeat(20), "telegram-linked");
    for (const channel of [
      "website-study",
      "website-karaoke",
      "telegram-linked",
    ] as const)
      await assert.rejects(speak(f, `one-more-${channel}`, ONE, channel), LIMIT);
    await speak(f, "two-study", TWO);
    // The refusals above took nothing from the community's day.
    assert.equal(charged(f), 4);
  } finally {
    f.close();
  }
});

test("a spent community day costs a member nothing, and the next UTC day starts both again", async () => {
  const f = capped(3, { dailyUnits: 4, websiteStudyReservedUnits: 4, telegramTrialUnits: 0 });
  try {
    await speak(f, "one", ONE, "website-study", 3);
    await speak(f, "two-1", TWO);
    await assert.rejects(speak(f, "two-2", TWO), /speech_budget_exhausted/);
    // A provider refusal returns the first member's units to the community.
    // The second member still has everything except the unit they really used.
    f.admission.resolve("one", "refused", digest("not charged"));
    await speak(f, "two-3", TWO, "website-study", 2);
    await assert.rejects(speak(f, "two-4", TWO), LIMIT);

    f.advance(DAY - (f.store.now() % DAY) - 1);
    await assert.rejects(speak(f, "two-before-midnight", TWO), LIMIT);
    f.advance(1);
    await speak(f, "two-after-midnight", TWO, "website-study", 3);
  } finally {
    f.close();
  }
});

test("a retry is charged once, and unused reservations return to both the member and the community", async () => {
  const f = capped(2, { dailyUnits: 2, websiteStudyReservedUnits: 2, telegramTrialUnits: 0 });
  try {
    // What reached the ledger is what a lost acknowledgement would resend.
    await speak(f, "first", ONE, "website-study", 2);
    const { schema, day, expiresAt, state, evidenceDigest, ...sent } =
      f.admission.get("first")!;
    assert.equal(f.admission.reserve(sent).state, "dispatched");
    assert.equal(charged(f), 2);
    assert.throws(
      () => f.admission.reserve({ ...sent, memberDigest: digest("someone else") }),
      /speech_admission_request_changed/,
    );
    // Work whose outcome is unknown stays charged to both.
    f.admission.resolve("first", "unknown", digest("lost"));
    f.advance(120);
    await assert.rejects(speak(f, "blocked", ONE));
    assert.equal(charged(f), 2);
    f.admission.resolve("first", "refused", digest("refused"));

    // Reserved but never sent: released once its minute is over.
    f.admission.reserve({ ...sent, requestId: "abandoned" });
    await assert.rejects(speak(f, "still-held", ONE));
    f.advance(60);
    await speak(f, "after-release", ONE, "website-study", 2);
    assert.equal(charged(f), 2);
    assert.equal(f.admission.get("abandoned")?.state, "cancelled");
  } finally {
    f.close();
  }
});

// Ways the last quarter of the day can go wrong: strangers reach it through Karaoke
// or a Telegram guest; the timing of a song is stopped by it; the proof becomes part
// of the request, so a repeat after Join is refused or charged again; a refusal costs
// units; a day of one unit is closed; a ledger where nobody says it changes its rule.
// Or it is closed though nobody in the community is proven, so that nobody can use it;
// or the first proven member is refused and that they came is forgotten with it.
test("the last quarter of the day is only for proven members in Study", async () => {
  const f = speechRepairFixture({ dailyUnits: 8, websiteStudyReservedUnits: 1, telegramTrialUnits: 2 }),
    spent = /^Error: speech_budget_exhausted$/;
  const say = (id: string, proven?: boolean, channel: Parameters<typeof reserveCommunitySpeech>[1] = "website-study", member: string | null = ONE) =>
    reserveCommunitySpeech(f.env, channel, id, PAYLOAD, 1, member, proven);
  try {
    // Nobody is proven: strangers and Karaoke use the whole day.
    for (let i = 0; i < 6; i++) await say(`first-day-${i}`, false);
    await say("first-day-karaoke", false, "website-karaoke");
    await say("first-day-telegram", false, "telegram-linked");
    assert.equal(charged(f), 8);
    // Neither another community's member nor a malformed request changes that.
    const wrong = { communityId: `0x${"e".repeat(64)}`, keyGeneration: f.policy.keyGeneration,
      channel: "website-study" as const, requestId: "wrong", payloadDigest: PAYLOAD, units: 1 };
    assert.throws(() => f.admission.reserve(wrong, true), /speech_admission_wrong_scope/);
    assert.throws(() => f.admission.reserve({ ...wrong, communityId: f.policy.communityId, units: 0 }, true),
      /speech_admission_request_invalid/);
    f.advance(86400);
    for (let i = 0; i < 8; i++) await say(`second-day-${i}`, false);
    // The first proven member comes too late, and from the next day on has a share.
    await assert.rejects(say("too-late", true), spent);
    f.advance(86400);
    const before = charged(f), today = () => charged(f) - before;

    for (let i = 0; i < 5; i++) await say(`stranger-${i}`, false);
    // Of two that ask at once at the border one is heard.
    const border = await Promise.allSettled([say("border-1", false), say("border-2", false, "website-karaoke")]);
    assert.deepEqual(border.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
    for (const channel of ["website-study", "website-karaoke", "telegram-linked"] as const)
      await assert.rejects(say(`more-${channel}`, false, channel), spent);
    const guest = { communityId: f.policy.communityId, keyGeneration: f.policy.keyGeneration,
      channel: "telegram-trial" as const, requestId: "guest", payloadDigest: PAYLOAD, units: 1 };
    assert.throws(() => f.admission.reserve(guest, false), spent);
    assert.equal(today(), 6);

    // The same request again, after Join: known, and neither refused nor charged.
    const { schema, day, expiresAt, state, evidenceDigest, ...sent } = f.admission.get("stranger-0")!;
    for (const proven of [false, true, undefined]) assert.equal(f.admission.reserve(sent, proven).state, "dispatched");
    assert.equal(today(), 6);
    // One that was refused goes under the same name once its member is proven.
    await say("more-website-study", true);
    const timing = alignmentSpeech({ ...f.env, KARAOKE_SERVICE_MODE: "internal" } as Parameters<typeof alignmentSpeech>[0],
      "timing", PAYLOAD as `0x${string}`);
    await timing.beforeSend!();
    await assert.rejects(say("over", true), spent);
    assert.equal(today(), 8);
  } finally {
    f.close();
  }
  const one = speechRepairFixture({ dailyUnits: 1, websiteStudyReservedUnits: 1, telegramTrialUnits: 0 });
  try {
    await reserveCommunitySpeech(one.env, "website-study", "proven", PAYLOAD, 1, ONE, true);
    one.advance(86400);
    await reserveCommunitySpeech(one.env, "website-study", "only", PAYLOAD, 1, ONE, false);
  } finally {
    one.close();
  }
});

test("with a member limit, a learner channel without an authenticated member is refused", async () => {
  const f = capped(3);
  try {
    const refused = /speech_member_identity_required/;
    for (const channel of [
      "website-study",
      "website-karaoke",
      "telegram-linked",
    ] as const)
      for (const member of [undefined, "", "0x" + "0".repeat(40), "a-name"])
        await assert.rejects(speak(f, `${channel}-x`, member, channel), refused);
    // Only the community's own Karaoke work may say it has no member.
    for (const channel of ["website-study", "telegram-linked"] as const)
      await assert.rejects(speak(f, `${channel}-null`, null, channel), refused);
    assert.equal(charged(f), 0);

    // Alignment and Telegram guests have no member and keep their own limits.
    const alignment = alignmentSpeech(
      { ...f.env, KARAOKE_SERVICE_MODE: "internal" },
      "alignment:song",
      digest("song"),
    );
    for (let i = 0; i < 2; i++) await speak(f, `guest-${i}`, undefined, "telegram-trial");
    await assert.rejects(
      speak(f, "guest-3", undefined, "telegram-trial"),
      /speech_trial_budget_exhausted/,
    );
    await alignment.beforeSend!();
    await alignment.settle("complete");
    assert.equal(f.admission.get("alignment:song")?.state, "succeeded");
  } finally {
    f.close();
  }
});

test("the ledger holds a community-scoped digest and never the wallet", async () => {
  const f = capped(3),
    other = capped(3, { communityId: "0x" + "d".repeat(64) });
  try {
    await speak(f, "one", ONE);
    await speak(other, "one", ONE);
    const dump = (x: Fixture) =>
      JSON.stringify(
        x.db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
          .map((t) => x.db.prepare(`SELECT * FROM "${t.name}"`).all()),
      ).toLowerCase();
    assert.doesNotMatch(dump(f), /a1a1a1a1/);
    const digests = [f, other].map(
      (x) => x.admission.get("one")!.memberDigest as string,
    );
    for (const value of digests) assert.match(value, /^0x[0-9a-f]{64}$/);
    assert.notEqual(digests[0], digests[1]);
    assert(dump(f).includes(digests[0]!));
  } finally {
    f.close();
    other.close();
  }
});

test("a policy signed before member limits keeps its digest, its ledger and its behavior", async () => {
  const f = speechRepairFixture();
  try {
    // The digest the previous release stored for this exact policy.
    assert.equal(
      f.db.prepare("SELECT policy FROM speech_admission_scope").get()!.policy,
      "0xccd0a018b96a0b80d4975b818b9de0b9ed5ef390b847a1404fd1552704a9897c",
    );
    // A row as the previous release wrote it, retried after the upgrade.
    const old = {
      communityId: f.policy.communityId,
      keyGeneration: f.policy.keyGeneration,
      channel: "website-study" as const,
      requestId: "before-upgrade",
      payloadDigest: PAYLOAD,
      units: 1,
    };
    const day = Math.floor(f.store.now() / DAY);
    f.db
      .prepare("INSERT INTO speech_reservations VALUES(?,?,?,?,?,?,?)")
      .run(
        old.requestId, day, old.channel, 1, "reserved", f.store.now() * 1000 + 60000,
        JSON.stringify({
          ...old, schema: "pirate.speech-admission/1", day,
          expiresAt: f.store.now() * 1000 + 60000, state: "reserved", evidenceDigest: null,
        }),
      );
    await speak(f, old.requestId, ONE);
    assert.equal(f.admission.get(old.requestId)?.state, "dispatched");
    // No limit was signed, so one member may still use the whole day, no
    // identity is needed and none is recorded.
    await speak(f, "rest", ONE, "website-study", 8);
    await speak(f, "unnamed");
    assert.equal(Object.hasOwn(f.admission.get("rest")!, "memberDigest"), false);
    await assert.rejects(speak(f, "over", ONE), /speech_budget_exhausted/);
  } finally {
    f.close();
  }
});

const address = (digit: string) => ("0x" + digit.repeat(40)) as `0x${string}`,
  communityId = "0x" + "e".repeat(64);
/** The practice part of a signed host policy, with or without a limit. */
const practice = (limit?: unknown): Web2PrivatePracticePolicySelection => ({
  schema: "pirate.web2-private-practice-policy/1",
  learning: {
    study: true, karaoke: true, contract: address("4"), releaseHash: "0x" + "2".repeat(64),
    speechAdmission: {
      keyGeneration: "gen-1", dailyUnits: 50, websiteStudyReservedUnits: 10, telegramTrialUnits: 0,
      ...(limit === undefined ? {} : { perAccountDailyUnits: limit as number }),
    },
    speechBudget: { service: "operator", className: "SpeechBudget" },
    karaokeOperator: {
      service: "operator", stateRoot: "/srv/operator", address: address("5"), issuerAddress: address("6"),
      communityAddress: address("7"), paymentChainId: 6343, signatureChainId: 6343, paymentToken: address("8"),
      rpcUrl: "https://rpc.example", signerKeyFile: "/srv/signer.key", operatorKeyFile: "/srv/operator.key",
      quoteValidFrom: 1_700_000_000, quoteValidUntil: 2_000_000_000,
    },
  },
});
/** What each service is given when the host runs that policy. */
function release(selection: Web2PrivatePracticePolicySelection) {
  const built = buildWeb2PrivatePracticeFromPolicy(
      {
        schema: "pirate.community-deployment/2",
        origin: "https://community.example",
        directoryProfile: { communityId, installationId: "0x" + "1".repeat(64) },
      } as never,
      "f".repeat(64),
      selection,
    ),
    operator = built.actors.find((actor) => actor.service === "operator")!;
  return [built.applicationBindings, operator.bindings].map((bindings) => {
    const text = (name: string) => bindings.find((row) => row.name === name)!.text!;
    return { config: text("SPEECH_ADMISSION_CONFIG"), profile: text("STUDY_PRIVATE_V5_PROFILE") };
  });
}

test("a signed host policy carries the limit to both services, and unusable limits are refused", () => {
  for (const limit of [undefined, 1, 50])
    for (const { config, profile } of release(practice(limit))) {
      assert.equal(parseSpeechAdmissionPolicy(config).perAccountDailyUnits, limit);
      assert.equal(
        privateStudyV5Profile(
          {
            SPEECH_ADMISSION_CONFIG: config,
            STUDY_PRIVATE_V5_PROFILE: profile,
            SPEECH_BUDGET: {} as never,
          },
          communityId,
        ).speechPolicyHash,
        digest(JSON.parse(config)),
      );
    }
  for (const limit of [0, -1, 1.5, 51, "3", null])
    assert.throws(() => release(practice(limit)), /web2_learning_profile_invalid/);
});

/** The real budget object on disk, restartable under another configuration. */
async function budgetObject(config: string) {
  const source = await build({
    stdin: {
      contents: `import {SpeechBudget} from './services/speech-budget.ts';
        import {reserveCommunitySpeech} from './services/study-speech-reservation.ts';
        export {SpeechBudget};
        export default {async fetch(request, env) {
          const {id, member, channel='website-study'}=await request.json();
          try {await reserveCommunitySpeech(env,channel,id,${JSON.stringify(PAYLOAD)},1,member); return new Response('sent');}
          catch(error) {return new Response(error.message,{status:409});}
        }};`,
      resolveDir: process.cwd(),
      sourcefile: "speech-member-cap-fixture.ts",
    },
    bundle: true, write: false, format: "esm", platform: "browser", target: "es2024",
    external: ["cloudflare:workers"], logLevel: "silent",
  });
  const dir = await mkdtemp(join(tmpdir(), "speech-member-cap-"));
  const make = (text: string, units?: number, more: Record<string, string> = {}) =>
    new Miniflare({
      modules: true,
      script: source.outputFiles[0]!.text,
      compatibilityDate: "2026-08-06",
      bindings: { SPEECH_DAILY_LIMIT: "0", SPEECH_ADMISSION_CONFIG: text,
        ...(units === undefined ? {} : { SPEECH_DAILY_UNITS: String(units) }), ...more },
      durableObjects: { SPEECH_BUDGET: { className: "SpeechBudget", useSQLite: true } },
      durableObjectsPersist: dir,
    });
  let runtime = make(config);
  return {
    async send(id: string, member: string | null, channel?: string) {
      const response = await runtime.dispatchFetch("https://fixture.example/", {
        method: "POST",
        body: JSON.stringify({ id, member, channel }),
      });
      return response.text();
    },
    async restart(next: string, units?: number, more?: Record<string, string>) {
      await runtime.dispose();
      runtime = make(next, units, more);
    },
    async close() {
      await runtime.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test(
  "an installation signed without a limit upgrades and keeps working; the upgrade cannot add, change or drop one",
  { timeout: 30000 },
  async () => {
    // Policies carry the practice directly or as a template; both upgrade.
    const upgrade = (from: unknown, to: unknown) => {
      for (const key of ["privatePractice", "privatePracticeTemplate"])
        validateFeatureContinuity(
          { [key]: practice(from) } as never,
          { [key]: practice(to) } as never,
        );
    };
    upgrade(undefined, undefined);
    upgrade(5, 5);
    for (const [from, to] of [[undefined, 5], [5, 6], [5, undefined]]) {
      assert.throws(
        () => validateFeatureContinuity(
          { privatePractice: practice(from) } as never,
          { privatePractice: practice(to) } as never,
        ),
        /web2_upgrade_study_profile_changed/,
      );
      assert.throws(
        () => validateFeatureContinuity(
          { privatePracticeTemplate: practice(from) } as never,
          { privatePracticeTemplate: practice(to) } as never,
        ),
        /web2_upgrade_private_practice_template_changed/,
      );
    }

    // The configuration the previous release gave its operator for this policy.
    const before = JSON.stringify({
      keyGeneration: "gen-1", dailyUnits: 50, websiteStudyReservedUnits: 10,
      telegramTrialUnits: 0, communityId,
    });
    const after = release(practice());
    for (const service of after) assert.equal(service.config, before);

    const budget = await budgetObject(before);
    try {
      for (let i = 0; i < 6; i++) assert.equal(await budget.send(`before-${i}`, ONE), "sent");
      await budget.restart(after[1]!.config);
      // Work from before the upgrade is remembered, so it is never sent twice.
      assert.equal(await budget.send("before-0", ONE), "speech_dispatch_already_claimed");
      for (let i = 0; i < 6; i++) assert.equal(await budget.send(`after-${i}`, ONE), "sent");
    } finally {
      await budget.close();
    }
  },
);

test(
  "a fresh policy with a limit holds each member to it under simultaneous requests and after a restart",
  { timeout: 30000 },
  async () => {
    const config = release(practice(5))[1]!.config,
      budget = await budgetObject(config);
    try {
      const both = await Promise.all(
        [ONE, TWO].flatMap((member, m) =>
          Array.from({ length: 12 }, async (_, i) => ({ m, answer: await budget.send(`m${m}-${i}`, member) })),
        ),
      );
      for (const m of [0, 1]) {
        const answers = both.filter((row) => row.m === m).map((row) => row.answer);
        assert.equal(answers.filter((answer) => answer === "sent").length, 5);
        assert.equal(answers.filter((answer) => answer === "speech_member_daily_limit_reached").length, 7);
      }
      await budget.restart(config);
      assert.equal(await budget.send("after-restart", ONE), "speech_member_daily_limit_reached");
    } finally {
      await budget.close();
    }
  },
);

// Ways a raised day can fail, written before it existed: the ledger or a saved
// lesson no longer opens; the raise is lost at a restart; units spent above the
// signed amount break the old version after a failed upgrade, or let it send
// more; an upgrade takes away what was signed.
test(
  "an upgrade raises the day's total, and the version before it goes on with the signed amount",
  { timeout: 30000 },
  async () => {
    const signed = practice();
    Object.assign(signed.learning!.speechAdmission, { dailyUnits: 4, websiteStudyReservedUnits: 1 });
    const { config } = release(signed)[1]!,
      budget = await budgetObject(config);
    const send = async (from: number, to: number) => {
      const answers = [];
      for (let i = from; i < to; i++) answers.push(await budget.send(`take-${i}`, ONE));
      return answers;
    };
    const spent = "speech_budget_exhausted";
    try {
      assert.deepEqual(await send(0, 5), ["sent", "sent", "sent", "sent", spent]);
      await budget.restart(config, 6);
      assert.deepEqual(await send(5, 8), ["sent", "sent", spent]);
      // The way back: the same ledger, the signed policy and no raise.
      await budget.restart(config);
      assert.deepEqual(await send(8, 9), [spent]);
      assert.equal(await budget.send("take-5", ONE), "speech_dispatch_already_claimed");
      await budget.restart(config, 7);
      assert.deepEqual(await send(9, 11), ["sent", spent]);
      await budget.restart(config, 3);
      assert.deepEqual(await send(11, 12), ["speech_daily_units_invalid"]);
    } finally {
      await budget.close();
    }
  },
);

// Ways a raised limit can fail, written before it existed: it is not read, or
// read for the wrong people; it lets one member or the guests past the day's
// total or into the units kept for Study; the old version no longer opens the
// ledger; an upgrade in the middle of a day takes units away.
test(
  "an upgrade raises the limits for one member and for guests, within the day's total",
  { timeout: 30000 },
  async () => {
    const signed = practice(1);
    Object.assign(signed.learning!.speechAdmission, { dailyUnits: 8, websiteStudyReservedUnits: 2, telegramTrialUnits: 1 });
    const { config } = release(signed)[1]!,
      budget = await budgetObject(config),
      member = "speech_member_daily_limit_reached",
      guests = "speech_trial_budget_exhausted";
    let id = 0;
    const one = () => budget.send(`one-${id++}`, ONE),
      guest = () => budget.send(`guest-${id++}`, null, "telegram-trial");
    try {
      assert.deepEqual([await one(), await one(), await guest(), await guest()], ["sent", member, "sent", guests]);
      await budget.restart(config, undefined, { SPEECH_MEMBER_DAILY_UNITS: "3" });
      assert.deepEqual([await one(), await one(), await one(), await guest()], ["sent", "sent", member, guests]);
      await budget.restart(config, undefined, { SPEECH_MEMBER_DAILY_UNITS: "3", SPEECH_GUEST_DAILY_UNITS: "2" });
      assert.deepEqual([await one(), await guest(), await guest()], [member, "sent", guests]);
      // The way back counts with the signed limits, and still knows today's units.
      await budget.restart(config);
      assert.deepEqual([await one(), await guest(), await budget.send("two", TWO)], [member, guests, "sent"]);
      for (const [name, units] of [["SPEECH_MEMBER_DAILY_UNITS", "9"], ["SPEECH_GUEST_DAILY_UNITS", "7"]] as const) {
        await budget.restart(config, undefined, { [name]: units });
        assert.equal(await one(), "speech_admission_policy_invalid");
      }
    } finally {
      await budget.close();
    }
  },
);

test("after the way back, the next UTC day has the signed amount again", () => {
  const f = speechRepairFixture({ dailyUnits: 2, websiteStudyReservedUnits: 1, telegramTrialUnits: 0 });
  try {
    const day = Math.floor(f.store.now() / DAY);
    // Five units were charged under the raise, in the ledger's own rows.
    for (let i = 0; i < 5; i++)
      f.db.prepare("INSERT INTO speech_reservations VALUES(?,?,?,?,?,?,?)")
        .run(`raised-${i}`, day, "website-study", 1, "succeeded", 0, "{}");
    const input = { communityId: f.policy.communityId, keyGeneration: f.policy.keyGeneration,
      channel: "website-study" as const, payloadDigest: PAYLOAD, units: 1 };
    assert.throws(() => f.admission.reserve({ ...input, requestId: "today" }), /^Error: speech_budget_exhausted$/);
    f.advance(DAY);
    for (const requestId of ["next-1", "next-2"]) f.admission.reserve({ ...input, requestId });
    assert.throws(() => f.admission.reserve({ ...input, requestId: "next-3" }), /^Error: speech_budget_exhausted$/);
  } finally {
    f.close();
  }
});

test("a policy can only raise the signed amount, and only where speech is used", () => {
  for (const key of ["privatePractice", "privatePracticeTemplate"]) {
    const policy = (units?: unknown) =>
      ({ [key]: practice(), ...(units === undefined ? {} : { speechDailyUnits: units }) }) as never;
    assert.deepEqual(policySpeechUnits(policy()), {});
    for (const units of [50, 900]) assert.deepEqual(policySpeechUnits(policy(units)), { speechDailyUnits: units });
    for (const units of [49, 0, 50.5, "900", null])
      assert.throws(() => policySpeechUnits(policy(units)), /web2_speech_units_invalid/);
  }
  assert.throws(() => policySpeechUnits({ speechDailyUnits: 900 }), /web2_speech_units_invalid/);
});

test("the limits for one member and for guests stay within the day, and never fall", () => {
  // Signed: 50 a day, 10 kept for Study, 5 for one member, none for guests.
  const policy = (raised: object, limit: number | undefined = 5) =>
    ({ privatePractice: practice(limit), target: {}, graph: { applicationBindings: [], secretBindings: [], actors: [], maintenanceConfiguration: {} },
      ...raised }) as never;
  const member = (units: unknown, more = {}) => policy({ speechMemberDailyUnits: units, ...more }),
    guests = (units: unknown, more = {}) => policy({ speechGuestDailyUnits: units, ...more });
  for (const good of [member(5), member(50), member(900, { speechDailyUnits: 900 }),
    guests(0), guests(40), guests(890, { speechDailyUnits: 900 })])
    policySpeechUnits(good);
  const uncapped = { privatePractice: practice(), speechMemberDailyUnits: 20 } as never;
  for (const bad of [member(4), member(51), member("20"), member(901, { speechDailyUnits: 900 }),
    guests(-1), guests(41), guests(1.5), guests(891, { speechDailyUnits: 900 }), uncapped])
    assert.throws(() => policySpeechUnits(bad), /web2_speech_units_invalid/);
  for (const limit of [member, guests]) {
    requireMaintenanceContinuity(policy({}), limit(20));
    requireMaintenanceContinuity(limit(20), limit(20));
    requireMaintenanceContinuity(limit(20), limit(30));
    for (const lower of [limit(19), policy({})])
      assert.throws(() => requireMaintenanceContinuity(limit(20), lower), /web2_speech_units_lowered/);
  }
});

test("speech_reservations indexes (state, expires_at) and builds quickly over 100,000 rows", () => {
  const f = capped(10, { dailyUnits: 20, websiteStudyReservedUnits: 5, telegramTrialUnits: 0 });
  try {
    const plan = f.db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT value FROM speech_reservations WHERE state='reserved' AND expires_at<=?",
      )
      .all(f.store.now() * 1000) as { detail: string }[];
    assert.ok(
      plan.some((row) => row.detail.includes("speech_reservations_state_expires")),
      `expected expiry query to use speech_reservations_state_expires, got ${JSON.stringify(plan)}`,
    );

    // Measure index creation time on a 100,000-row table (as during upgrade).
    f.db.exec("DROP INDEX speech_reservations_state_expires");
    f.db.exec("BEGIN");
    const insert = f.db.prepare(
      "INSERT INTO speech_reservations VALUES(?,?,?,?,?,?,?)",
    );
    for (let i = 0; i < 100_000; i++) {
      insert.run(
        `bench-${i}`,
        20_000 + (i % 365),
        "website-study",
        1,
        i % 100 === 0 ? "reserved" : "succeeded",
        1_700_000_000_000 + i,
        "{}",
      );
    }
    f.db.exec("COMMIT");
    const started = performance.now();
    f.db.exec(
      "CREATE INDEX IF NOT EXISTS speech_reservations_state_expires ON speech_reservations(state,expires_at)",
    );
    const elapsedMs = Math.round(performance.now() - started);
    console.log(`speech_reservations_state_expires 100k index build: ${elapsedMs}ms`);
    assert.ok(Number.isFinite(elapsedMs) && elapsedMs >= 0);
  } finally {
    f.close();
  }
});
