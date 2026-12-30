import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { check, digest } from "../packages/protocol/index.ts";
import { forUnproven } from "../packages/community/proven.ts";

export const SPEECH_ADMISSION_SCHEMA = "pirate.speech-admission/1" as const;
/** Fixed maximum extra failed-take Karaoke starts forgiven per member per UTC day.
 * Every start is charged to the member first; at most this many extra uncertain
 * starts from failed takes may be returned to the member's day while staying
 * charged to the site. */
export const FORGIVEN_MEMBER_KARAOKE_UNITS = 5;
/** Default key generation used by standalone Telegram-only installs that do not
 * bind the shared per-community SPEECH_BUDGET Durable Object. */
export const TELEGRAM_LOCAL_SPEECH_KEY_GENERATION = "telegram-signup-free-v1" as const;
export const speechChannels = [
  "website-study",
  "website-karaoke",
  "telegram-linked",
  "telegram-trial",
  "processing",
] as const;
export type SpeechChannel = (typeof speechChannels)[number];
export interface SpeechAdmissionPolicy {
  communityId: string;
  keyGeneration: string;
  dailyUnits: number;
  websiteStudyReservedUnits: number;
  telegramTrialUnits: number;
  /** Most units one member may use in a UTC day. Policies signed before this
   * limit existed omit it, keep their exact digest and have no member limit. */
  perAccountDailyUnits?: number;
}
/** What an upgrade may raise above the signed policy. */
export type SpeechRaise = Partial<
  Pick<
    SpeechAdmissionPolicy,
    "dailyUnits" | "perAccountDailyUnits" | "telegramTrialUnits"
  >
>;
export interface SpeechReservationInput {
  communityId: string;
  keyGeneration: string;
  channel: SpeechChannel;
  requestId: string;
  payloadDigest: string;
  units: number;
  /** `speechMemberDigest` of the member the server authenticated, or null for
   * the community's own work, such as song alignment. Never a raw wallet. */
  memberDigest?: string | null;
}
export interface SpeechReservation extends SpeechReservationInput {
  schema: typeof SPEECH_ADMISSION_SCHEMA;
  day: number;
  expiresAt: number;
  state:
    | "reserved"
    | "dispatched"
    | "succeeded"
    | "refused"
    | "unknown"
    | "cancelled";
  evidenceDigest: string | null;
  /** Original memberDigest moved here when an extra failed-take start is
   * forgiven for the member's day while remaining charged to the site. */
  forgivenMemberDigest?: string;
}
type AdmissionStorage = Pick<DurableObjectStorage, "sql" | "transactionSync">;
const charged = "('reserved','dispatched','succeeded','unknown')";
export const speechAdmissionObjectName = (
  scope: Pick<SpeechAdmissionPolicy, "communityId" | "keyGeneration">,
) => `speech-admission-v1:${scope.communityId}:${scope.keyGeneration}`;

/** Refusal code for a member who has used their own daily units. */
export const SPEECH_MEMBER_LIMIT = "speech_member_daily_limit_reached";
export const speechMemberLimitReached = (error: unknown) =>
  error instanceof Error && error.message === SPEECH_MEMBER_LIMIT;

/** Refusal code when nobody can be heard again before the next UTC day: the
 * community's units are spent, or the rest is kept for Study on the website. */
export const SPEECH_COMMUNITY_LIMIT = "speech_budget_exhausted";
/** The day's limit that refused this speech, or undefined for any other error. */
export const speechDayLimit = (error: unknown) =>
  speechMemberLimitReached(error)
    ? SPEECH_MEMBER_LIMIT
    : error instanceof Error &&
        [SPEECH_COMMUNITY_LIMIT, "speech_website_capacity_reserved"].includes(
          error.message,
        )
      ? SPEECH_COMMUNITY_LIMIT
      : undefined;
export const isSpeechDayLimit = (code: unknown) =>
  code === SPEECH_MEMBER_LIMIT || code === SPEECH_COMMUNITY_LIMIT;

/** One member across every channel of one community. The community is part of
 * the input, so the same wallet has a different digest in each community. This
 * does not hide a known public wallet: anyone who has one, a community ID and
 * the ledger can compute the digest and look for it. */
