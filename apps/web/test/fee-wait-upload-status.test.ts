import test from "node:test";
import assert from "node:assert/strict";
import {
  captureCommunityOwner,
  OWNER_RELEASE_POLICY,
  type CommunityHostContext,
} from "../src/media/community-contracts.ts";
import {
  CommunitySongController,
  type CommunitySongDraft,
  type SongReleaseInput,
} from "../src/media/community-song-controller.ts";
import { communityHttp } from "../src/media/community-http.ts";

const community = "0x" + "1".repeat(64);
const author = "0x" + "2".repeat(64);
const postId = "0x" + "3".repeat(64);
const submissionId = "11111111-1111-4111-8111-111111111111";
const jobId = "job-fee-wait-1";

function context(): CommunityHostContext {
  return {
    community: {
      id: community,
      name: "Fixture",
      origin: "https://fixture.invalid",
    },
    language: "en",
    owner: {
      accountId: "22222222-2222-4222-8222-222222222222",
      authorId: author,
      communityId: community,
      generation: "fixture-generation-1",
    },
    session: {
      authenticated: true,
      authorId: author,
      mossAddress: "moss-fixture",
      csrf: "csrf-fixture",
      creator: null,
      pendingConnection: null,
      publicResults: "off",
      publisher: true,
    },
    capabilities: {
      schema: "pirate.community-capabilities/1",
      upload: true,
      publication: true,
      signIn: true,
      creatorConnection: false,
      policyVersion: OWNER_RELEASE_POLICY,
    },
    feed: {
      schema: "pirate.community-feed/1",
      communityId: community,
      posts: [],
    },
  };
}

function memory() {
  let value: CommunitySongDraft | null = null;
  let tail: Promise<unknown> = Promise.resolve();
  return {
    value: () => value,
    store: {
      exclusive<T>(work: () => Promise<T>) {
        const next = tail.then(work);
        tail = next.catch(() => {});
        return next;
      },
      load: async () => value,
      save: async (next: CommunitySongDraft) => {
        value = next;
      },
      remove: async () => {
        value = null;
      },
    },
  };
}

function input(): SongReleaseInput {
  return {
    title: "Fee Wait Song",
    lyrics: "Fixture lyrics",
    language: "en",
    file: new File(["master"], "master.mp3", { type: "audio/mpeg" }),
    instrumental: new File(["instrumental"], "instrumental.mp3", {
      type: "audio/mpeg",
    }),
    vocals: new File(["vocals"], "vocals.mp3", { type: "audio/mpeg" }),
  };
}

