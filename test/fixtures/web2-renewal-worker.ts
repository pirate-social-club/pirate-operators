// Boot the bundled Linux Worker on persistent local D1. Directory, gateway
// and managed readiness are simulated. No provider writes are permitted.
import { build } from "esbuild";
import {
  Miniflare,
  Response as LocalResponse,
  type Request as LocalRequest,
} from "../../harness/local-miniflare.ts";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { erc6492SignatureValidatorByteCode, type Hex } from "viem";
import { canonical, hashText } from "../../packages/community/common.ts";
import { initializeWeb2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import type { activatedHost } from "./web2-renewal-observation.ts";

import { buildWeb2PrivatePracticeFromPolicy } from "../../deploy/linux/web2-private-practice-release.ts";
import { web2PrivatePracticeActivationBody } from "../../packages/community/web2-private-practice-activation.ts";
import { verifyRecord } from "../../deploy/linux/installed-records.ts";

type Installed = Awaited<ReturnType<typeof activatedHost>>;
export async function checkRenewedWorker(
  installed: Installed,
  key: Hex,
  prior: string,
) {
  const { root, inputs, original, f, launch } = installed;
  const { deployment, configuration, origin } = original.body.draft;
  const active = await readFile(installed.activation, "utf8");
  const activation = JSON.parse(active);
  const results: {
    expected: string;
    status: number;
    checks: number;
    upload?: number;
    practiceReady?: boolean;
    error?: string;
  }[] = [];
  assert(
    JSON.parse(prior).body.attachment.selection.grant.expiresAt <=
      Math.floor(Date.now() / 1000),
  );
  assert.equal(activation.body.managedProfileGeneration, 2);
  assert.equal(JSON.parse(prior).body.managedProfileGeneration, 1);
  // Exercise the launcher's actual policy-to-application binding projection.
  // Actor processes are not started. Any use of these services is an error.
  const template = inputs.policy.body.privatePracticeTemplate;
  const practice: Record<string, string> = {};
  const unexpected: string[] = [];
  const services: Record<string, () => Promise<LocalResponse>> = {};
  if (template) {
    const wire = await readFile(
      join(
        dirname(installed.activation),
        "web2-private-practice-activation.json",
      ),
      "utf8",
    );
    const signed = web2PrivatePracticeActivationBody(
      verifyRecord(JSON.parse(wire), inputs.trust),
      original.body,
      template,
    );
    const produced = buildWeb2PrivatePracticeFromPolicy(
      deployment,
      original.body.durableScope,
      signed.privatePractice,
    );
    for (const b of produced.applicationBindings) {
      if (typeof b.text === "string") practice[b.name] = b.text;
      else if (b.service)
        services[b.name] = async () => {
          unexpected.push(b.name);
          return new LocalResponse(null, { status: 503 });
        };
      else assert.equal(b.name, "SPEECH_BUDGET");
    }
    for (const b of produced.secretBindings) {
      assert(
        ["KARAOKE_SIGNER_PRIVATE_KEY", "DANCE_PUBLISHER_PRIVATE_KEY"].includes(
          b.name,
        ),
      );
      practice[b.name] =
        b.name === "DANCE_PUBLISHER_PRIVATE_KEY"
          ? key
          : "0x" + randomBytes(32).toString("hex");
    }
    assert(signed.danceOwnerContextExpiresAtSeconds);
    practice.WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT = String(
      signed.danceOwnerContextExpiresAtSeconds,
    );
  }
  const native = canonical({
    schema: "pirate.web2-native-application-original/1",
    trust: inputs.trust,
    durableScope: original.body.durableScope,
    record: original,
    release: launch.applicationRelease,
  });
  const app = await build({
    entryPoints: ["services/linux-community.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    external: ["node:*"],
    logLevel: "silent",
  });
  const token = randomBytes(32).toString("hex"),
    csrf = randomBytes(32).toString("hex");
  async function rpc(message: { id: number; method: string; params: any[] }) {
    const { id, method, params } = message;
    const tx = params?.[0];
    const result =
      method === "eth_call" &&
      tx?.data?.startsWith(erc6492SignatureValidatorByteCode)
        ? (
            await f.chain.client.call({
              data: tx.data,
              blockNumber: BigInt(params[1]),
            })
          ).data
        : await f.chain.client.request({ method, params } as Parameters<
            typeof f.chain.client.request
          >[0]);
    return { id, jsonrpc: "2.0", result };
  }
  async function boot(
    wire: string,
    profile: string,
    expected: "ready" | "expired" | "profile" | "invalid" | "draft",
    first = false,
  ) {
    const { grant, selectionDigest, admissionReference } =
      expected === "expired"
        ? installed.attachment.selection
        : activation.body.attachment.selection;
    let checks = 0;
    const worker = new Miniflare({
      cf: false,
      name: "renewed-publication",
      modules: true,
      script:
        app.outputFiles[0].text +
        (template
          ? "\nexport class OfflineBudget { constructor(){ throw Error('unexpected_budget_call') } }"
          : ""),
      ...(template
        ? {
            durableObjects: { SPEECH_BUDGET: "OfflineBudget" },
            durableObjectsPersist: join(root, "offline-budget"),
          }
        : {}),
      compatibilityDate: "2026-08-06",
      compatibilityFlags: ["nodejs_compat"],
      d1Databases: { DB: "renewed-community" },
      d1Persist: join(root, "renewed-db"),
      r2Buckets: ["MEDIA"],
      bindings: {
        ...practice,
        APPLICATION_PROFILE_HASH: hashText(native),
        PLAN_ID: deployment.planId,
        NATIVE_APPLICATION_ORIGINAL_JSON: native,
        COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
        WEB2_PUBLISHING_ACTIVATION_JSON: wire,
        RECOGNITION_PROFILE_JSON: JSON.stringify(
          configuration.policies.recognition,
        ),
        COMMUNITY_PUBLISHER_PRIVATE_KEY: key,
      },
      serviceBindings: {
        ...services,
        COMMUNITY_PIN_SERVICE: async () =>
          new LocalResponse(null, { status: 503 }),
        MANAGED_RELEASE_SERVICE: async (req: LocalRequest) => {
          assert.equal(req.url, deployment.managedOrigin + "/health");
          assert.equal(req.method, "GET");
          if (
            req.headers.get("x-pirate-owner-grant") !== grant.sha256 ||
            req.headers.get("x-pirate-community") !== grant.communityId
          )
            return new LocalResponse(null, { status: 403 });
          checks++;
          return LocalResponse.json({
            profileHash: profile,
            ownerRelease: {
              configured: true,
              grantSha256: grant.sha256,
              selectionDigest,
              admissionReference,
            },
          });
        },
      },
      outboundService: async (req: LocalRequest) => {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname.includes("/ipfs/")) {
          assert(
            deployment.ipfsGateways.some(
              (g) => new URL(g).origin === url.origin,
            ),
          );
          const res = await f.chain.send(new Request(req.url));
          return new LocalResponse(await res.arrayBuffer(), {
            status: res.status,
          });
        }
        assert.equal(url.origin, new URL(deployment.rpcUrl).origin);
        assert.equal(req.method, "POST");
        const payload = (await req.json()) as
          | Parameters<typeof rpc>[0]
          | Parameters<typeof rpc>[0][];
        return LocalResponse.json(
          Array.isArray(payload)
            ? await Promise.all(payload.map(rpc))
            : await rpc(payload),
        );
      },
    });
    try {
      if (first) {
        const db = await worker.getD1Database("DB");
        for (const sql of [
          "CREATE TABLE native_application_original(singleton INTEGER PRIMARY KEY, original_digest TEXT NOT NULL, original_json TEXT NOT NULL)",
          "CREATE TABLE native_binding_guards(id TEXT PRIMARY KEY, valid INTEGER NOT NULL CHECK(valid=1))",
        ])
          await db.prepare(sql).run();
        for (const file of ["0001_setup.sql", "0002_first_song.sql"]) {
          const lines = (
            await readFile(
              "apps/community-wizard/infra/migrations/" + file,
              "utf8",
            )
          )
            .split(";")
            .map((s) => s.trim())
            .filter(Boolean);
          await db.batch(lines.map((s) => db.prepare(s)));
        }
        await initializeWeb2NativeOriginal(db, native);
        const now = Date.now();
        await db.batch([
          db
            .prepare("INSERT INTO community_accounts VALUES(?,?,?)")
            .bind("owner", hashText("fixture author"), now),
          db
            .prepare(
              "INSERT INTO credential_bindings VALUES(?,?,'moss',6343,?,?)",
            )
            .bind("binding", "owner", grant.ownerWallet, now),
          db
            .prepare("INSERT INTO community_sessions VALUES(?,?,?,?,?,?,?)")
            .bind(
              hashText(token),
              configuration.communityId,
              origin,
              "owner",
              "binding",
              csrf,
              now + 600000,
            ),
        ]);
      }
      const response = await worker.dispatchFetch(origin + "/api/capabilities");
      if (expected === "invalid" || expected === "draft") {
        assert.equal(
          response.status,
          expected === "invalid" ? 503 : 403,
          await response.clone().text(),
        );
        const { error } = (await response.json()) as { error: string };
        if (expected === "draft")
          assert.equal(error, "web2_publishing_activation_changed");
        results.push({ expected, status: response.status, checks, error });
        assert.equal(checks, 0);
        return;
      }
      assert.equal(response.status, 200, await response.clone().text());
      const result = (await response.json()) as {
        upload: boolean;
        publication: boolean;
        study: boolean;
        studyRuntime?: string;
        learningServiceMode?: string;
      };
      if (inputs.policy.body.privatePracticeTemplate) {
        assert.equal(result.study, true);
        assert.equal(result.studyRuntime, "private-v5");
        assert.equal(result.learningServiceMode, "internal");
        if (expected === "ready") {
          assert.equal(result.upload, true);
          const health = await worker.dispatchFetch(origin + "/health");
          assert.equal(health.status, 200, await health.clone().text());
          const value = (await health.json()) as {
            schema: string;
            danceOwnerContextExpiresAt: number;
          };
          assert.equal(value.schema, "pirate.community-application/1");
          assert.equal(
            value.danceOwnerContextExpiresAt,
            Number(practice.WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT),
          );
        }
      }
      const upload = await worker.dispatchFetch(origin + "/api/uploads", {
        method: "POST",
        body: "{}",
        headers: {
          origin,
          cookie: "__Host-community_session=" + token,
          "x-csrf-token": csrf,
          "content-type": "application/json",
          "idempotency-key": token,
        },
      });
      const reply = (await upload.json()) as { error: string };
      results.push({
        expected,
        status: response.status,
        checks,
        ...(template && expected === "ready" ? { practiceReady: true } : {}),
        upload: upload.status,
        error: reply.error,
      });
      assert.equal(
        result.publication,
        expected === "ready",
        JSON.stringify({ expected, checks, error: reply.error }),
      );
      if (expected === "ready") {
        assert(checks >= 2);
        assert.equal(upload.status, 400);
        assert.equal(reply.error, "invalid_fields");
      } else {
        assert.equal(
          upload.status,
          expected === "expired" ? 403 : 503,
          JSON.stringify(reply),
        );
        assert.equal(
          reply.error,
          expected === "expired"
            ? "owner_authorization_outside_window"
            : "release_service_unavailable",
        );
      }
    } finally {
      await worker.dispose();
      assert.deepEqual(unexpected, []);
    }
  }
  const profile = activation.body.managedProfileHash;
  await boot(active, profile, "ready", true);
  await boot(prior, JSON.parse(prior).body.managedProfileHash, "expired");
  await boot(active, hashText("changed profile"), "profile");
  const changed = structuredClone(activation);
  changed.body.draftDigest = hashText("another installation");
  await boot(canonical(changed), profile, "invalid");
  await boot(canonical(f.host.sign(changed.body)), profile, "draft");
  await boot(active, profile, "ready");
  return results;
}
