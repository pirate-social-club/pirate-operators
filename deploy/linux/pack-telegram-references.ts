import assert from "node:assert/strict";
import { join } from "node:path";
import { createJSON, privateDirectory, privateFile } from "./backend-state.ts";
import { telegramReferenceBundle } from "../../services/public-reference-audio.ts";
import {
  selectedTelegramStudyPost,
  selectedTelegramReferenceAudio,
} from "../../services/telegram-selected-post-catalog.ts";

export async function packTelegramReferences(directory: string) {
  await privateDirectory(directory);
  const limit = 1024 * 1024;
  async function read(name: string) {
    const handle = await privateFile(join(directory, name), limit);
    try {
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }
  const post = selectedTelegramStudyPost(
    JSON.parse((await read("post.json")).toString("utf8")),
  );
  const selection = JSON.parse((await read("pins.json")).toString("utf8"));
  const { clips } = selectedTelegramReferenceAudio(selection, post);
  const bundle = {
    schema: "pirate.telegram-reference-audio-bundle/1",
    manifestSha256: post.manifestSha256,
    selection,
    audio: [] as string[],
  };
  let size = Buffer.byteLength(JSON.stringify(bundle)) + 1;
  for (const clip of clips) {
    const encoded = (await read(clip.lineId + ".ogg")).toString("base64");
    size += encoded.length + 2 + (bundle.audio.length ? 1 : 0);
    assert(size <= limit, "telegram_reference_bundle_too_large");
    bundle.audio.push(encoded);
  }
  telegramReferenceBundle(bundle, post);
  return createJSON(directory, "reference", bundle);
}

if (import.meta.main) {
  assert(process.argv.length === 3, "expected_private_clip_directory");
  console.log(await packTelegramReferences(process.argv[2]!));
}
