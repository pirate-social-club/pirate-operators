import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { returnedActivation } from "../../deploy/linux/community-return-files.ts";
import { copiedLearning, copiedSpeechUnits } from "../../deploy/linux/community-return-names.ts";
import { canonicalPublicKeyIdentity, verifyRecord } from "../../deploy/linux/installed-records.ts";
import { buildWeb2PrivatePracticeFromPolicy } from "../../deploy/linux/web2-private-practice-release.ts";
import { digest } from "../../packages/protocol/index.ts";
import { studyPrivateV5Profile, type StudyPrivateV5Profile } from "../../packages/study/private-v5.ts";
import {
  CommunitySpeechAdmission, speechAdmissionObjectName, type SpeechAdmissionPolicy,
} from "../../services/study-speech-admission.ts";
import type { SpeechAdmissionEnv } from "../../services/study-speech-reservation.ts";
import { renewalFixture } from "./web2-publishing-renewal.ts";
import { renewalPractice } from "./web2-renewal-practice.ts";

// File-backed version of the SQL transport in combined-speech-admission-unification.
export function openBudget(file: string, policy: SpeechAdmissionPolicy, now: () => number, dailyUnits?: number) {
  const db = new DatabaseSync(file);
  const storage = {
    transactionSync<T>(work: () => T) {
      db.exec("BEGIN");
      try {
        const value = work();
        db.exec("COMMIT");
        return value;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    sql: {
      exec(sql: string, ...args: (string | number)[]) {
        const stmt = db.prepare(sql);
        const rows = stmt.columns().length ? stmt.all(...args) : (stmt.run(...args), []);
        return { toArray: () => rows, one() { assert.equal(rows.length, 1); return rows[0]; } };
      },
    },
  };
  try {
    const admission = new CommunitySpeechAdmission(
      storage as unknown as ConstructorParameters<typeof CommunitySpeechAdmission>[0], policy, now,
      { allowLegacyWidening: false, raised: dailyUnits === undefined ? {} : { dailyUnits } },
    );
    const binding = {
      getByName(name: string) {
        assert.equal(name, speechAdmissionObjectName(policy));
        return admission;
      },
    } as unknown as SpeechAdmissionEnv["SPEECH_BUDGET"];
    return { admission, binding, close: () => { if (db.isOpen) db.close(); } };
  } catch (error) {
    db.close();
    throw error;
  }
}

// Round-trip just the lesson, attempts and result tables. A new login replaces the
// old session. The fixture's song, accounts and operator remain available.
export async function restoreStudyRows(db: D1Database) {
  const tables = ["study_lessons", "study_attempts", "karaoke_state"];
  const copy = await db.batch<Record<string, unknown>>(tables.map((table) => db.prepare("SELECT * FROM " + table)));
  const inserts = copy.flatMap(({ results }, index) => results.map((row) => {
    const columns = Object.keys(row);
    return db.prepare(`INSERT INTO ${tables[index]} (${columns.join()}) VALUES (${columns.map(() => "?").join()})`)
      .bind(...Object.values(row));
  }));
  await db.batch([
    db.prepare("DELETE FROM community_sessions"),
    ...tables.toReversed().map((table) => db.prepare("DELETE FROM " + table)),
    ...inserts,
  ]);
}

// Only the learning portion of a signed fixture policy. No host startup or approval action.
export async function returnedPractice(root: string, profile: StudyPrivateV5Profile, policy: SpeechAdmissionPolicy) {
  const { draft, host } = await renewalFixture();
  const practice = renewalPractice(draft, root, false);
  const { communityId, ...baseline } = policy;
  const learning = practice.learning!;
  learning.contract = profile.contract;
  learning.releaseHash = profile.releaseHash;
  learning.speechAdmission = baseline;
  learning.karaokeOperator.cutoff = learning.karaokeOperator.quoteValidUntil - 60;
  const issuer = join(root, "keys/issuer"), service = join(root, "state/service/service-secrets");
  for (const dir of [issuer, service]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(issuer, "issuer-public.json"), JSON.stringify({
    schema: "pirate.web2-host-issuer-public/1", trust: host.trust, issuerDigest: canonicalPublicKeyIdentity(host.trust),
  }), { mode: 0o600 });
  const bindingPolicy = host.sign({ privatePractice: practice, speechDailyUnits: 12 });
  const file = join(service, "backend.json");
  writeFileSync(file, JSON.stringify({ bindingPolicy }), { mode: 0o600 });
  const evidence = readFileSync(file);
  const saved = verifyRecord(JSON.parse(evidence.toString()).bindingPolicy as typeof bindingPolicy, host.trust);
  const copied = await copiedLearning(root);
  assert(copied);
  const { quoteValidFrom, quoteValidUntil, cutoff } = learning.karaokeOperator;
  assert.deepEqual(copied, { releaseHash: profile.releaseHash, window: { quoteValidFrom, quoteValidUntil, cutoff } });
  const raised = await copiedSpeechUnits(root);
  assert.deepEqual(raised, { speechDailyUnits: 12 });
  const approval = { schema: "pirate.web2-activation-sidecar/1", transactionHash: digest("fixture approval") };
  assert.deepEqual(returnedActivation(JSON.stringify(approval)), {
    ...approval, live: false, confirmedOnChain: false, activationPending: true,
  });

  const deployment = { ...draft.deployment, directoryProfile: {
    ...draft.deployment.directoryProfile, communityId: profile.communityId,
  } };
  function candidate(dailyUnits: number) {
    const selection = structuredClone(practice);
    const next = selection.learning!;
    next.releaseHash = copied!.releaseHash;
    Object.assign(next.karaokeOperator, copied!.window);
    next.speechAdmission.dailyUnits = dailyUnits;
    const release = buildWeb2PrivatePracticeFromPolicy(deployment, "a".repeat(64), selection);
    const text = (name: string) => release.applicationBindings.find((entry) => entry.name === name)!.text!;
    const produced = studyPrivateV5Profile(JSON.parse(text("STUDY_PRIVATE_V5_PROFILE")));
    // The HTTP fixture signs for local chain 31337. Keep that constant across all three reads.
    const local = { ...produced, chainId: profile.chainId };
    assert.equal(local.communityId, communityId);
    assert.equal(local.releaseHash, profile.releaseHash);
    assert.deepEqual(readFileSync(file), evidence);
    return { profile: local, speech: text("SPEECH_ADMISSION_CONFIG") };
  }
  const original = candidate(saved.privatePractice.learning!.speechAdmission.dailyUnits);
  assert.deepEqual(original.profile, profile);
  assert.deepEqual(JSON.parse(original.speech), policy);
  const changed = candidate(12);
  assert.deepEqual(changed.profile, { ...profile, speechPolicyHash: digest({ ...policy, dailyUnits: 12 }) });
  assert.notEqual(changed.profile.speechPolicyHash, profile.speechPolicyHash);
  return { original, changed, raised };
}