export function speechMemberDigest(communityId: string, wallet: string) {
  check(
    /^0x[0-9a-f]{40}$/i.test(wallet) && !/^0x0+$/i.test(wallet),
    "speech_member_identity_required",
  );
  return digest({
    schema: "pirate.speech-member/1",
    communityId,
    wallet: wallet.toLowerCase(),
  });
}

const SPEECH_ADMISSION_POLICY_KEYS = [
  "communityId",
  "keyGeneration",
  "dailyUnits",
  "websiteStudyReservedUnits",
  "telegramTrialUnits",
] as const;

export function parseSpeechAdmissionPolicy(
  raw: string | unknown,
): SpeechAdmissionPolicy {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      check(false, "speech_admission_policy_invalid");
    }
  }
  check(
    value !== null && typeof value === "object" && !Array.isArray(value),
    "speech_admission_policy_invalid",
  );
  const record = value as Record<string, unknown>;
  const memberCapped = Object.hasOwn(record, "perAccountDailyUnits");
  check(
    Object.keys(record).length ===
      SPEECH_ADMISSION_POLICY_KEYS.length + Number(memberCapped) &&
      SPEECH_ADMISSION_POLICY_KEYS.every((key) => Object.hasOwn(record, key)),
    "speech_admission_policy_invalid",
  );
  const policy = record as unknown as SpeechAdmissionPolicy;
  check(
    typeof policy.communityId === "string" &&
      /^0x[0-9a-f]{64}$/.test(policy.communityId) &&
      typeof policy.keyGeneration === "string" &&
      /^[a-zA-Z0-9_-]{1,64}$/.test(policy.keyGeneration),
    "speech_admission_scope_invalid",
  );
  check(
    [
      policy.dailyUnits,
      policy.websiteStudyReservedUnits,
      policy.telegramTrialUnits,
    ].every(Number.isSafeInteger) &&
      policy.dailyUnits > 0 &&
      policy.websiteStudyReservedUnits > 0 &&
      policy.websiteStudyReservedUnits <= policy.dailyUnits &&
      policy.telegramTrialUnits >= 0 &&
      policy.telegramTrialUnits <=
        policy.dailyUnits - policy.websiteStudyReservedUnits &&
      (!memberCapped ||
        (Number.isSafeInteger(policy.perAccountDailyUnits) &&
          policy.perAccountDailyUnits! > 0 &&
          policy.perAccountDailyUnits! <= policy.dailyUnits)),
    "speech_admission_policy_invalid",
  );
  return {
    communityId: policy.communityId,
    keyGeneration: policy.keyGeneration,
    dailyUnits: policy.dailyUnits,
    websiteStudyReservedUnits: policy.websiteStudyReservedUnits,
    telegramTrialUnits: policy.telegramTrialUnits,
    ...(memberCapped
      ? { perAccountDailyUnits: policy.perAccountDailyUnits }
      : {}),
  };
}

/** Read-and-resolve-only view over a pre-existing local `speech_reservations`
 * table in a Telegram DO when an install upgrades onto the shared SPEECH_BUDGET
 * Durable Object. Never creates tables and never permits new reservations or
 * dispatches on the retired local ledger. */
export function openExistingLocalSpeechAdmission(
  storage: AdmissionStorage,
  communityId: string,
  keyGeneration: string = TELEGRAM_LOCAL_SPEECH_KEY_GENERATION,
) {
  const exists =
    storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='speech_reservations'",
      )
      .toArray().length > 0;
  if (!exists) return undefined;
  const readRaw = (id: string) => {
    const row = storage.sql
      .exec<{ value: string }>(
        "SELECT value FROM speech_reservations WHERE request_id=?",
        id,
      )
      .toArray()[0];
    return row ? (JSON.parse(row.value) as SpeechReservation) : null;
  };
  return {
    keyGeneration,
    get(requestId: string) {
      // Return null exclusively when no row exists; mismatched communityId or
      // keyGeneration rows stay visible so callers classify them as mismatch
      // instead of definitive absence.
      return readRaw(requestId);
    },
    resolve(
      requestId: string,
      state: "succeeded" | "refused" | "unknown",
      evidenceDigest: string,
    ) {
      check(
        /^0x[0-9a-f]{64}$/.test(evidenceDigest),
        "speech_resolution_evidence_required",
      );
      return storage.transactionSync(() => {
        const row = readRaw(requestId);
        check(row, "speech_reservation_not_found");
        check(
          row.communityId === communityId &&
            row.keyGeneration === keyGeneration,
          "speech_admission_wrong_scope",
        );
        if (row.state === state) {
          check(
            row.evidenceDigest === evidenceDigest,
            "speech_resolution_changed",
          );
          return row;
        }
        check(
          row.state === "dispatched" ||
            row.state === "unknown" ||
            (row.state === "reserved" && state === "refused"),
          "speech_resolution_conflict",
        );
        const updated: SpeechReservation = { ...row, state, evidenceDigest };
        storage.sql.exec(
          "INSERT INTO speech_reservations VALUES(?,?,?,?,?,?,?) ON CONFLICT(request_id) DO UPDATE SET state=excluded.state,value=excluded.value",
          updated.requestId,
          updated.day,
          updated.channel,
          updated.units,
          updated.state,
          updated.expiresAt,
          JSON.stringify(updated),
        );
        return updated;
      });
    },
  };
}

