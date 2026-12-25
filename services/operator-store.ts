import { check } from "../packages/protocol/index.ts";
import {
  linkedStudyBindingIndex,
  type LinkedStudyBindingIndex,
} from "./study-linked-binding-index.ts";

import { practiceCleanupIndexes } from "./practice-cleanup.ts";
import type {
  LinkedScope,
  WithdrawalSource,
} from "./study-linked-withdrawal-contract.ts";
import { checkSource } from "./study-linked-withdrawal-contract.ts";

export class Store {
  readonly sql: SqlStorage;
  readonly linkedStudyBindings: LinkedStudyBindingIndex;
  private readonly storage: DurableObjectStorage;
  readonly withdrawalSources: readonly WithdrawalSource[];
  readonly initialNow: number;
  private readonly liveClock: boolean;
  constructor(
    storage: DurableObjectStorage,
    initialNow = 1800000000,
    liveClock = false,
    withdrawalSources: readonly WithdrawalSource[] = [],
  ) {
    this.storage = storage;
    this.withdrawalSources = withdrawalSources;
    this.initialNow = initialNow;
    this.liveClock = liveClock;
    this.sql = storage.sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS records (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    this.linkedStudyBindings = linkedStudyBindingIndex(this.sql);
    this.sql.exec(
      `CREATE INDEX IF NOT EXISTS records_unclassified_linked_withdrawal_legacy_v1 ON records(key) WHERE key>='legacyResultsWithheld:' AND key<'legacyResultsWithheld;' AND COALESCE((length(key)=64 AND substr(key,23,2)='0x' AND substr(key,25) NOT GLOB '*[^0-9a-f]*' AND json_type(value,'$.at')='integer' AND json_extract(value,'$.at')>=0 AND ((json_type(value,'$.nonce')='text' AND length(json_extract(value,'$.nonce')) BETWEEN 1 AND 20 AND json_extract(value,'$.nonce') NOT GLOB '*[^0-9]*') OR (json_type(value,'$.revokedAt')='text' AND length(json_extract(value,'$.revokedAt')) BETWEEN 1 AND 20 AND json_extract(value,'$.revokedAt') NOT GLOB '*[^0-9]*' AND json_extract(value,'$.revokedAt')!='0'))),0)=0`,
    );
    this.sql.exec(`CREATE INDEX IF NOT EXISTS records_transaction_ref
      ON records(json_extract(value,'$.ref')) WHERE key>='tx:' AND key<'tx;'`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS records_speech_lesson
      ON records(json_extract(value,'$.parameters.lessonId')) WHERE key>='studySpeech:' AND key<'studySpeech;'`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS records_study_binding_channel
      ON records(json_extract(value,'$.offer.speechChannel')) WHERE key>='studyBinding:' AND key<'studyBinding;'`);
    this.sql
      .exec(`CREATE INDEX IF NOT EXISTS records_unclassified_transaction_ref
      ON records(key) WHERE key>='tx:' AND key<'tx;'
        AND COALESCE(json_type(value,'$.ref'),'')!='text'`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS records_unclassified_speech_lesson
      ON records(key) WHERE key>='studySpeech:' AND key<'studySpeech;'
        AND COALESCE(json_type(value,'$.parameters.lessonId'),'')!='text'`);
    practiceCleanupIndexes(this.sql);
  }
  linkedWithdrawalSource(scope: LinkedScope): WithdrawalSource {
    const selected = this.withdrawalSources.filter(
      (source) =>
        source.communityId.toLowerCase() === scope.communityId.toLowerCase() &&
        source.target.chainId === scope.target.chainId &&
        source.target.version === scope.target.version &&
        source.target.contract.toLowerCase() ===
          scope.target.contract.toLowerCase(),
    );
    check(selected.length === 1, "study_withdrawal_source_unconfigured");
    checkSource(scope, selected[0]);
    return selected[0];
  }
  hasUnclassifiedLegacyWithdrawal() {
    return (
      this.sql
        .exec(
          `SELECT 1 FROM records INDEXED BY records_unclassified_linked_withdrawal_legacy_v1 WHERE key>='legacyResultsWithheld:' AND key<'legacyResultsWithheld;' AND COALESCE((length(key)=64 AND substr(key,23,2)='0x' AND substr(key,25) NOT GLOB '*[^0-9a-f]*' AND json_type(value,'$.at')='integer' AND json_extract(value,'$.at')>=0 AND ((json_type(value,'$.nonce')='text' AND length(json_extract(value,'$.nonce')) BETWEEN 1 AND 20 AND json_extract(value,'$.nonce') NOT GLOB '*[^0-9]*') OR (json_type(value,'$.revokedAt')='text' AND length(json_extract(value,'$.revokedAt')) BETWEEN 1 AND 20 AND json_extract(value,'$.revokedAt') NOT GLOB '*[^0-9]*' AND json_extract(value,'$.revokedAt')!='0'))),0)=0 LIMIT 1`,
        )
        .toArray().length > 0
    );
  }
  get<T>(key: string): T | undefined {
    const row = this.sql
      .exec<{ value: string }>("SELECT value FROM records WHERE key = ?", key)
      .toArray()[0];
    return row ? (JSON.parse(row.value) as T) : undefined;
  }
  set(key: string, value: unknown) {
    this.sql.exec(
      "INSERT OR REPLACE INTO records VALUES (?, ?)",
      key,
      JSON.stringify(value),
    );
  }
  delete(key: string) {
    this.sql.exec("DELETE FROM records WHERE key = ?", key);
  }
  /** Every row under a prefix, as a key range: Durable Object SQLite refuses a
   * LIKE pattern over 50 bytes, and a prefix with a lesson id is longer. */
  entries(prefix: string) {
    type Row = { key: string; value: string };
    const rows = prefix
      ? this.sql.exec<Row>(
          "SELECT key, value FROM records WHERE key>=? AND key<? ORDER BY key",
          prefix,
          prefix + "\uffff",
        )
      : this.sql.exec<Row>("SELECT key, value FROM records ORDER BY key");
    return rows
      .toArray()
      .map((r) => ({ key: r.key, value: JSON.parse(r.value) as unknown }));
  }
  /** Bounded keyset scan over the primary key, without LIKE pattern limits. */
  page(prefix: string, after: string, limit: number) {
    check(
      Number.isSafeInteger(limit) && limit > 0 && limit <= 100,
      "invalid_store_page",
    );
    check(after >= prefix && after < prefix + "\uffff", "invalid_store_cursor");
    return this.sql
      .exec<{ key: string; value: string }>(
        "SELECT key,value FROM records WHERE key>=? AND key<? AND key>? ORDER BY key LIMIT ?",
        prefix,
        prefix + "\uffff",
        after,
        limit,
      )
      .toArray()
      .map((row) => ({
        key: row.key,
        value: JSON.parse(row.value) as unknown,
      }));
  }
  rangeExists(prefix: string, exceptKey: string | null = null) {
    return (
      this.sql
        .exec(
          "SELECT 1 FROM records WHERE key>=? AND key<? AND (? IS NULL OR key!=?) LIMIT 1",
          prefix,
          prefix + "\uffff",
          exceptKey,
          exceptKey,
        )
        .toArray().length > 0
    );
  }
  studyTransactionExists(refPrefix: string, exceptKey: string | null = null) {
    // Unclassifiable native rows cannot prove absence of this lesson's work.
    if (
      this.sql
        .exec(
          "SELECT 1 FROM records INDEXED BY records_unclassified_transaction_ref WHERE key>='tx:' AND key<'tx;' AND COALESCE(json_type(value,'$.ref'),'')!='text' LIMIT 1",
        )
        .toArray().length
    )
      return true;
    return (
      this.sql
        .exec(
          `SELECT 1 FROM records INDEXED BY records_transaction_ref WHERE key>='tx:' AND key<'tx;'
       AND json_extract(value,'$.ref')>=? AND json_extract(value,'$.ref')<?
       AND (? IS NULL OR key!=?) LIMIT 1`,
          refPrefix,
          refPrefix + "\uffff",
          exceptKey,
          exceptKey,
        )
        .toArray().length > 0
    );
  }
  studyChargedSponsorExists(prefix: string, exceptKey: string | null = null) {
    return (
      this.sql
        .exec(
          `SELECT 1 FROM records WHERE key>=? AND key<?
       AND COALESCE(json_extract(value,'$.state'),'') NOT IN ('reserved','released')
       AND (? IS NULL OR key!=?) LIMIT 1`,
          prefix,
          prefix + "\uffff",
          exceptKey,
          exceptKey,
        )
        .toArray().length > 0
    );
  }
  studySpeechExists(lessonId: string) {
    if (this.rangeExists("studySpeechSlot:" + lessonId + ":")) return true;
    if (
      this.sql
        .exec(
          `SELECT 1 FROM records INDEXED BY records_unclassified_speech_lesson
      WHERE key>='studySpeech:' AND key<'studySpeech;'
      AND COALESCE(json_type(value,'$.parameters.lessonId'),'')!='text' LIMIT 1`,
        )
        .toArray().length
    )
      return true;
    return (
      this.sql
        .exec(
          `SELECT 1 FROM records INDEXED BY records_speech_lesson
      WHERE key>='studySpeech:' AND key<'studySpeech;'
      AND json_extract(value,'$.parameters.lessonId')=? LIMIT 1`,
          lessonId,
        )
        .toArray().length > 0
    );
  }
  hasLinkedStudyBinding() {
    return (
      this.sql
        .exec(
          `SELECT 1 FROM records INDEXED BY records_study_binding_channel WHERE key>='studyBinding:' AND key<'studyBinding;'
       AND json_extract(value,'$.offer.speechChannel')='telegram-linked' LIMIT 1`,
        )
        .toArray().length > 0
    );
  }
  /** SQL binding writes and its durable wake commit together, including when
   * the request's original alarm already fired during chain admission. */
  async durableStudyWrite<T>(operation: () => T): Promise<T> {
    return this.storage.transaction(async () => {
      const result = operation();
      const due = Date.now() + 5000;
      const prior = await this.storage.getAlarm();
      if (prior === null || prior > due) await this.storage.setAlarm(due);
      return result;
    });
  }
  now() {
    if (this.liveClock) return Math.floor(Date.now() / 1000);
    return this.get<number>("clock") ?? this.initialNow;
  }
  /** Runs every write in `fn` as one SQLite transaction: all of them land, or none. */
  transaction<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }
}
