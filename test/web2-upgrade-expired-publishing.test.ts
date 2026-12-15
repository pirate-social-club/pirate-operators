import test from "node:test";
import assert from "node:assert/strict";
import { verifyInternalActivationCapabilities } from "../deploy/linux/web2-renewal-upgrade.ts";
import type { Web2PrivatePracticeActivation } from "../packages/community/web2-private-practice-activation.ts";

function makeFetcher(
  getCaps: () => Record<string, unknown>,
  getHealth?: () => Record<string, unknown>,
) {
  return async (path: string) => {
    if (path === "/api/capabilities") {
      return { status: 200, body: Buffer.from(JSON.stringify(getCaps())) };
    }
    if (path === "/health" && getHealth) {
      return { status: 200, body: Buffer.from(JSON.stringify(getHealth())) };
    }
    return { status: 404, body: Buffer.alloc(0) };
  };
}

/** Exits immediately on the second poll after one rejected probe to avoid repeated 5s waits. */
function stopAfterOneProbe() {
  let polls = 0;
  return async () => {
    polls += 1;
    if (polls > 1) throw new Error("probe_rejected");
  };
}

test("Stage 5 activation capabilities check completes after publishing grant expiry when upload and publication are both false and active capabilities verify", async () => {
  let capsBody: Record<string, unknown> = {
    schema: "pirate.community-capabilities/1",
    upload: false,
    publication: false,
    study: true,
    studyRuntime: "private-v5",
    learningServiceMode: "internal",
  };
  let healthBody: Record<string, unknown> = {
    schema: "pirate.community-application/1",
    danceOwnerContextExpiresAt: 1_900_000_000,
  };
  const fetchUpstream = makeFetcher(
    () => capsBody,
    () => healthBody,
  );
  const activePrivatePractice = {
    digest: "b".repeat(64),
    body: {
      danceOwnerContextExpiresAtSeconds: 1_900_000_000,
      privatePractice: {
        learning: { study: true, karaoke: true },
        dance: { kind: "private-v2" },
      },
    } as unknown as Web2PrivatePracticeActivation,
  };

  const expiredGrantAt = 1_800_000_000;
  const afterExpiryMs = (expiredGrantAt + 60) * 1000;

  // Publishing-only expired grant: upload=false and publication=false passes.
  await verifyInternalActivationCapabilities({
    fetchUpstream,
    publishingGrantExpiresAt: expiredGrantAt,
    now: () => afterExpiryMs,
    timeoutMs: 1_000,
    checkLive: async () => {},
  });

  // Dual-active (expired publishing + active study/karaoke/dance) passes.
  await verifyInternalActivationCapabilities({
    fetchUpstream,
    activePrivatePractice,
    publishingGrantExpiresAt: expiredGrantAt,
    now: () => afterExpiryMs,
    timeoutMs: 1_000,
    checkLive: async () => {},
  });

  // Unrelated active checks must still fail closed when expired publishing is allowed.
  capsBody = { ...capsBody, study: false };
  await assert.rejects(
    verifyInternalActivationCapabilities({
      fetchUpstream,
      activePrivatePractice,
      publishingGrantExpiresAt: expiredGrantAt,
      now: () => afterExpiryMs,
      timeoutMs: 500,
      checkLive: stopAfterOneProbe(),
    }),
    /probe_rejected/,
  );

  capsBody = {
    schema: "pirate.community-capabilities/1",
    upload: false,
    publication: false,
    study: true,
    studyRuntime: "private-v5",
    learningServiceMode: "internal",
  };
  healthBody = {
    schema: "pirate.community-application/1",
    danceOwnerContextExpiresAt: 1_899_999_999,
  };
  await assert.rejects(
    verifyInternalActivationCapabilities({
      fetchUpstream,
      activePrivatePractice,
      publishingGrantExpiresAt: expiredGrantAt,
      now: () => afterExpiryMs,
      timeoutMs: 500,
      checkLive: stopAfterOneProbe(),
    }),
    /probe_rejected/,
  );
});

test("Stage 5 activation capabilities check preserves boolean shape (both false on expiry, both true when unexpired)", async () => {
  let capsBody: Record<string, unknown> = {
    schema: "pirate.community-capabilities/1",
    upload: false,
    publication: false,
  };
  const fetchUpstream = makeFetcher(() => capsBody);
  const grantExpiresAt = 1_800_000_000;
  const beforeExpiryMs = (grantExpiresAt - 60) * 1000;
  const afterExpiryMs = (grantExpiresAt + 60) * 1000;

  // Unexpired grant MUST still reject upload=false, publication=false.
  await assert.rejects(
    verifyInternalActivationCapabilities({
      fetchUpstream,
      publishingGrantExpiresAt: grantExpiresAt,
      now: () => beforeExpiryMs,
      timeoutMs: 500,
      checkLive: async () => {},
    }),
    /web2_publishing_capabilities_inactive/,
  );

  // Omitted publishingGrantExpiresAt MUST still reject upload=false, publication=false.
  await assert.rejects(
    verifyInternalActivationCapabilities({
      fetchUpstream,
      now: () => afterExpiryMs,
      timeoutMs: 500,
      checkLive: stopAfterOneProbe(),
    }),
    /probe_rejected/,
  );

  // On expiry, mixed or non-boolean shapes MUST be refused (both must be boolean false).
  for (const badCaps of [
    { schema: "pirate.community-capabilities/1", upload: true, publication: false },
    { schema: "pirate.community-capabilities/1", upload: false, publication: true },
    { schema: "pirate.community-capabilities/1", upload: true, publication: true },
    { schema: "pirate.community-capabilities/1", publication: false },
    { schema: "pirate.community-capabilities/1", upload: null, publication: false },
  ]) {
    capsBody = badCaps;
    await assert.rejects(
      verifyInternalActivationCapabilities({
        fetchUpstream,
        publishingGrantExpiresAt: grantExpiresAt,
        now: () => afterExpiryMs,
        timeoutMs: 500,
        checkLive: stopAfterOneProbe(),
      }),
      /probe_rejected/,
    );
  }

  // Unexpired grant with upload=true and publication=true passes.
  capsBody = {
    schema: "pirate.community-capabilities/1",
    upload: true,
    publication: true,
  };
  await verifyInternalActivationCapabilities({
    fetchUpstream,
    publishingGrantExpiresAt: grantExpiresAt,
    now: () => beforeExpiryMs,
    timeoutMs: 1_000,
    checkLive: async () => {},
  });
});
