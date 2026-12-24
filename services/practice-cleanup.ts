// The private practice service keeps what the privacy page promises to keep for
// about thirty days, and nothing in it began that clean-up on an installed site.
// The site's minute job asks for one step at a time. A step looks up what is due
// by index and touches a few records, so it holds up nobody who practises, and
// an upgrade that holds the minute job holds this too.
// docs/practice-data.md lists every kind of record and what happens to it.
import type { Attempt } from "./karaoke-result.ts";
import { eraseLearnerHistory } from "./learner-history.ts";
import type { Store } from "./operator-store.ts";

const DAY_S = 86400;
const RETENTION_S = 30 * DAY_S;
/** No take can go on or be reconnected this long after it began. */
const BROKEN_OFF_S = DAY_S;
/** The site erases its own copy of a lesson at thirty days. Until then it can
 * still fetch the signed result here, so this copy goes a day later. */
const AFTER_SITE_S = DAY_S;
const STEP = 20;
const cursorKey = "practiceCleanupCursor";

/** The WHERE clauses below repeat these word for word: only then does SQLite
 * use a partial index. Existing sites get them when the service first opens. */
export function practiceCleanupIndexes(sql: SqlStorage) {
  sql.exec(`CREATE INDEX IF NOT EXISTS records_history_expiry
    ON records(json_extract(value,'$.expiresAt')) WHERE key>='history:' AND key<'history;'`);
  sql.exec(`CREATE INDEX IF NOT EXISTS records_unfinished_take
    ON records(key) WHERE key>='attempt:' AND key<'attempt;' AND json_extract(value,'$.finalized')=0`);
  sql.exec(`CREATE INDEX IF NOT EXISTS records_private_study_start
    ON records(json_extract(value,'$.offer.startedAt'))
    WHERE key>='studyV5PrivateBinding:' AND key<'studyV5PrivateBinding;'`);
}

const keys = (store: Store, query: string, ...values: (string | number)[]) =>
  store.sql.exec<{ key: string }>(query, ...values).toArray().map(({ key }) => key);

/** A take that broke off is finished first, as its singer's return would have
 * done: its score is signed from the words before the words can go. */
async function finishBrokenOff(store: Store, finish: (ticketId: string) => Promise<void>) {
  const due = keys(store,
    `SELECT key FROM records INDEXED BY records_unfinished_take
     WHERE key>='attempt:' AND key<'attempt;' AND json_extract(value,'$.finalized')=0
       AND key>? AND json_extract(value,'$.startedAt')<=? ORDER BY key LIMIT ?`,
    store.get<string>(cursorKey) ?? "", store.now() - BROKEN_OFF_S, STEP);
  let finished = 0, reason: string | undefined;
  for (const key of due) {
    let why = "take_incomplete"; // Its ticket or its song is missing.
    await finish(key.slice("attempt:".length)).catch((error: unknown) => {
      // Codes only: other words could quote what was heard.
      const code = error instanceof Error ? error.message : "";
      why = /^[a-z][a-z0-9_]{2,49}$/.test(code) ? code : "unknown";
    });
    if (store.get<Attempt>(key)?.finalized) finished++;
    else reason ??= why;
  }
  // One that cannot be finished keeps its words and is tried again next round,
  // behind the others.
  if (due.length === STEP) store.set(cursorKey, due.at(-1));
  else store.delete(cursorKey);
  return { finished, reason };
}

function eraseTakes(store: Store) {
  const due = keys(store,
    `SELECT key FROM records INDEXED BY records_history_expiry
     WHERE key>='history:' AND key<'history;' AND json_extract(value,'$.expiresAt')<=? LIMIT ?`,
    store.now(), STEP);
  for (const key of due)
    store.transaction(() => eraseLearnerHistory(store, key.slice("history:".length)));
  return due.length;
}

/** A lesson goes as a whole, because its result is graded from all of its
 * recordings. It ended with the last one; each of those expires in thirty days. */
function eraseLessons(store: Store) {
  const prefix = "studyV5PrivateBinding:", now = store.now();
  const due = keys(store,
    `SELECT b.key FROM records b INDEXED BY records_private_study_start
     WHERE b.key>='studyV5PrivateBinding:' AND b.key<'studyV5PrivateBinding;'
       AND json_extract(b.value,'$.offer.startedAt')<=?
       AND NOT EXISTS (SELECT 1 FROM records s INDEXED BY records_speech_lesson
         WHERE s.key>='studySpeech:' AND s.key<'studySpeech;'
           AND json_extract(s.value,'$.parameters.lessonId')=substr(b.key,${prefix.length + 1})
           AND json_extract(s.value,'$.expiresAt')>?)
     LIMIT ?`,
    (now - RETENTION_S - AFTER_SITE_S) * 1000, now - AFTER_SITE_S, STEP);
  for (const key of due) {
    const id = key.slice(prefix.length), slots = `studySpeechSlot:${id}`;
    store.transaction(() => {
      store.sql.exec(
        `DELETE FROM records WHERE key IN (SELECT key FROM records INDEXED BY records_speech_lesson
         WHERE key>='studySpeech:' AND key<'studySpeech;' AND json_extract(value,'$.parameters.lessonId')=?)`, id);
      store.sql.exec("DELETE FROM records WHERE key>=? AND key<?", slots + ":", slots + ";");
      store.delete("studyV5PrivateResult:" + id);
      store.delete(key);
    });
  }
  return due.length;
}

/** One step. Throws after its work if a take could not be finished, so that the
 * operator hears of words that stay, and why. */
export async function cleanUpPractice(store: Store, finish: (ticketId: string) => Promise<void>) {
  const { finished, reason } = await finishBrokenOff(store, finish);
  const done = { finished, takes: eraseTakes(store), lessons: eraseLessons(store) };
  if (reason) throw new Error("practice_cleanup_unfinished_" + reason);
  return done;
}
