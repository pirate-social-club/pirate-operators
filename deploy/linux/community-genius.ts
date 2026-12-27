import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { exact, insist, object, text } from "../../packages/community/common.ts";
import { privateDirectory, type OperationLease } from "./backend-state.ts";
import { readPrivateJSON } from "./installed-records.ts";
import { replacePrivateFile } from "./web2-paired-page.ts";
import type { CommunityPackageSpeech } from "./community-speech-bootstrap.ts";
import { checkGenius, generateGeniusTrivia, type GeniusTransport } from "./genius-trivia.ts";

export interface GeniusView {
  connected: boolean;
  generation: number;
}
export type GeniusOutcome =
  | { action: "genius-save"; state: "token-saved" | "declined" | "unavailable" }
  | { action: "genius-disconnect"; state: "token-removed" };

interface Credential {
  generation: number;
  sealed: null | { iv: string; tag: string; ciphertext: string };
}

/** Use the installation's managed key channel. Bind the ciphertext to this
 * purpose, installation and generation, separate from the speech credential.
 * Only the paired Wizard receives act(). The Worker receives fetch() alone. */
export async function openCommunityGenius(input: Pick<CommunityPackageSpeech, "channel" | "keyGeneration" | "keyRef"> & {
  root: string;
  lease: OperationLease;
  installationId: string;
  send?: GeniusTransport;
}) {
  const { root, lease, installationId, channel, keyRef, keyGeneration } = input;
  const send = input.send ?? ((request: Request) => fetch(request));
  insist(lease.installationId === installationId, "genius_installation_changed", 403);
  await privateDirectory(root);
  const directory = join(root, "community-genius"), name = "credential.json";
  await mkdir(directory, { mode: 0o700, recursive: true });
  await privateDirectory(directory);
  const aad = (generation: number) => Buffer.from(JSON.stringify(["genius-client/1", installationId, generation]));
  const load = async (): Promise<Credential> => {
    try {
      const saved = await readPrivateJSON<Credential>(join(directory, name), 4096);
      insist(Number.isSafeInteger(saved.generation) && saved.generation > 0 &&
        (saved.sealed === null || !!saved.sealed?.ciphertext), "genius_record_invalid");
      return saved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { generation: 0, sealed: null };
    }
  };
  async function read(): Promise<GeniusView> {
    const { generation, sealed } = await load();
    return { generation, connected: sealed !== null };
  }
  async function act(action: string, body: Record<string, unknown>): Promise<GeniusOutcome> {
    insist(action === "genius-save" || action === "genius-disconnect", "unknown_web2_action", 404);
    exact(body, action === "genius-save" ? ["token", "generation"] : ["generation"]);
    await lease.assertHeld();
    const previous = await read();
    insist(body.generation === previous.generation, "genius_generation_changed", 409);
    const generation = previous.generation + 1;
    let sealed: Credential["sealed"] = null;
    if (action === "genius-save") {
      const token = text(body.token, 1024).trim();
      insist(/^[A-Za-z0-9._~+/-]+=*$/.test(token), "genius_token_invalid");
      const state = await checkGenius(token, send);
      if (state !== "ok") return { action, state };
      sealed = await channel.withKey(keyRef, keyGeneration, async key => {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(aad(generation));
        const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
        return { iv: iv.toString("base64url"), tag: cipher.getAuthTag().toString("base64url"), ciphertext: ciphertext.toString("base64url") };
      });
    }
    // Wizard actions are serialized. Recheck the foreground lease after I/O.
    await lease.assertHeld();
    await replacePrivateFile(directory, name, JSON.stringify({ generation, sealed }));
    return action === "genius-save" ? { action, state: "token-saved" } : { action, state: "token-removed" };
  }

  async function serve(request: Request) {
    try {
      await lease.assertHeld();
      const path = new URL(request.url).pathname;
      if (path === "/status" && request.method === "POST") return Response.json(await read());
      if (path !== "/generate" || request.method !== "POST") return new Response(null, { status: 404 });
      const body = object(await request.json());
      exact(body, ["title", "artist", "generation", "songId"]);
      const { songId } = body;
      if (typeof songId !== "number" || !Number.isSafeInteger(songId) || songId <= 0)
        return new Response(null, { status: 400 });
      const title = text(body.title, 200), artist = text(body.artist, 200);
      const { generation, sealed } = await load();
      if (!sealed || body.generation !== generation) return new Response(null, { status: 204 });
      const token = await channel.withKey(keyRef, keyGeneration, async key => {
        const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64url"));
        decipher.setAAD(aad(generation));
        decipher.setAuthTag(Buffer.from(sealed.tag, "base64url"));
        return Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, "base64url")), decipher.final()]);
      });
      try {
        const quiz = await generateGeniusTrivia(token.toString("utf8"), send, songId, title, artist);
        return quiz && (await read()).generation === generation
          ? Response.json(quiz) : new Response(null, { status: 204 });
      } finally {
        token.fill(0);
      }
    } catch {
      return new Response(null, { status: 503 });
    }
  }
  return { read, act, fetch: serve };
}
export type CommunityGenius = Awaited<ReturnType<typeof openCommunityGenius>>;
