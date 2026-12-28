import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { insist, text } from "../../packages/community/common.ts";
import { privateDirectory, type OperationLease } from "./backend-state.ts";
import { readPrivateJSON } from "./installed-records.ts";
import { waitForKeyService, type createManagedKeyClient } from "./managed-key-channel.ts";
import { replacePrivateFile } from "./web2-paired-page.ts";

export interface TriviaCustody {
  channel: Pick<Awaited<ReturnType<typeof createManagedKeyClient>>, "withKey">;
  keyRef: "community-trivia";
  keyGeneration: number;
}
export interface VaultInput extends TriviaCustody {
  root: string;
  lease: OperationLease;
  installationId: string;
}
export interface Sealed { iv: string; tag: string; ciphertext: string }

export function secret(value: unknown) {
  const valueText = text(value, 1024);
  insist(/^[A-Za-z0-9._~+/-]+=*$/.test(valueText), "trivia_key_invalid");
  return valueText;
}

// Keep the installed file, custody and authenticated format for existing saves.
// A separate purpose prevents an old writer from accepting a split record.
export async function openTriviaVault(input: VaultInput) {
  const { root, lease, installationId, channel, keyRef, keyGeneration } = input;
  insist(lease.installationId === installationId && keyRef === "community-trivia" &&
    Number.isSafeInteger(keyGeneration) && keyGeneration > 0, "trivia_custody_required", 503);
  await lease.assertHeld();
  await privateDirectory(root);
  const directory = join(root, "community-trivia"), name = "connection.json";
  await mkdir(directory, { mode: 0o700, recursive: true });
  await privateDirectory(directory);
  function aad(purpose: string, generation: number) {
    return Buffer.from(JSON.stringify(["trivia/1", installationId, keyRef, keyGeneration, purpose, generation]));
  }
  function seal(key: Uint8Array, purpose: string, generation: number, value: string): Sealed {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad(purpose, generation));
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return { iv: iv.toString("base64url"), tag: cipher.getAuthTag().toString("base64url"), ciphertext: ciphertext.toString("base64url") };
  }
  function unseal(key: Uint8Array, purpose: string, generation: number, sealed: Sealed) {
    const iv = Buffer.from(sealed.iv, "base64url"), tag = Buffer.from(sealed.tag, "base64url");
    insist(iv.length === 12 && tag.length === 16, "trivia_record_invalid", 503);
    const cipher = createDecipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad(purpose, generation));
    cipher.setAuthTag(tag);
    const bytes = Buffer.concat([cipher.update(Buffer.from(sealed.ciphertext, "base64url")), cipher.final()]);
    try { return bytes.toString("utf8"); } finally { bytes.fill(0); }
  }
  async function withKey<T>(use: (key: Uint8Array) => Promise<T>, wait = true) {
    let acquired = false;
    return waitForKeyService(() => channel.withKey(keyRef, keyGeneration, key => {
      acquired = true;
      return use(key);
    }), () => acquired, () => wait);
  }
  async function read(wait = true) {
    await lease.assertHeld();
    await privateDirectory(directory);
    let record: Sealed & { generation: number; format?: string };
    try {
      record = await readPrivateJSON(join(directory, name), 16_384);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await withKey(async () => undefined, wait);
      return null;
    }
    const { generation, format } = record;
    insist(Number.isSafeInteger(generation) && generation > 0 &&
      (format === undefined || format === "independent"), "trivia_record_invalid", 503);
    const purpose = format ?? "connection";
    const json = await withKey(async key => unseal(key, purpose, generation, record), wait);
    return { generation, format, json };
  }
  async function replace(record: Sealed & { generation: number; format?: string }) {
    const bytes = JSON.stringify(record);
    insist(Buffer.byteLength(bytes) <= 16_384, "trivia_record_invalid", 503);
    await replacePrivateFile(directory, name, bytes);
  }
  return { read, replace, withKey, seal, unseal };
}
