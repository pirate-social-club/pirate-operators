import { Effect } from "effect";
import type { Address, Hex } from "viem";
import { canonical, digest, verify } from "../packages/protocol/index.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import {
  studyCheck,
  type StudyPrincipal,
} from "../packages/study/contracts.ts";
import {
  newLesson,
  studySong,
  type LessonState,
  type StudyLesson,
} from "../packages/study/lesson.ts";
import { StudyLessonStore } from "../packages/study/lesson-store.ts";
import {
  coinCompletionSource,
  coinReceiptInsertIfChangedStatement,
  studyCoinReceipt,
} from "./community-coin.ts";
import { selectStudyLessonLines } from "../packages/study/line-selection.ts";
import {
  studyGraderAt,
  type StudyGraderActivation,
} from "../packages/study/grader-revision.ts";
import { STUDY_TRANSCRIPT_GRADER_POLICY_V5 } from "../packages/study/transcript-grading.ts";
import {
  studySourceLines,
  studySourceSelection,
} from "../packages/study/public-source.ts";
import {
  STUDY_V5_RESULT_SIGNING_KIND,
  studyV5RewardResultKey,
  validatePrivateV5Offer,
  validateStudyPrivateV5ResultBody,
  type StudyPrivateV5Offer,
} from "../packages/study/private-v5.ts";
import type { DanceFence } from "../packages/dance/contracts.ts";
import type { DancePrivateRequestSession } from "./dance-private-session.ts";
import type { StudyCommunityPorts } from "./study-community.ts";
import { privateStudyV5Profile } from "./study-v5-profile.ts";
import { publicSongs, publicLyricManifest } from "./community-public.ts";
import { songChange } from "./song-changes.ts";
import { makeStudyService } from "./study-spoken.ts";
import { makeStudyLessonService } from "./study-lessons.ts";
import {
  bindManagedPrivateStudyV5,
  fetchPrivateStudyV5Result,
  managedPrivateStudyV5Transcriber,
  reachableForRecording,
  type StudyOperatorPorts,
} from "./study-operator-client.ts";

