import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { readdir } from "node:fs/promises";
import {
  readPrivateJSON,
  immutableRecord,
  canonicalDigest,
  evidenceId,
} from "./installed-records.ts";
import { privateDirectory, type OperationLease } from "./backend-state.ts";
import { insist } from "../../packages/community/common.ts";
import type { createManagedKeyClient } from "./managed-key-channel.ts";

/** Community-owned ElevenLabs speech credential custody. The paired host holds
 * the community's own ElevenLabs API key in this encrypted store; only local
 * Study, Karaoke and alignment server components resolve the active generation,
 * and no API key value ever leaves the host in a view, journal or evidence file.
 *
 * Ordering is the contract: a read-only provider verification runs against the
 * submitted plaintext first, and only a passing check is committed as a new
 * generation. A lost reply is recovered by requestId without re-entering the
 * key, and a failed replacement never disturbs the previously committed key. */
export const DEFAULT_ELEVENLABS_VERIFY_URL = "https://api.elevenlabs.io/v1/user";

export type SpeechProbeTransport = (request: Request) => Promise<Response>;

export type SpeechAccessOutcome =
  | { state: "ok"; responseSha256: string }
  | { state: "declined" }
  | { state: "unavailable" };

export async function checkElevenLabsAccess(
  apiKey: string,
  send: SpeechProbeTransport = (request) => fetch(request),
  verifyUrl = DEFAULT_ELEVENLABS_VERIFY_URL,
): Promise<SpeechAccessOutcome> {
  try {
    const request = new Request(verifyUrl, {
      method: "GET",
      headers: {
        "xi-api-key": apiKey,
        accept: "application/json",
      },
      redirect: "error",
    });
    const response = await send(request);
    if (response.status === 401 || response.status === 403) {
      return { state: "declined" };
    }
    if (response.status !== 200) {
      return { state: "unavailable" };
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > 256 * 1024) {
      return { state: "unavailable" };
    }
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { state: "unavailable" };
    }
    const responseSha256 =
      "0x" + createHash("sha256").update(bytes).digest("hex");
    return { state: "ok", responseSha256 };
  } catch {
    return { state: "unavailable" };
  }
}

export interface CommunitySpeechCredentialInputs {
  directory: string;
  lease: OperationLease;
  channel: Awaited<ReturnType<typeof createManagedKeyClient>>;
  keyRef: string;
  keyGeneration: number;
  installationId: string;
  verifyUrl?: string;
  send?: SpeechProbeTransport;
  now?: () => number;
}

export interface CommunitySpeechGeneration {
  generation: number;
  savedAt: number;
  check: { responseSha256: string; checkedAt: number };
  observation: {
    outcome: "ok" | "declined" | "unavailable";
    checkedAt: number;
  };
  definitiveObservation: {
    outcome: "ok" | "declined";
    checkedAt: number;
  };
}

interface ObservationRecord {
  schema: "pirate.community-speech-observation/1";
  generation: number;
  sequence: number;
  outcome: "ok" | "declined" | "unavailable";
  responseSha256?: string;
  checkedAt: number;
}

interface CipherRecord {
  schema: "pirate.community-speech-credential/1";
  requestId: string;
  id: string;
  generation: number;
  iv: string;
  tag: string;
  ciphertext: string;
  savedAt: number;
  check: { responseSha256: string; checkedAt: number };
}

const CREDENTIAL_ID = "elevenlabs-api-key";
const fileName = (generation: number) =>
  evidenceId(CREDENTIAL_ID) + "-" + generation + ".json";
const observationName = (sequence: number) =>
  evidenceId(CREDENTIAL_ID) + "-observation-" + sequence + ".json";

