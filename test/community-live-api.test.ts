// Authenticated owner authority and anonymous public readback for the local
// live service. D1, R2, cookies, CSRF and owner-message cryptography are real;
// funding progression and media publication remain local fixtures.
import test from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import { CommunityError, hashJson } from "../packages/community/common.ts";
import { validateConfig } from "../packages/community/config-manifest.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { communityLiveApi } from "../services/community-live.ts";
import { communityRuntime } from "./community-runtime.ts";
import {
  configuration as baselineConfiguration,
  publisher,
} from "./fixtures/release-admission.ts";
import { ownerController } from "./fixtures/owner-song-job.ts";

const learner = privateKeyToAccount(`0x${"33".repeat(32)}`);

test("live publication requires the authorized community owner and the post URL reads live then replay anonymously", async () => {
  const community = await communityRuntime();
  try {
    const configuration = validateConfig({
      ...baselineConfiguration,
      controller: ownerController.address.toLowerCase(),
      policies: {
        ...baselineConfiguration.policies,
        admission: {
          version: UNREGISTERED_OWNER_POLICY_VERSION,
          sha256: UNREGISTERED_OWNER_POLICY_HASH,
        },
      },
    });
    const context = {
      communityId: configuration.communityId,
      origin: configuration.app.origin,
    };
    const now = Math.floor(Date.now() / 1000);
    const authorizationBody = {
      schema: "pirate.owner-publishing-authorization/1",
      communityId: configuration.communityId,
      ownerWallet: publisher.address.toLowerCase(),
      policy: configuration.policies.admission,
      validFrom: now - 60,
      expiresAt: now + 3600,
    };
    const ownerAuthorization = {
      authorization: authorizationBody,
      signature: await ownerController.signMessage({
        message: { raw: hashJson(authorizationBody) as `0x${string}` },
      }),
    };
    const signIn = async (account: typeof publisher) => {
      const challenge = await loginChallenge(
          community.db,
          context,
          account.address,
        ),
        login = await loginVerify(
          community.db,
          context,
          challenge.id,
          await account.signMessage({ message: challenge.message }),
          verifyLoginOffline,
        );
      return {
        cookie: login.cookie.split(";")[0]!,
        "x-csrf-token": login.csrf,
        origin: context.origin,
      };
    };
    const ownerHeaders = await signIn(publisher),
      learnerHeaders = await signIn(learner);
    const authority = async () => ({
      config: configuration,
      ports: { ownerAuthorization },
    });
    const call = async (
      path: string,
      method = "GET",
      body?: BodyInit,
      headers: Record<string, string> = {},
    ) => {
      try {
        return await communityLiveApi(
          new Request(context.origin + path, { method, headers, body }),
          { DB: community.db, MEDIA: community.media },
          context,
          (value, status = 200) => Response.json(value, { status }),
          authority,
        );
      } catch (error) {
        if (error instanceof CommunityError)
          return Response.json({ error: error.code }, { status: error.status });
        throw error;
      }
    };
    const createBody = JSON.stringify({
      requestId: "fixture-live-create-1",
      title: "Owner authority live",
    });
    const jsonHeaders = (headers: Record<string, string>) => ({
      ...headers,
      "content-type": "application/json",
    });
    const anonymous = await call("/api/live/setup", "POST", createBody, { origin: context.origin });
    assert.equal(anonymous!.status, 401);
    const learnerResponse = await call(
      "/api/live/setup",
      "POST",
      createBody,
      jsonHeaders(learnerHeaders),
    );
    assert.equal(learnerResponse!.status, 403);
    assert.deepEqual(await learnerResponse!.json(), { error: "owner_publication_only" });
    const created = await call(
      "/api/live/setup",
      "POST",
      createBody,
      jsonHeaders(ownerHeaders),
    );
    assert.equal(created!.status, 201);
    const createdBody = await created!.json() as { setup: { id: string; phase: string } };
    assert.equal(createdBody.setup.phase, "waiting");

    const setupKey = `live/${configuration.communityId}/setup/${createdBody.setup.id}.json`,
      storedObject = await community.media.get(setupKey);
    assert.ok(storedObject);
    const stored = JSON.parse(await storedObject.text()) as { createdAtMs: number };
    stored.createdAtMs -= 9_000;
    await community.media.put(setupKey, JSON.stringify(stored));

    const started = await call(
      `/api/live/setup/${createdBody.setup.id}/go-live`,
      "POST",
      undefined,
      ownerHeaders,
    );
    assert.equal(started!.status, 201);
    const startedBody = await started!.json() as {
      broadcast: { id: string; postId: string; state: string };
    };
    assert.equal(startedBody.broadcast.state, "live");
    const mediaBytes = new TextEncoder().encode("fixture-cmaf-segment");
    const upload = await call(
      `/api/live/broadcast/${startedBody.broadcast.id}/file/segment-1.m4s`,
      "PUT",
      mediaBytes,
      {
        ...ownerHeaders,
        "content-type": "application/octet-stream",
        "content-length": String(mediaBytes.byteLength),
      },
    );
    assert.equal(upload!.status, 201);
    const publicLive = await call(`/api/public/live/${startedBody.broadcast.postId}`);
    assert.equal(publicLive!.status, 200);
    assert.equal(
      (await publicLive!.json() as { broadcast: { state: string } }).broadcast.state,
      "live",
    );
    const publicMedia = await call(
      `/api/public/live/${startedBody.broadcast.postId}/segment-1.m4s`,
    );
    assert.equal(publicMedia!.status, 200);
    assert.equal(await publicMedia!.text(), "fixture-cmaf-segment");
    const ended = await call(
      `/api/live/broadcast/${startedBody.broadcast.id}/end`,
      "POST",
      "{}",
      jsonHeaders(ownerHeaders),
    );
    assert.equal(ended!.status, 200);
    assert.equal(
      (await ended!.json() as { broadcast: { state: string } }).broadcast.state,
      "ended",
    );
    const replay = await call(`/api/public/live/${startedBody.broadcast.postId}`);
    assert.equal(replay!.status, 200);
    assert.equal(
      (await replay!.json() as { broadcast: { state: string } }).broadcast.state,
      "ended",
    );
  } finally {
    await community.dispose();
  }
});