/** Constructed by the real HTTP/session adapter, never from browser JSON. */
export interface StudyV5Request {
  session: DancePrivateRequestSession;
  check(): Promise<void>;
  /** The same database for reads that directly follow each other. */
  near: D1Database;
  accept(fence: DanceFence): void;
}
export function livePrivateStudyV5(
  ports: StudyCommunityPorts,
  session: { account_id: string; wallet: string },
  request: StudyV5Request,
) {
  const profile = privateStudyV5Profile(ports.env, ports.config.communityId);
  const now = ports.now ?? Date.now,
    db = request.near,
    store = new StudyLessonStore(db, {
      onCompleteStatement: ports.coinReceipts?.enabled
        ? (lessonId, state) => {
            const receipt = studyCoinReceipt(
              ports.config.communityId,
              session.wallet,
              lessonId,
              state,
              now(),
            );
            return receipt
              ? coinReceiptInsertIfChangedStatement(db, receipt)
              : null;
          }
        : undefined,
    });
  const owner: StudyPrincipal = {
    accountId: session.account_id,
    communityId: ports.config.communityId,
  };
  studyCheck(
    request.session.actor.accountId === owner.accountId &&
      request.session.actor.wallet === session.wallet.toLowerCase(),
    "study_account_changed",
    409,
  );
  const operator: StudyOperatorPorts = {
    binding: ports.env.KARAOKE_OPERATOR!,
    issuerKey: ports.env.KARAOKE_SIGNER_PRIVATE_KEY as Hex,
    now,
    authority: {
      chainId: profile.chainId,
      communityId: profile.communityId,
      contract: profile.contract,
      operator: ports.env.KARAOKE_OPERATOR_ADDRESS as Address,
    },
  };
  async function check() {
    await request.check();
    studyCheck(
      canonical(privateStudyV5Profile(ports.env, owner.communityId)) ===
        canonical(profile),
      "study_private_v5_runtime_changed",
      409,
    );
  }
  async function source(postId: Hex) {
    const records = await (ports.provedSong?.(postId) ??
      publicSongs(ports.db, ports.config, ports.reads, postId));
    await check();
    studyCheck(records.length === 1, "public_song_not_found", 404);
    const record = records[0];
    const indexed = await db
      .prepare(
        `SELECT rowid,revision,manifest_json,manifest_sha256,block_hash,transaction_hash
      FROM public_post_revisions WHERE community_id=? AND post_id=? ORDER BY revision DESC LIMIT 1`,
      )
      .bind(owner.communityId, postId)
      .first<{
        rowid: number;
        revision: number;
        manifest_json: string;
        manifest_sha256: string;
        block_hash: string;
        transaction_hash: string;
      }>();
    studyCheck(
      indexed &&
        indexed.transaction_hash === record.transactionHash &&
        canonical(JSON.parse(indexed.manifest_json)) === canonical(record.post),
      "study_source_changed",
      409,
    );
    // The exact indexed incarnation must still hold in the lesson's accepting
    // D1 transaction; a content change between network reads cannot be adopted.
    request.accept({
      sql: `EXISTS(SELECT 1 FROM public_post_revisions p WHERE p.rowid=? AND p.community_id=? AND p.post_id=?
      AND p.revision=? AND p.manifest_json=? AND p.manifest_sha256=? AND p.block_hash=? AND p.transaction_hash=?
      AND p.revision=(SELECT MAX(r.revision) FROM public_post_revisions r WHERE r.community_id=p.community_id AND r.post_id=p.post_id))`,
      values: [
        indexed.rowid,
        owner.communityId,
        postId,
        indexed.revision,
        indexed.manifest_json,
        indexed.manifest_sha256,
        indexed.block_hash,
        indexed.transaction_hash,
      ],
    });
    const lyrics = await publicLyricManifest(
      record.post,
      ports.reads.transport,
      ports.reads.contentCache,
    );
    await check();
    studyCheck(lyrics, "karaoke_lyrics_unavailable", 404);
    studyCheck(
      lyrics.communityId === owner.communityId &&
        lyrics.chainId === ports.config.chainId &&
        lyrics.postsContract === ports.config.postsContract,
      "study_wrong_community",
      403,
    );
    return lyrics;
  }
  function entry(state: LessonState) {
    studyCheck(
      state.privateV5?.schema === "pirate.study-private-entry/5" &&
        state.privateV5.version === 5 &&
        canonical(state.privateV5.publication) ===
          canonical({ kind: "private" }) &&
        state.privateV5.profileHash === digest(profile) &&
        (!state.privateV5.learner ||
          state.privateV5.learner.toLowerCase() ===
            request.session.actor.wallet.toLowerCase()) &&
        state.telegram === undefined,
      "study_private_v5_entry_changed",
      409,
    );
    return state.privateV5;
  }
  async function original(id: string) {
    const row = await store.row(owner, id),
      state = store.state(row);
    entry(state);
    studyCheck(
      !(await songChange(db, owner.communityId, state.song.postId)).withdrawnAt,
      "public_song_not_found",
      404,
    );
    return { row, state };
  }
  /** Has the operator hold this lesson. Everything that needs it there asks by
   * itself, the first Record first, and the same lesson binds only once. */
  async function bound(id: string, through = operator) {
    if (ports.confirmAuthority) {
      await ports.confirmAuthority();
      await check();
    }
    const { state } = await original(id),
      saved = entry(state),
      source = saved.source;
    const ordinals = state.items.map(
      (item) =>
        source.lines.findIndex((line) => line.lineId === item.line.lineId) + 1,
    );
    const selected = studySourceSelection(source, ordinals);
    studyCheck(
      canonical(selected.selected) ===
        canonical(state.items.map((item) => item.line)),
      "study_source_changed",
      409,
    );
    const offer: StudyPrivateV5Offer = {
      schema: "pirate.study-private-offer/5",
      version: 5,
      publication: { kind: "private" },
      profileHash: saved.profileHash,
      lessonId: id,
      accountId: owner.accountId,
      learner: request.session.actor.wallet,
      source,
      sourceDigest: selected.hash as Hex,
      startedAt: state.startedAt,
      expiresAt: state.expiresAt,
      graderRevision: state.graderRevision ?? "script_aware_token_phonetic_v4",
      exercises: selected.selected.map((line, i) => ({
        ordinal: ordinals[i],
        lineId: line.lineId as Hex,
        language: line.language,
      })),
    };
    validatePrivateV5Offer(offer, profile, Math.floor(now() / 1000));
    const binding = await bindManagedPrivateStudyV5(through, offer, check);
    await check();
    return { binding, source };
  }
  const attempts = makeStudyService({
    db,
    now,
    resolveLine: async (selected, lesson) => {
      studyCheck(lesson, "study_lesson_not_bound", 409);
      const { state } = await original(lesson.lessonId);
      const line = studySourceLines(entry(state).source).lines.find(
        (item) => item.line.lineId === selected.lineId,
      )?.line;
      studyCheck(line, "study_line_unavailable", 404);
      return line;
    },
    transcriber: {
      providerRetention: "stored",
      async transcribe(audio, contentType, language, context) {
        studyCheck(context, "study_lesson_not_bound", 409);
        const saved = await bound(context.lessonId);
        return managedPrivateStudyV5Transcriber(
          operator,
          saved.binding,
          check,
        ).transcribe(audio, contentType, language, context);
      },
      async recover(context, audioDigest) {
        const saved = await bound(context.lessonId);
        return managedPrivateStudyV5Transcriber(operator, saved.binding, check)
          .recover!(context, audioDigest);
      },
    },
  });
  const lessons = makeStudyLessonService({
    db,
    store,
    attempts,
    now,
    consentExpiry: async () => Infinity,
    // New starts below use the real selector/store directly to persist the
    // private choice in the first transaction, before any operator request.
    resolveLines: async (song) =>
      studySourceLines(await source(song.postId as Hex)).lines.map(
        (item) => item.line,
      ),
  });
  async function syncRewardResultBestEffort(lesson: StudyLesson) {
    if (lesson.status !== "completed") return;
    const wallet = request.session.actor.wallet.toLowerCase() as Address;
    const postId = lesson.song.postId.toLowerCase() as Hex;
    const key = studyV5RewardResultKey(wallet, postId, lesson.lessonId);
    try {
      const existing = await ports.db
        .prepare("SELECT 1 AS present FROM karaoke_state WHERE key = ?")
        .bind(key)
        .first<{ present: number }>();
      if (existing) return;
      await ports.confirmAuthority?.();
      const signed = await fetchPrivateStudyV5Result(
        operator,
        lesson.lessonId,
        check,
      );
      const sigChainId = Number(
        ports.env.KARAOKE_SIGNATURE_CHAIN_ID ??
          ports.env.KARAOKE_PAYMENT_CHAIN_ID ??
          ports.config.chainId,
      );
      const verified = await verify(
        signed,
        STUDY_V5_RESULT_SIGNING_KIND,
        operator.authority.operator,
        sigChainId,
      );
      const { body } = validateStudyPrivateV5ResultBody(verified);
      const expectedSongKey = songKeyOf({
        chainId: lesson.song.chainId,
        posts: lesson.song.postsContract as Address,
        communityId: lesson.song.communityId as Hex,
        postId,
      }).toLowerCase();
      if (
        body.lessonId !== lesson.lessonId ||
        body.accountId !== owner.accountId ||
        body.learner.toLowerCase() !== wallet ||
        body.communityId.toLowerCase() !== owner.communityId.toLowerCase() ||
        body.postId.toLowerCase() !== postId ||
        body.songKey.toLowerCase() !== expectedSongKey ||
        body.profileHash.toLowerCase() !== digest(profile).toLowerCase()
      ) {
        return;
      }
      await check();
      await ports.db
        .prepare(
          "INSERT OR IGNORE INTO karaoke_state(key, value) VALUES(?, ?)",
        )
        .bind(
          key,
          JSON.stringify({ postId, lessonId: lesson.lessonId, result: signed }),
        )
        .run();
    } catch {
      // Never block or alter the learner's lesson flow; repaired on next get/recover.
    }
  }
  async function get(id: string) {
    await original(id);
    const result = await lessons.get(owner, id);
    if (result.status === "completed") {
      await syncRewardResultBestEffort(result);
      ports.coinReceipts?.onSaved?.(
        coinCompletionSource("study", result.lessonId),
      );
    }
    return result;
  }
  async function publication(id: string) {
    await original(id);
    return { state: "private" as const, receipt: null };
  }
  async function start(requestId: string, input: unknown, unlessOpen: boolean) {
    const song = studySong(input);
    studyCheck(
      /^[a-zA-Z0-9_-]{16,128}$/.test(requestId),
      "invalid_study_request_id",
    );
    studyCheck(
      song.communityId === owner.communityId &&
        song.chainId === ports.config.chainId &&
        song.postsContract === ports.config.postsContract,
      "study_wrong_community",
      403,
    );
    let row = await store.byRequest(owner, requestId);
    if (row) {
      studyCheck(
        row.song_json === JSON.stringify(song),
        "study_request_conflict",
        409,
      );
      entry(store.state(row));
    } else {
      const lyrics = await source(song.postId as Hex);
      studyCheck(
        lyrics.revision === song.lyricRevision,
        "study_source_changed",
        409,
      );
      const history = await store.practice(owner, song);
      const startedAt = now(),
        activation = ports.env.STUDY_GRADER_ACTIVATION
          ? (JSON.parse(
              ports.env.STUDY_GRADER_ACTIVATION,
            ) as StudyGraderActivation)
          : undefined;
      const initial = newLesson(
        song,
        selectStudyLessonLines(
          song,
          studySourceLines(lyrics).lines.map((item) => item.line),
          history,
        ),
        startedAt,
        // Private v5 has no public policy period to wait for, so it starts
        // on grader v5 unless the host scheduled a change. Lessons already
        // saved keep the grader they began with.
        activation
          ? studyGraderAt(startedAt, activation)
          : STUDY_TRANSCRIPT_GRADER_POLICY_V5,
      );
      const state: LessonState = {
        ...initial,
        privateV5: {
          schema: "pirate.study-private-entry/5",
          version: 5,
          publication: { kind: "private" },
          profileHash: digest(profile) as Hex,
          learner: request.session.actor.wallet.toLowerCase() as Address,
          source: lyrics,
        },
      };
      row = unlessOpen
        ? await store.createUnlessOpen(owner, requestId, state)
        : await store.create(owner, requestId, state);
      if (!row) return null;
      entry(store.state(row));
    }
    return get(row.lesson_id);
  }
  return {
    owner,
    lessons,
    publication,
    syncPublication: async (id: string, _force = false) => {
      await original(id);
      return null;
    },
    recoverSavedLesson: get,
    get,
    // Withdrawing public permission cannot upgrade or destroy private work.
    endForWithdrawal: async (_through = Number.MAX_SAFE_INTEGER) => [],
    async song(postId: Hex) {
      const lyrics = await source(postId);
      studyCheck(
        studySourceLines(lyrics).lines.length >= 4,
        "insufficient_study_lines",
        409,
      );
      return studySong({
        chainId: lyrics.chainId,
        postsContract: lyrics.postsContract,
        communityId: lyrics.communityId,
        postId: lyrics.postId,
        lyricRevision: lyrics.revision,
      });
    },
    async start(requestId: string, input: unknown): Promise<StudyLesson> {
      const lesson = await start(requestId, input, false);
      studyCheck(lesson, "study_request_conflict", 409);
      return lesson;
    },
    /** Null where the member's latest lesson for the song is still open. */
    startUnlessOpen: (requestId: string, input: unknown) =>
      start(requestId, input, true),
    async latest(input: unknown) {
      const row = await store.latest(owner, studySong(input), {
        fenceHash: null,
      });
      if (!row) return null;
      entry(store.state(row));
      return get(row.lesson_id);
    },
    async abandon(id: string) {
      await original(id);
      const result = await lessons.abandon(owner, id);
      await check();
      return result;
    },
    async open(id: string, presentation: number, take: number) {
      await bound(id, reachableForRecording(operator));
      const result = await lessons.openAttempt(owner, id, presentation, take);
      await check();
      return result;
    },
    async submit(id: string, attemptId: string, audio: Request) {
      await original(id);
      const result = await Effect.runPromise(
        Effect.match(lessons.submit(owner, id, attemptId, audio), {
          onSuccess: (value) => ({ ok: true as const, value }),
          onFailure: (error) => ({ ok: false as const, error }),
        }),
      );
      await check();
      if (!result.ok) throw result.error;
      if (result.value.lesson.status === "completed") {
        await syncRewardResultBestEffort(result.value.lesson);
        ports.coinReceipts?.onSaved?.(
          coinCompletionSource("study", result.value.lesson.lessonId),
        );
      }
      return result.value;
    },
  };
}