export async function createCommunitySpeechCredential(
  input: CommunitySpeechCredentialInputs,
) {
  await privateDirectory(input.directory);
  const send = input.send ?? ((request: Request) => fetch(request));
  const verifyUrl = input.verifyUrl ?? DEFAULT_ELEVENLABS_VERIFY_URL;
  const now = input.now ?? (() => Math.floor(Date.now() / 1000));
  let disposed = false;
  assert(
    input.keyRef.length > 0 &&
      input.keyGeneration > 0 &&
      input.installationId.length > 0,
  );
  const aad = (generation: number) =>
    Buffer.from(
      canonicalDigest({
        id: CREDENTIAL_ID,
        generation,
        installationId: input.installationId,
      }),
    );

  async function generations(): Promise<number[]> {
    const prefix = evidenceId(CREDENTIAL_ID) + "-";
    const result: number[] = [];
    for (const name of await readdir(input.directory)) {
      if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
      const digits = name.slice(prefix.length, -".json".length);
      if (!/^[0-9]{1,9}$/.test(digits)) continue;
      const value = Number(digits);
      if (Number.isSafeInteger(value) && value > 0) result.push(value);
    }
    return result.sort((a, b) => a - b);
  }

  async function observations(): Promise<number[]> {
    const prefix = evidenceId(CREDENTIAL_ID) + "-observation-";
    const result: number[] = [];
    for (const name of await readdir(input.directory)) {
      if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
      const digits = name.slice(prefix.length, -".json".length);
      if (!/^[0-9]{1,9}$/.test(digits)) continue;
      const value = Number(digits);
      if (Number.isSafeInteger(value) && value > 0) result.push(value);
    }
    return result.sort((a, b) => a - b);
  }

  async function latestObservations(generation: number): Promise<{
    latest: ObservationRecord | null;
    definitive: ObservationRecord | null;
  }> {
    const list = await observations();
    let latest: ObservationRecord | null = null;
    let definitive: ObservationRecord | null = null;
    for (let i = list.length - 1; i >= 0; i--) {
      const record = await readPrivateJSON<ObservationRecord>(
        join(input.directory, observationName(list[i]!)),
      );
      assert(
        record.schema === "pirate.community-speech-observation/1" &&
          record.sequence === list[i],
        "community_speech_observation_changed",
      );
      if (record.generation !== generation) continue;
      if (!latest) latest = record;
      if (
        !definitive &&
        (record.outcome === "ok" || record.outcome === "declined")
      ) {
        definitive = record;
      }
      if (latest && definitive) break;
    }
    return { latest, definitive };
  }

  async function load(generation: number): Promise<CipherRecord> {
    const record = await readPrivateJSON<CipherRecord>(
      join(input.directory, fileName(generation)),
    );
    assert(
      record.schema === "pirate.community-speech-credential/1" &&
        record.id === CREDENTIAL_ID &&
        record.generation === generation,
      "community_speech_credential_changed",
    );
    return record;
  }

  async function active(): Promise<CipherRecord | null> {
    const list = await generations();
    if (!list.length) return null;
    return load(list[list.length - 1]!);
  }

  async function metadata(
    record: CipherRecord,
  ): Promise<CommunitySpeechGeneration> {
    const { latest, definitive } = await latestObservations(record.generation);
    return {
      generation: record.generation,
      savedAt: record.savedAt,
      check: structuredClone(record.check),
      observation: latest
        ? {
            outcome: latest.outcome,
            checkedAt: latest.checkedAt,
          }
        : {
            outcome: "ok",
            checkedAt: record.check.checkedAt,
          },
      definitiveObservation: definitive
        ? {
            outcome: definitive.outcome as "ok" | "declined",
            checkedAt: definitive.checkedAt,
          }
        : {
            outcome: "ok",
            checkedAt: record.check.checkedAt,
          },
    };
  }

  const api = {
    async checkAndSave({
      requestId,
      apiKey,
      baseGeneration,
    }: {
      requestId: string;
      apiKey: string;
      baseGeneration: number | null;
    }): Promise<
      | { state: "saved"; generation: number; recovered: boolean }
      | { state: "declined" }
      | { state: "unavailable" }
    > {
      assert(!disposed);
      await input.lease.assertHeld();
      insist(
        /^[a-f0-9]{16,128}$/.test(requestId),
        "speech_credential_request_invalid",
      );
      insist(
        apiKey.length > 0 &&
          apiKey.length <= 1024 &&
          !/[\s\x00-\x1f]/.test(apiKey),
        "speech_credential_key_invalid",
      );
      for (const existing of await generations()) {
        const record = await load(existing);
        if (record.requestId === requestId)
          return { state: "saved", generation: existing, recovered: true };
      }
      const list = await generations();
      const activeGeneration = list.length ? list[list.length - 1]! : null;
      insist(
        baseGeneration === activeGeneration,
        "speech_credential_generation_changed",
        409,
      );
      const outcome = await checkElevenLabsAccess(apiKey, send, verifyUrl);
      if (outcome.state === "declined") return { state: "declined" };
      if (outcome.state === "unavailable") return { state: "unavailable" };
      const generation = (list[list.length - 1] ?? 0) + 1;
      const value = Buffer.from(apiKey, "utf8");
      const iv = randomBytes(12);
      try {
        await input.channel.withKey(
          input.keyRef,
          input.keyGeneration,
          async (key) => {
            const cipher = createCipheriv("aes-256-gcm", key, iv);
            cipher.setAAD(aad(generation));
            const ciphertext = Buffer.concat([
              cipher.update(value),
              cipher.final(),
            ]);
            const record: CipherRecord = {
              schema: "pirate.community-speech-credential/1",
              requestId,
              id: CREDENTIAL_ID,
              generation,
              iv: iv.toString("base64url"),
              tag: cipher.getAuthTag().toString("base64url"),
              ciphertext: ciphertext.toString("base64url"),
              savedAt: now(),
              check: {
                responseSha256: outcome.responseSha256,
                checkedAt: now(),
              },
            };
            await immutableRecord(
              input.directory,
              evidenceId(CREDENTIAL_ID) + "-" + generation,
              record,
              input.lease,
            );
          },
        );
      } finally {
        value.fill(0);
      }
      return { state: "saved", generation, recovered: false };
    },

    async reconcile({ requestId }: { requestId: string }): Promise<
      | { state: "saved"; generation: number }
      | { state: "not-saved" }
    > {
      assert(!disposed);
      await input.lease.assertHeld();
      for (const generation of await generations()) {
        const record = await load(generation);
        if (record.requestId === requestId)
          return { state: "saved", generation };
      }
      return { state: "not-saved" };
    },

    async status(): Promise<CommunitySpeechGeneration | null> {
      assert(!disposed);
      await input.lease.assertHeld();
      const record = await active();
      return record ? await metadata(record) : null;
    },

    async useApiKey<T>(
      action: (apiKey: string) => Promise<T>,
      generation?: number,
    ): Promise<T> {
      assert(!disposed);
      await input.lease.assertHeld();
      const record =
        generation === undefined ? await active() : await load(generation);
      insist(record, "speech_credential_missing", 409);
      return input.channel.withKey(
        input.keyRef,
        input.keyGeneration,
        async (key) => {
          const decipher = createDecipheriv(
            "aes-256-gcm",
            key,
            Buffer.from(record.iv, "base64url"),
          );
          decipher.setAAD(aad(record.generation));
          decipher.setAuthTag(Buffer.from(record.tag, "base64url"));
          const value = Buffer.concat([
            decipher.update(Buffer.from(record.ciphertext, "base64url")),
            decipher.final(),
          ]);
          try {
            return await action(value.toString("utf8"));
          } finally {
            value.fill(0);
          }
        },
      );
    },

    async recheckActive(): Promise<
      | { state: "missing" }
      | { state: "ok" }
      | { state: "declined" }
      | { state: "unavailable" }
    > {
      assert(!disposed);
      await input.lease.assertHeld();
      const record = await active();
      if (!record) return { state: "missing" };
      const outcome = await api.useApiKey(async (apiKey) => {
        const probe = await checkElevenLabsAccess(apiKey, send, verifyUrl);
        return probe.state === "ok"
          ? {
              state: "ok" as const,
              responseSha256: probe.responseSha256,
            }
          : probe.state === "declined"
            ? { state: "declined" as const }
            : { state: "unavailable" as const };
      }, record.generation);
      const sequence = ((await observations()).pop() ?? 0) + 1;
      await immutableRecord(
        input.directory,
        evidenceId(CREDENTIAL_ID) + "-observation-" + sequence,
        {
          schema: "pirate.community-speech-observation/1",
          generation: record.generation,
          sequence,
          outcome: outcome.state,
          ...(outcome.state === "ok"
            ? { responseSha256: outcome.responseSha256 }
            : {}),
          checkedAt: now(),
        } satisfies ObservationRecord,
        input.lease,
      );
      return outcome.state === "ok"
        ? { state: "ok" }
        : outcome.state === "declined"
          ? { state: "declined" }
          : { state: "unavailable" };
    },

    async activeGeneration(): Promise<number | null> {
      assert(!disposed);
      const record = await active();
      return record ? record.generation : null;
    },

    dispose() {
      disposed = true;
    },
  };

  return api;
}

export type CommunitySpeechCredential = Awaited<
  ReturnType<typeof createCommunitySpeechCredential>
>;