/** Exact reviewed standalone Telegram local-ledger widening pairs only.
 * Shared SPEECH_BUDGET ledgers disable legacy widening completely so cap/key
 * changes always require a new reviewed keyGeneration. */
function allowedLegacyPredecessors(policy: SpeechAdmissionPolicy): string[] {
  const cap1 = {
    dailyUnits: 1,
    websiteStudyReservedUnits: 1,
    telegramTrialUnits: 0,
  };
  const cap6 = {
    dailyUnits: 6,
    websiteStudyReservedUnits: 1,
    telegramTrialUnits: 5,
  };
  const cap61 = {
    dailyUnits: 61,
    websiteStudyReservedUnits: 1,
    telegramTrialUnits: 60,
  };
  const next = digest(policy);
  if (next === digest({ ...policy, ...cap6 })) {
    return [digest({ ...policy, ...cap1 })];
  }
  if (next === digest({ ...policy, ...cap61 })) {
    return [digest({ ...policy, ...cap1 }), digest({ ...policy, ...cap6 })];
  }
  return [];
}

/** Trusted binding API, never a learner-controlled HTTP endpoint. All money
 * and key-generation changes remain the community operator's responsibility. */
export class CommunitySpeechAdmission {
  private storage: AdmissionStorage;
  private policy: SpeechAdmissionPolicy;
  private now: () => number;
  private limits: SpeechAdmissionPolicy;
  constructor(
    storage: AdmissionStorage,
    policy: SpeechAdmissionPolicy,
    now = Date.now,
    options: { allowLegacyWidening?: boolean; raised?: SpeechRaise } = {},
  ) {
    this.storage = storage;
    this.policy = parseSpeechAdmissionPolicy(policy);
    // A later upgrade may raise these amounts. The policy that names this
    // ledger and every saved lesson stays as it was first signed.
    const raised = options.raised ?? {};
    check(
      (Object.keys(raised) as (keyof SpeechRaise)[]).every(
        (key) => raised[key]! >= this.policy[key]!,
      ),
      "speech_daily_units_invalid",
    );
    this.limits = parseSpeechAdmissionPolicy({ ...this.policy, ...raised });
    this.now = now;
    const allowLegacyWidening = options.allowLegacyWidening ?? true;
    storage.transactionSync(() => {
      storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS speech_admission_scope (id INTEGER PRIMARY KEY CHECK(id=1), policy TEXT NOT NULL)",
      );
      storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS speech_reservations (request_id TEXT PRIMARY KEY, day INTEGER NOT NULL, channel TEXT NOT NULL, units INTEGER NOT NULL, state TEXT NOT NULL, expires_at INTEGER NOT NULL, value TEXT NOT NULL)",
      );
      storage.sql.exec(
        "CREATE INDEX IF NOT EXISTS speech_reservations_day ON speech_reservations(day,state,channel)",
      );
      storage.sql.exec(
        "CREATE INDEX IF NOT EXISTS speech_reservations_state_expires ON speech_reservations(state,expires_at)",
      );
      storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS speech_member_day_exhausted (day INTEGER NOT NULL, member_digest TEXT NOT NULL, PRIMARY KEY (day, member_digest))",
      );
      // One row from the first request for a proven member on, for good.
      storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS speech_proven_member (id INTEGER PRIMARY KEY CHECK(id=1))",
      );
      const old = storage.sql
        .exec<{
          policy: string;
        }>("SELECT policy FROM speech_admission_scope WHERE id=1")
        .toArray()[0];
      // Same-ledger policy mutations on SPEECH_BUDGET are rejected; only exact
      // reviewed Telegram-local widening transitions are allowed when legacy
      // widening is enabled, and reservation rows carry over on that ledger.
      // Changing keyGeneration (or cutting over from the retired standalone
      // local ledger to SPEECH_BUDGET) binds a separate DO ledger without
      // importing prior-ledger charges: previously charged local guest units
      // (at most 60 on telegram-signup-free-v1) or prior-generation units are
      // excluded from the new ledger's UTC-day count. Preserve the current
      // shared keyGeneration where possible; for a strict daily cap, cut over
      // at a UTC day boundary with old work drained and no new old-ledger use
      // that day (or verify no current-day charges), and on an actual signed
      // generation change drain outstanding shared jobs and account for
      // prior-generation spend. Idling after spending does not restore headroom.
      const nextPolicy = digest(this.policy);
      if (old && old.policy !== nextPolicy) {
        const predecessors = allowLegacyWidening
          ? allowedLegacyPredecessors(this.policy)
          : [];
        check(
          predecessors.includes(old.policy),
          "speech_admission_policy_changed",
        );
        storage.sql.exec(
          "UPDATE speech_admission_scope SET policy=? WHERE id=1",
          nextPolicy,
        );
      }
      storage.sql.exec(
        "INSERT OR IGNORE INTO speech_admission_scope VALUES(1,?)",
        nextPolicy,
      );
    });
  }
  private read(id: string) {
    const row = this.storage.sql
      .exec<{
        value: string;
      }>("SELECT value FROM speech_reservations WHERE request_id=?", id)
      .toArray()[0];
    return row ? (JSON.parse(row.value) as SpeechReservation) : null;
  }
  private save(row: SpeechReservation) {
    this.storage.sql.exec(
      "INSERT INTO speech_reservations VALUES(?,?,?,?,?,?,?) ON CONFLICT(request_id) DO UPDATE SET state=excluded.state,value=excluded.value",
      row.requestId,
      row.day,
      row.channel,
      row.units,
      row.state,
      row.expiresAt,
      JSON.stringify(row),
    );
    return row;
  }
  /** The member a reservation counts against. With a member limit configured,
   * a learner channel without an authenticated member is refused. */
  private member(input: SpeechReservationInput) {
    if (this.policy.perAccountDailyUnits === undefined) return undefined;
    // Telegram trial guests have no community account. Their own per-guest
    // quota and the trial limit below apply instead.
    if (input.channel === "telegram-trial" || input.channel === "processing")
      return undefined;
    if (input.memberDigest === null && input.channel === "website-karaoke")
      return undefined;
    check(
      typeof input.memberDigest === "string" &&
        /^0x[0-9a-f]{64}$/.test(input.memberDigest),
      "speech_member_identity_required",
    );
    return input.memberDigest;
  }
  /** `proven`: whether this is for a member who has proven to be a person. If
   * not, the day's last quarter is closed to it, on every channel, from the first
   * request for a proven member on. Left out for the community's own work and where
   * nobody can prove it. It is no part of the request and not saved with it, so a
   * repeat after the proof is still the same request. */
  reserve(request: SpeechReservationInput, proven?: boolean): SpeechReservation {
    const { memberDigest: _memberDigest, ...unattributed } = request,
      member = this.member(request),
      input: SpeechReservationInput = {
        ...unattributed,
        ...(member === undefined ? {} : { memberDigest: member }),
      };
    check(
      input.communityId === this.policy.communityId &&
        input.keyGeneration === this.policy.keyGeneration,
      "speech_admission_wrong_scope",
    );
    check(
      speechChannels.includes(input.channel) &&
        /^[a-zA-Z0-9:_-]{1,160}$/.test(input.requestId) &&
        /^0x[0-9a-f]{64}$/.test(input.payloadDigest) &&
        Number.isSafeInteger(input.units) &&
        input.units > 0 &&
        input.units <= this.limits.dailyUnits,
      "speech_admission_request_invalid",
    );
    // Before the transaction, because a refusal below undoes what is in it.
    if (proven === true)
      this.storage.sql.exec("INSERT OR IGNORE INTO speech_proven_member VALUES(1)");
    return this.storage.transactionSync(() => {
      const old = this.read(input.requestId);
      if (old) {
        const {
          schema,
          day,
          expiresAt,
          state,
          evidenceDigest,
          forgivenMemberDigest,
          ...rest
        } = old;
        const previous =
          forgivenMemberDigest !== undefined
            ? { ...rest, memberDigest: forgivenMemberDigest }
            : rest;
        check(
          digest(previous) === digest(input),
          "speech_admission_request_changed",
        );
        return old;
      }
      const now = this.now(),
        day = Math.floor(now / 86400000);
      // Only undispatched reservations may expire. Unknown provider work is
      // never refunded by timeout or clock rollover.
      for (const row of this.storage.sql
        .exec<{
          value: string;
        }>("SELECT value FROM speech_reservations WHERE state='reserved' AND expires_at<=?", now)
        .toArray())
        this.save({ ...JSON.parse(row.value), state: "cancelled" });
      const usage = this.storage.sql
        .exec<{
          total: number;
          other: number;
          trial: number;
          member: number;
        }>(`SELECT COALESCE(SUM(units),0) total, COALESCE(SUM(CASE WHEN channel!='website-study' THEN units ELSE 0 END),0) other, COALESCE(SUM(CASE WHEN channel='telegram-trial' THEN units ELSE 0 END),0) trial, COALESCE(SUM(CASE WHEN json_extract(value,'$.memberDigest')=? THEN units ELSE 0 END),0) member FROM speech_reservations WHERE day=? AND state IN ${charged}`, member ?? "", day)
        .one();
      check(
        usage.total + input.units <= this.limits.dailyUnits,
        SPEECH_COMMUNITY_LIMIT,
      );
      // Summed from the same rows as the community total, so releasing a
      // reservation returns its units to both, and a refusal costs neither.
      if (member !== undefined)
        check(
          this.storage.sql
            .exec(
              "SELECT 1 FROM speech_member_day_exhausted WHERE day=? AND member_digest=?",
              day,
              member,
            )
            .toArray().length === 0 &&
            usage.member + input.units <= this.limits.perAccountDailyUnits!,
          SPEECH_MEMBER_LIMIT,
        );
      if (
        proven === false &&
        this.storage.sql.exec("SELECT 1 FROM speech_proven_member").toArray().length
      )
        check(
          usage.total + input.units <= forUnproven(this.limits.dailyUnits),
          SPEECH_COMMUNITY_LIMIT,
        );
      if (input.channel !== "website-study")
        check(
          usage.other + input.units <=
            this.limits.dailyUnits - this.limits.websiteStudyReservedUnits,
          "speech_website_capacity_reserved",
        );
      if (input.channel === "telegram-trial")
        check(
          usage.trial + input.units <= this.limits.telegramTrialUnits,
          "speech_trial_budget_exhausted",
        );
      return this.save({
        ...input,
        schema: SPEECH_ADMISSION_SCHEMA,
        day,
        expiresAt: Math.min(now + 60000, (day + 1) * 86400000),
        state: "reserved",
        evidenceDigest: null,
      });
    });
  }
  get(requestId: string) {
    return this.read(requestId);
  }
  /** Whether this channel still has room today, without mutating storage. */
  hasCapacity(channel: SpeechChannel, units = 1): boolean {
    if (!Number.isSafeInteger(units) || units <= 0 || units > this.limits.dailyUnits) return false;
    const now = this.now(), day = Math.floor(now / 86400000);
    const usage = this.storage.sql
      .exec<{ total: number; other: number; trial: number }>(
        `SELECT COALESCE(SUM(units),0) total, COALESCE(SUM(CASE WHEN channel!='website-study' THEN units ELSE 0 END),0) other, COALESCE(SUM(CASE WHEN channel='telegram-trial' THEN units ELSE 0 END),0) trial FROM speech_reservations WHERE day=? AND (state IN ('dispatched','succeeded','unknown') OR (state='reserved' AND expires_at>?))`,
        day, now,
      ).one();
    return usage.total + units <= this.limits.dailyUnits &&
      (channel === "website-study" || usage.other + units <= this.limits.dailyUnits - this.limits.websiteStudyReservedUnits) &&
      (channel !== "telegram-trial" || usage.trial + units <= this.limits.telegramTrialUnits);
  }
  dispatch(requestId: string) {
    return this.storage.transactionSync(() => {
      const row = this.read(requestId);
      check(row, "speech_reservation_not_found");
      if (row.state !== "reserved")
        return { dispatch: false, reservation: row };
      if (row.expiresAt <= this.now())
        return {
          dispatch: false,
          reservation: this.save({ ...row, state: "cancelled" }),
        };
      return {
        dispatch: true,
        reservation: this.save({ ...row, state: "dispatched" }),
      };
    });
  }
  resolve(
    requestId: string,
    state: "succeeded" | "refused" | "unknown",
    evidenceDigest: string,
    exhaustMemberDay = false,
  ) {
    check(
      /^0x[0-9a-f]{64}$/.test(evidenceDigest),
      "speech_resolution_evidence_required",
    );
    return this.storage.transactionSync(() => {
      const row = this.read(requestId);
      check(row, "speech_reservation_not_found");
      const exhaust = (target: SpeechReservation) => {
        if (exhaustMemberDay && state === "succeeded" && target.memberDigest)
          this.storage.sql.exec(
            "INSERT OR IGNORE INTO speech_member_day_exhausted VALUES(?,?)",
            target.day,
            target.memberDigest,
          );
      };
      if (row.state === state) {
        check(
          row.evidenceDigest === evidenceDigest,
          "speech_resolution_changed",
        );
        exhaust(row);
        return row;
      }
      check(
        row.state === "dispatched" ||
          row.state === "unknown" ||
          (row.state === "reserved" && state === "refused"),
        "speech_resolution_conflict",
      );
      const saved = this.save({ ...row, state, evidenceDigest });
      exhaust(saved);
      return saved;
    });
  }
  /** After a Karaoke take has failed with no succeeded start and no in-flight
   * start, forgive its extra uncertain starts beyond the first one for the
   * member's day, up to FORGIVEN_MEMBER_KARAOKE_UNITS per member per UTC day.
   * Every start remains state='unknown' and counted against the site's day. */
  forgiveFailedKaraokeTake(ticketId: string): { forgiven: number } {
    check(
      /^[a-zA-Z0-9_-]{1,120}$/.test(ticketId),
      "speech_admission_request_invalid",
    );
    const prefix = `karaoke:${ticketId}:stream:`;
    const upper = `karaoke:${ticketId}:stream;`;
    return this.storage.transactionSync(() => {
      const rows = this.storage.sql
        .exec<{ value: string }>(
          "SELECT value FROM speech_reservations WHERE request_id>=? AND request_id<? ORDER BY request_id",
          prefix,
          upper,
        )
        .toArray()
        .map((row) => JSON.parse(row.value) as SpeechReservation)
        .filter((row) => row.channel === "website-karaoke");
      if (rows.length <= 1) return { forgiven: 0 };
      if (
        rows.some(
          (row) =>
            row.state === "succeeded" ||
            row.state === "reserved" ||
            row.state === "dispatched",
        )
      )
        return { forgiven: 0 };
      const unknowns = rows
        .filter(
          (row) =>
            row.state === "unknown" &&
            (typeof row.memberDigest === "string" ||
              typeof row.forgivenMemberDigest === "string"),
        )
        .sort(
          (a, b) =>
            Number(a.requestId.slice(prefix.length)) -
            Number(b.requestId.slice(prefix.length)),
        );
      if (unknowns.length <= 1) return { forgiven: 0 };
      let forgiven = 0;
      // Keep the first uncertain start charged to the member; only later extras
      // on the same failed take may be forgiven, once, within the daily cap.
      for (const row of unknowns.slice(1)) {
        if (typeof row.memberDigest !== "string") continue;
        const member = row.memberDigest;
        const used = this.storage.sql
          .exec<{ forgiven: number }>(
            "SELECT COALESCE(SUM(units),0) forgiven FROM speech_reservations WHERE day=? AND state='unknown' AND json_extract(value,'$.forgivenMemberDigest')=?",
            row.day,
            member,
          )
          .one().forgiven;
        if (used + row.units > FORGIVEN_MEMBER_KARAOKE_UNITS) continue;
        const { memberDigest: _removed, ...rest } = row;
        this.save({ ...rest, forgivenMemberDigest: member });
        forgiven += row.units;
      }
      return { forgiven };
    });
  }
}