test("CommunitySongController names a waiting reasonCode on processing status only for its exact errorCodes and clears it otherwise", async () => {
  let reserved = false;
  let master = false;
  let sealed = false;
  let phase = "publication";
  let errorCode: string | null = "publication_fee_exceeds_cap";
  let refusal = "";
  let resumes = 0;
  let claimed: boolean | null = null;
  const codes = ["publication_permission_ended", "publication_upload_unclear"];
  const stems: Record<
    string,
    { slot: string; state: string; sha256: string; byteLength: number }
  > = {};

  const transport: typeof fetch = async (url, init) => {
    const path = String(url);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    assert.equal(init?.credentials, "same-origin");
    if (method !== "GET") {
      assert.equal(headers.get("x-csrf-token"), "csrf-fixture");
    }
    if (path === "/api/uploads" && method === "POST") {
      reserved = true;
      return Response.json({ submissionId, postId, state: "reserved" });
    }
    if (path === "/api/uploads") {
      return Response.json({
        uploads: reserved
          ? [
              {
                submissionId,
                postId,
                title: "Fee Wait Song",
                state: sealed ? phase : master ? "uploaded" : "reserved",
                jobId: sealed ? jobId : null,
              },
            ]
          : [],
      });
    }
    if (path.endsWith("/audio")) {
      master = true;
      return Response.json({ uploaded: true });
    }
    if (path.endsWith("/stems")) {
      return Response.json({ stems: Object.values(stems) });
    }
    if (path.includes("/stems/")) {
      const slot = path.split("/").at(-1)!;
      if (method === "POST") {
        const body = JSON.parse(String(init?.body)) as {
          sha256: string;
          byteLength: number;
        };
        stems[slot] = { slot, ...body, state: "reserved" };
        return Response.json({ stem: stems[slot] });
      }
      stems[slot]!.state = "sealed";
      return Response.json({ sealed: true });
    }
    if (path.endsWith("/seal")) {
      sealed = true;
      return Response.json({ jobId, postId });
    }
    if (path.endsWith("/resume")) {
      resumes += 1;
      errorCode = refusal;
      return Response.json({ error: refusal }, { status: 409 });
    }
    if (path === "/api/feed") {
      return Response.json({
        schema: "pirate.community-feed/1",
        communityId: community,
        posts: [],
      });
    }
    if (path.startsWith("/api/jobs/")) {
      return Response.json({
        schema: "pirate.publication-job-view/1",
        jobId,
        submissionId,
        postId,
        phase,
        errorCode,
        // As the server answers: no resume while a permission code stands.
        resumable: claimed ?? (phase === "uncertain" && !codes.includes(errorCode ?? "")),
      });
    }
    throw new Error(`Unexpected fixture request: ${method} ${path}`);
  };

  const owner = captureCommunityOwner(() => context());
  const saved = memory();
  const controller = new CommunitySongController({
    owner,
    store: saved.store,
    http: communityHttp(owner, transport),
  });

  await controller.prepare(input());
  const publishView = await controller.publish();
  assert.deepEqual(publishView, {
    status: "processing",
    submissionId,
    phase: "publish",
    reasonCode: "publication_fee_exceeds_cap",
  });

  // 1) Observe while publication_fee_exceeds_cap is active.
  const feeWaitView = await controller.observe();
  assert.deepEqual(feeWaitView, {
    status: "processing",
    submissionId,
    phase: "publish",
    reasonCode: "publication_fee_exceeds_cap",
  });

  // 2) Observe when catalog_pending is returned -> reasonCode omitted.
  errorCode = "catalog_pending";
  const catalogPendingView = await controller.observe();
  assert.deepEqual(catalogPendingView, {
    status: "processing",
    submissionId,
    phase: "publish",
  });

  // 3) Observe when errorCode clears to null -> reasonCode omitted.
  errorCode = null;
  phase = "catalog_confirm";
  const clearView = await controller.observe();
  assert.deepEqual(clearView, {
    status: "processing",
    submissionId,
    phase: "publish",
  });

  // 4) Observe while publishing funds are low -> that exact reasonCode.
  errorCode = "publication_publisher_balance_low";
  phase = "publication";
  assert.deepEqual(await controller.observe(), {
    status: "processing",
    submissionId,
    phase: "publish",
    reasonCode: "publication_publisher_balance_low",
  });

  // A new community's song waits for its block before anything has started it.
  errorCode = "community_registration_confirming";
  phase = "catalog_reserve";
  assert.deepEqual(await controller.observe(), {
    status: "processing",
    submissionId,
    phase: "analysis",
    reasonCode: "community_registration_confirming",
  });
  phase = "publication";

  // 5) Any other code, or a cleared one, carries no reasonCode.
  for (const other of ["publication_operator_not_quiescent", null]) {
    errorCode = other;
    assert.deepEqual(await controller.observe(), {
      status: "processing",
      submissionId,
      phase: "publish",
    });
  }

  // 6) The two permission codes come on any running phase, "uncertain" too.
  const running = ["uncertain", "catalog_reserve", "pin_audio", "publication"];
  for (const code of codes) {
    errorCode = code;
    for (const current of running) {
      phase = current;
      assert.deepEqual(await controller.observe(), {
        status: "processing",
        submissionId,
        phase: current === "catalog_reserve" ? "analysis" : "publish",
        reasonCode: code,
      });
    }
    // Never over a job that has ended.
    for (const ended of ["held", "failed"]) {
      phase = ended;
      assert.equal((await controller.observe()).status, "processing_failed");
    }
    phase = "published";
    assert.equal((await controller.observe()).status, "reconciling");
  }

  // 7) The code arrives between the read and POST /resume, which the server
  // then refuses with it. The next read shows it, and it is not asked again.
  for (const code of codes) {
    phase = "uncertain";
    errorCode = null;
    refusal = code;
    const asked = resumes;
    assert.equal((await controller.observe()).status, "reconciling");
    assert.equal(saved.value()?.job?.resumable, true);
    await assert.rejects(controller.resume(), { status: 409, code });
    assert.deepEqual(await controller.observe(), {
      status: "processing",
      submissionId,
      phase: "publish",
      reasonCode: code,
    });
    assert.equal(saved.value()?.job?.resumable, false);
    await assert.rejects(controller.resume(), /cannot be resumed/);
    assert.equal(resumes, asked + 1);
  }

  // 8) A resume offered under either code stays an error. None offered on
  // "uncertain" without them is an answer this page does not know: it runs on.
  const changed = /Job reply changed saved publication authority/;
  phase = "uncertain";
  claimed = true;
  for (const code of codes) {
    errorCode = code;
    await assert.rejects(controller.observe(), changed);
  }
  claimed = false;
  errorCode = null;
  assert.equal((await controller.observe()).status, "processing");
});
