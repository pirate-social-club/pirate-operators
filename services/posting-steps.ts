import type { PostingStep } from "../apps/web/src/api-contract.ts";
import { hasSungWords } from "../packages/alignment/elevenlabs-response.ts";
import type { MediaRecord } from "../packages/community-media/contracts.ts";
import type { LyricManifest } from "../packages/community/lyric-manifest.ts";
import { jobSteps, type PublicationStep } from "../packages/community/publication-store.ts";
import { songChangeKey } from "./song-changes.ts";
import { lostAndSpent } from "./karaoke-tries.ts";

const community = "json_extract(j.authority_json,'$.communityId')";
// Read in the same snapshot as the job. No provider calls, requests or receipts.
export function postingColumns(karaoke: boolean) {
  return `j.updated_at,
    (SELECT json_group_array(json_object('step',o.step,'status',o.status,
      'start',o.started_at,'end',o.completed_at))
      FROM external_operations o WHERE o.job_id=j.job_id) AS operations,
    ${karaoke ? `(SELECT COALESCE((
      SELECT json_object('state',CASE WHEN ${lostAndSpent} THEN 'unavailable' ELSE a.state END,'start',a.started_at)
      FROM public_post_revisions p JOIN json_each(p.manifest_json,'$.media') l
        ON json_extract(l.value,'$.role')='lyrics'
      JOIN song_alignments a ON a.community_id=p.community_id AND a.post_id=p.post_id
        AND json_extract(a.request_json,'$.intent.lyricsSha256')=json_extract(l.value,'$.sha256')
      WHERE p.community_id=${community} AND p.post_id=s.post_id
        AND p.revision=(SELECT MAX(r.revision) FROM public_post_revisions r
          WHERE r.community_id=p.community_id AND r.post_id=p.post_id)
    ), '{}') FROM media_stems m WHERE m.submission_id=s.submission_id
      AND m.slot='vocals' AND m.state='sealed' AND s.upload_state='sealed'
      AND length(json_extract(s.metadata_json,'$.lyrics.sourceText'))>0
      AND NOT EXISTS(SELECT 1 FROM karaoke_state c
        WHERE c.key=${songChangeKey(community, "s.post_id")}
        AND json_extract(c.value,'$.withdrawnAt') IS NOT NULL))` : "NULL"} AS alignment,`;
}

interface Operation {
  step: PublicationStep;
  status: string;
  start: number | null;
  end: number | null;
}
export interface PostingColumns {
  updated_at: number;
  operations: string;
  alignment: string | null;
}

export const unpaid = (code?: string | null) =>
  code === "publication_fee_exceeds_cap" || code === "publication_publisher_balance_low";

export function songPosting(job: PostingColumns & {
  authority_json: string; metadata_json?: string; phase: string; progress_json: string; error_code: string | null; on_chain: number;
}) {
  const operations: Operation[] = JSON.parse(job.operations);
  const sequence = jobSteps(job);
  const progress = JSON.parse(job.progress_json);
  const at = ["uncertain", "failed", "held"].includes(job.phase)
    ? progress.resumePhase ?? sequence.find(step => !(step in progress)) : job.phase;
  const failed = job.phase === "failed";
  const published = job.phase === "published";
  const op = (step: PublicationStep) => operations.find(o => o.step === step);
  const reserve = op("catalog_reserve");
  const pins = operations.filter(o => o.step.startsWith("pin_"));
  const firstPin = pins.flatMap(o => o.start === null ? [] : [o.start]).sort((a, b) => a - b)[0];
  const saved = pins.length === 3 && pins.every(o => o.status === "confirmed");
  const steps: PostingStep[] = [];
  // An ended reservation can have its early pins removed later. Those files
  // stopped being saved, but the reservation is still the step that failed.
  const failedStep = at === "catalog_reserve" ? (firstPin === undefined ? "checking" : "registering")
    : at?.startsWith("pin_") ? "saving" : at === "registration" ? "registering" : "publishing";
  function add(key: PostingStep["key"], start: number | null | undefined, done: boolean, active: boolean) {
    const state = failed && key === failedStep ? "failed"
      : done ? "done" : !active ? "todo"
      : failed ? "stopped"
      : job.phase === "held" || (key === "publishing" && unpaid(job.error_code)) ? "waiting"
      : "current";
    steps.push({ key, startedAt: start ?? null, state });
  }
  // Only an identified song starts its pins. A reservation can also finish
  // outright, without an intermediate enrollment wait.
  const identified = firstPin !== undefined || reserve?.status === "confirmed";
  if (sequence.includes("catalog_reserve"))
    add("checking", reserve?.start, identified, reserve?.start != null);
  add("saving", firstPin, saved, firstPin !== undefined || at?.startsWith("pin_"));
  if (sequence.includes("catalog_reserve"))
    add("registering", firstPin === undefined ? reserve?.end : Math.min(firstPin, reserve?.end ?? firstPin),
      reserve?.status === "confirmed", identified);
  else if (sequence.includes("registration"))
    add("registering", op("registration")?.start, op("registration")?.status === "confirmed", at === "registration");
  add("publishing", op("publication")?.start, published, at === "publication" || at === "catalog_confirm");
  if (job.alignment) {
    let noSungWords = false;
    if (job.metadata_json) {
      try {
        const { lyrics } = JSON.parse(job.metadata_json) as { lyrics?: LyricManifest };
        noSungWords = Array.isArray(lyrics?.lines) && !hasSungWords(lyrics);
      } catch {
        // Keep the SQL signal when metadata_json is malformed.
      }
    }
    if (!noSungWords) {
      const alignment = JSON.parse(job.alignment);
      steps.push({ key: "timing", startedAt: published ? alignment.start ?? job.updated_at : null,
        state: !published ? "todo" : alignment.state === "complete" ? "done"
          : alignment.state === "unavailable" ? "unavailable" : "current" });
    }
  }
  const postedAt = job.on_chain ? op("publication")?.end : null;
  return { steps, observedAt: Date.now(), ...(postedAt != null ? { postedAt } : {}),
    ...(published ? { publishedAt: job.updated_at } : {}) };
}

export function videoPostingSteps(record: MediaRecord, observedAt: number) {
  if (!record.publicationConsent || record.sealedAt === undefined ||
      !["queued","processing","publishing","ready","failed"].includes(record.state)) return {};
  const ready = record.state === "ready";
  const converted = !!record.rendition;
  const saved = !!record.videoPost?.operation;
  const active = record.state === "failed" ? "failed" :
    unpaid(record.error) || record.error === "media_waiting_for_storage" ? "waiting" : "current";
  const steps: PostingStep[] = [
    { key: "converting", startedAt: record.convertingStartedAt ?? record.sealedAt, state: converted ? "done" : active },
    { key: "saving", startedAt: record.savingStartedAt ?? (ready ? null : record.readyAt ?? null),
      state: saved ? "done" : converted ? active : "todo" },
    { key: "publishing", startedAt: record.publishingStartedAt ?? null,
      state: ready ? "done" : saved ? active : "todo" },
  ];
  return { steps, observedAt };
}
