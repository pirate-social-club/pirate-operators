import { canonical, exact, object } from "../packages/community/common.ts";
import type { IpfsTransport } from "../packages/community/ipfs.ts";
import {
  TelegramError,
  telegramCheck,
} from "../packages/telegram/contracts.ts";
import { telegramReferenceAudioPort } from "./public-reference-audio.ts";
import type { TelegramPublicAudioReader } from "./telegram-api.ts";
import {
  readTelegramSelectedPost,
  selectedTelegramReferenceAudio,
  selectedTelegramStudyPost,
  verifiedTelegramReferenceAudio,
} from "./telegram-selected-post-catalog.ts";

export interface TelegramReferenceReadinessOptions {
  selection: unknown;
  reference?: unknown;
  bucket?: R2Bucket;
  publicAudio: TelegramPublicAudioReader;
  readSite?: (request: Request) => Promise<Response>;
  readIpfs?: IpfsTransport;
}
export interface TelegramReferenceReadiness {
  mode: "reference" | "text-only";
  ready: boolean;
  clipCount: number;
  checked: number;
  missing: string[];
  chainId: number;
  communityId: string;
  postsContract: string;
  postId: string;
  lyricRevision: number;
}

function identity(post: ReturnType<typeof selectedTelegramStudyPost>) {
  return {
    chainId: post.chainId,
    communityId: post.communityId,
    postsContract: post.postsContract,
    postId: post.postId,
    lyricRevision: post.lyricRevision,
  };
}

export async function telegramReferenceReadiness(
  options: TelegramReferenceReadinessOptions,
): Promise<TelegramReferenceReadiness> {
  const post = selectedTelegramStudyPost(options.selection);
  const referenceBound = options.reference !== undefined;
  const bucketBound = options.bucket !== undefined;
  if (!referenceBound && !bucketBound)
    return {
      mode: "text-only",
      ready: true,
      clipCount: 0,
      checked: 0,
      missing: [],
      ...identity(post),
    };
  if (!referenceBound || !options.bucket)
    throw new TelegramError("telegram_reference_binding_incomplete", 503);
  const reference = selectedTelegramReferenceAudio(options.reference, post);
  const verified = verifiedTelegramReferenceAudio(
    options.reference,
    post,
    telegramReferenceAudioPort({ bucket: options.bucket, origin: post.origin }),
  );
  const { lines } = await readTelegramSelectedPost(options);
  const current = new Map(lines.map((line) => [line.lineId, line]));
  const missing: string[] = [];
  let checked = 0;
  for (const clip of reference.clips) {
    const line = current.get(clip.lineId);
    const mounted = line ? await verified(line).catch(() => null) : null;
    if (!mounted) {
      missing.push(clip.lineId);
      continue;
    }
    const bytes = await options.publicAudio
      .readPublicAudio(mounted)
      .catch(() => null);
    if (!bytes || bytes.byteLength !== clip.byteLength)
      missing.push(clip.lineId);
    else checked++;
  }
  return {
    mode: "reference",
    ready: missing.length === 0,
    clipCount: reference.clips.length,
    checked,
    missing,
    ...identity(post),
  };
}

export function pinnedTelegramReferenceCommand(
  value: unknown,
  selectionValue: unknown,
  referenceValue: unknown,
) {
  const selection = selectedTelegramStudyPost(selectionValue);
  const row = object(value);
  const commandHasReference = Object.hasOwn(row, "referenceAudio");
  exact(
    row,
    commandHasReference
      ? ["schema", "operation", "selectedPost", "referenceAudio"]
      : ["schema", "operation", "selectedPost"],
  );
  telegramCheck(
    row.schema === "pirate.telegram-reference-readback/1" &&
      (row.operation === "readback" || row.operation === "register"),
    "telegram_reference_readback_pin_invalid",
    409,
  );
  const commandSelection = selectedTelegramStudyPost(row.selectedPost);
  telegramCheck(
    canonical(commandSelection) === canonical(selection),
    "telegram_reference_readback_pin_invalid",
    409,
  );
  if (referenceValue === undefined) {
    telegramCheck(
      !commandHasReference,
      "telegram_reference_readback_pin_invalid",
      409,
    );
    return { selection, reference: undefined, operation: row.operation };
  }
  telegramCheck(
    commandHasReference,
    "telegram_reference_readback_pin_invalid",
    409,
  );
  const reference = selectedTelegramReferenceAudio(referenceValue, selection);
  const commandReference = selectedTelegramReferenceAudio(
    row.referenceAudio,
    selection,
  );
  telegramCheck(
    canonical(commandReference) === canonical(reference),
    "telegram_reference_readback_pin_invalid",
    409,
  );
  return { selection, reference, operation: row.operation };
}

export async function telegramWebhookRegistrationAfterReferenceReadiness(
  options: TelegramReferenceReadinessOptions & {
    registrar: () => Promise<void>;
  },
) {
  const readiness = await telegramReferenceReadiness(options);
  if (!readiness.ready) return { readiness, registered: false };
  await options.registrar();
  return { readiness, registered: true };
}
