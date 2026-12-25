#!/usr/bin/env node
/** Disposable out-of-process Linux Web2 container runtime for offline
 * state-preserving upgrade verification. Reads signed launch/original/upgrade
 * artifacts from disk, persists Miniflare D1 and R2 under graph.stateRoots,
 * runs maintenance.bootstrap.mjs on every cold start, and serves real TLS
 * HTTPS via services/linux-community.ts. The operator's Study routes and speech
 * budget run in this process, over the host's real speech socket. Nothing here
 * keeps time, so a test sends each maintenance tick itself. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, realpath, rename } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { dirname, join } from "node:path";
import { Miniflare } from "miniflare";
import {
  nativeCanonical,
  nativeDigest,
} from "../../packages/community/native-business-binding.ts";
import {
  web2ApplicationReleaseBody,
  web2NativeOriginal,
  web2NativeUpgrade,
  type Web2NativeOriginal,
  type Web2NativeUpgrade,
} from "../../packages/community/web2-native-business-binding.ts";
import { hash, privateDirectory, syncDirectory } from "../../deploy/linux/backend-state.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  readPrivateText,
  verifyRecord,
  type SignedRecord,
} from "../../deploy/linux/installed-records.ts";
import {
  fetchCommunityDanceRendererSocket,
  verifyCommunityDanceRendererSocket,
} from "../../deploy/linux/community-dance-renderer-socket.ts";
import { communitySpeechSocket } from "../../deploy/linux/community-release-path.ts";
import { fetchCommunitySpeechSocket } from "../../deploy/linux/community-speech-socket.ts";
import { verifyInstalledRelease } from "../../deploy/linux/installed-release.ts";
import { assertStartAllowed } from "../../deploy/linux/maintenance-guard.ts";
import maintenanceBootstrap from "../../deploy/linux/maintenance.bootstrap.mjs";
import type { Web2LaunchConfiguration } from "../../deploy/linux/web2-launch.ts";
import {
  web2PrivatePracticeActivationBody,
  type Web2PrivatePracticeActivation,
} from "../../packages/community/web2-private-practice-activation.ts";
import {
  applyWeb2PrivatePracticeToGraph,
  buildWeb2PrivatePracticeFromPolicy,
} from "../../deploy/linux/web2-private-practice-release.ts";
import {
  readWeb2HostAdmission,
  type Web2InstallPlan,
} from "../../deploy/linux/web2-profile-authority.ts";
import linuxApplication, {
  type LinuxCommunityEnv,
} from "../../services/linux-community.ts";
import type { Env as OperatorEnv } from "../../services/runtime.ts";
import { studyOperatorRoute } from "../../services/study-operator.ts";
import type { StudyPrivateV5Env } from "../../services/study-v5-profile.ts";
import { speechRepairFixture } from "../karaoke-admission-repair1-fixture.ts";
import { MAINTENANCE_TICK_PATH } from "./disposable-web2-maintenance.ts";
import { withMediaRoom } from "./media-room.ts";

const args = process.argv.slice(2);
const launchFile =
  args.length === 2 && args[0] === "--launch" && args[1]?.startsWith("/")
    ? args[1]!
    : args.length === 1 && args[0]?.startsWith("/")
      ? args[0]!
      : (() => {
          throw new Error(
            "usage: disposable-web2-container.ts [--launch] <absolute-web2-launch.json>",
          );
        })();

const config = await readPrivateJSON<Web2LaunchConfiguration>(
  launchFile,
  16 * 1024 ** 2,
);
assert.equal(config.schema, "pirate.linux-web2-launch/1");
await assertStartAllowed(config.maintenanceDirectory);

const release = await verifyInstalledRelease(config.release, config.trust);
let graph = release.graph;
assert.equal(
  canonicalDigest(config.applicationRelease.body),
  canonicalDigest(web2ApplicationReleaseBody(release)),
  "application_release_identity_changed",
);

const configRoot = graph.stateRoots.configuration!;
const signedOriginal = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
  join(configRoot, "web2-original.json"),
);
let original: Web2NativeOriginal;
let upgradeRaw: string | undefined;
let activePlan: Web2InstallPlan;

if (config.upgradeDigest !== undefined) {
  assert(
    /^[a-f0-9]{64}$/.test(config.upgradeDigest),
    "web2_upgrade_digest_invalid",
  );
  const originalRecord = await readPrivateJSON<Web2NativeOriginal>(
    join(configRoot, "web2-original-native.json"),
  );
  const upgradeRecord = await readPrivateJSON<Web2NativeUpgrade>(
    join(configRoot, "web2-upgrade.json"),
  );
  const originalJson = nativeCanonical(originalRecord);
  upgradeRaw = nativeCanonical(upgradeRecord);
  const verified = await web2NativeUpgrade(upgradeRaw, originalJson);
  assert(
    verified.upgradeDigest === config.upgradeDigest &&
      canonicalDigest(verified.original.record) ===
        canonicalDigest(signedOriginal) &&
      canonicalDigest(verified.upgrade.release) ===
        canonicalDigest(config.applicationRelease) &&
      verified.upgrade.record.body.releaseArtifactDigest ===
        release.artifactDigest &&
      verified.upgrade.record.body.releaseSourceDigest ===
        release.sourceDigest &&
      canonicalDigest(verified.original.trust) ===
        canonicalDigest(config.trust),
    "web2_launch_upgrade_binding_changed",
  );
  original = verified.original;
  activePlan = verified.upgrade.record.body;
} else {
  original = {
    schema: "pirate.web2-native-application-original/1",
    record: signedOriginal,
    release: config.applicationRelease,
    trust: config.trust,
    durableScope: graph.durableScope,
  };
  await web2NativeOriginal(nativeCanonical(original));
  activePlan = verifyRecord(signedOriginal, config.trust);
}

const privatePracticeActivationFile = join(
  dirname(config.currentAdmissionFile),
  "web2-private-practice-activation.json",
);
let activePrivatePractice: Web2PrivatePracticeActivation | null = null;
try {
  const rawPrivatePractice = await readPrivateText(privatePracticeActivationFile);
  if (rawPrivatePractice.length > 0) {
    activePrivatePractice = web2PrivatePracticeActivationBody(
      verifyRecord(
        JSON.parse(rawPrivatePractice) as SignedRecord<unknown>,
        config.trust,
      ),
      original.record.body,
    );
  }
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
if (activePrivatePractice) {
  const produced = buildWeb2PrivatePracticeFromPolicy(
    activePlan.draft.deployment,
    graph.durableScope,
    activePrivatePractice.privatePractice,
  );
  graph = applyWeb2PrivatePracticeToGraph(graph, produced).graph;
  if (activePrivatePractice.danceOwnerContextExpiresAtSeconds !== undefined) {
    graph = {
      ...graph,
      applicationBindings: [
        ...graph.applicationBindings,
        {
          name: "WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT",
          text: String(activePrivatePractice.danceOwnerContextExpiresAtSeconds),
        },
      ],
    };
  }
}

await readWeb2HostAdmission({
  path: config.currentAdmissionFile,
  trust: config.trust,
  now: Date.now,
  installationId: activePlan.installationId,
  draft: activePlan.draft,
  releaseArtifactDigest: release.artifactDigest,
  targetDigest: activePlan.targetDigest,
  hostFingerprint: activePlan.hostFingerprint,
  minimumGeneration: Math.max(config.minimumGeneration, activePlan.generation),
  planId: activePlan.planId,
});

assert.equal(
  await realpath(graph.migrationPlanFile),
  graph.migrationPlanFile,
  "migration_plan_symlink_refused",
);
const migrationBytes = await readFile(graph.migrationPlanFile);
assert.equal(
  hash(migrationBytes),
  release.files["migration-plan.json"],
  "migration_plan_digest_mismatch",
);
const migrationPlanJson = migrationBytes.toString("utf8");
if (upgradeRaw) {
  const parsedMigration = JSON.parse(migrationPlanJson) as {
    releaseSha256?: string;
  };
  const parsedUpgrade = JSON.parse(upgradeRaw) as Web2NativeUpgrade;
  assert.equal(
    parsedMigration.releaseSha256,
    parsedUpgrade.releaseSha256,
    "web2_launch_upgrade_release_mismatch",
  );
}

for (const root of Object.values(graph.stateRoots)) {
  await privateDirectory(root);
}

// The real launcher refuses to start unless the host already serves the private
// Dance renderer this release's actor depends on.
if (
  graph.actors.some((actor) =>
    actor.bindings.some((b) => b.service === "community-dance-renderer"),
  )
) {
  const rendererSocket = await verifyCommunityDanceRendererSocket(
    graph.readbackKeyFile,
  );
  const health = await fetchCommunityDanceRendererSocket(
    rendererSocket,
    new Request("https://community-dance-renderer.internal/health"),
    5_000,
  );
  assert(health.ok, "community_dance_renderer_unhealthy");
}

// Bind the HTTPS listener before Miniflare + D1 initialization so the loopback
// port stays reserved across slow cold boots; return 503 until initialized, then
// switch to the live request handler synchronously.
const [tlsKey, tlsCert] = await Promise.all([
  readFile(graph.tls.keyFile),
  readFile(graph.tls.certificateFile),
]);
const colon = graph.listenAddress.lastIndexOf(":");
assert(colon > 0, "listen_address_invalid");
const listenHost = graph.listenAddress.slice(0, colon);
const listenPort = Number(graph.listenAddress.slice(colon + 1));
let readyHandler: ((req: IncomingMessage, res: ServerResponse) => void) | undefined;
const server = createHttpsServer({ key: tlsKey, cert: tlsCert }, (req, res) => {
  if (!readyHandler) {
    res.statusCode = 503;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: "disposable_container_initializing" }));
    return;
  }
  readyHandler(req, res);
});
await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(listenPort, listenHost, () => {
    server.removeListener("error", reject);
    resolve();
  });
});

const mf = new Miniflare({
  modules: true,
  script: "export default { fetch() { return new Response('ok'); } }",
  compatibilityDate: "2026-08-06",
  d1Databases: { DB: `database-${graph.durableScope}` },
  r2Buckets: { MEDIA: `objects-${graph.durableScope}` },
  d1Persist: graph.stateRoots.database,
  r2Persist: graph.stateRoots.objects,
});

const db = await mf.getD1Database("DB");
const media = (await mf.getR2Bucket("MEDIA")) as unknown as R2Bucket;

const originalJson = nativeCanonical(original);
const initResponse = await maintenanceBootstrap.fetch(
  new Request("http://maintenance.internal/initialize", { method: "POST" }),
  {
    DB: db,
    MEDIA: media,
    MIGRATION_PLAN_JSON: migrationPlanJson,
    NATIVE_APPLICATION_ORIGINAL_JSON: originalJson,
    ...(upgradeRaw ? { NATIVE_APPLICATION_UPGRADE_JSON: upgradeRaw } : {}),
  },
);
if (initResponse.status !== 200) {
  const body = await initResponse.text();
  await mf.dispose();
  throw new Error(
    `disposable_container_bootstrap_failed:${initResponse.status}:${body}`,
  );
}
const initReply = (await initResponse.json()) as {
  initialized?: boolean;
  upgraded?: boolean;
  generation?: number;
  upgradeDigest?: string;
  releaseSha256?: string;
};
assert.equal(initReply.initialized, true, "actual_web2_startup_required");
if (config.upgradeDigest !== undefined) {
  assert(
    initReply.upgraded === true &&
      initReply.upgradeDigest === config.upgradeDigest &&
      initReply.generation === activePlan.generation,
    "web2_upgrade_initialize_receipt_mismatch",
  );
}
if (graph.stateRoots.readiness) {
  const receiptPath = join(
    graph.stateRoots.readiness,
    "web2-initialize-receipt.json",
  );
  const receiptTmp = join(
    graph.stateRoots.readiness,
    `.web2-init-${process.pid}-${randomBytes(8).toString("hex")}.tmp`,
  );
  const receiptHandle = await open(
    receiptTmp,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await receiptHandle.writeFile(
      JSON.stringify({
        schema: "pirate.web2-initialize-receipt/1",
        installationId: activePlan.installationId,
        durableScope: graph.durableScope,
        generation: activePlan.generation,
        planDigest: canonicalDigest(activePlan),
        artifactDigest: release.artifactDigest,
        releaseSha256: initReply.releaseSha256,
        originalDigest: nativeDigest(original),
        upgradeDigest: config.upgradeDigest ?? null,
        reply: initReply,
      }) + "\n",
    );
    await receiptHandle.sync();
  } finally {
    await receiptHandle.close();
  }
  await rename(receiptTmp, receiptPath);
  await syncDirectory(dirname(receiptPath));
}

const appBindings: Record<string, string> = {};
// No actor process runs here. Each actor binding exists, so the application
// selects its activity, and refuses any request that would reach the actor.
const actorBindings: Record<string, unknown> = {};
const absentActor = {
  fetch: async () =>
    Response.json({ error: "disposable_actor_absent" }, { status: 503 }),
};
for (const entry of graph.applicationBindings) {
  if (entry.text !== undefined) {
    appBindings[entry.name] = entry.text;
  } else if (entry.file !== undefined) {
    appBindings[entry.name] = await readPrivateText(entry.file);
  } else if (entry.service !== undefined) {
    actorBindings[entry.name] = absentActor;
  } else if (entry.durable !== undefined) {
    actorBindings[entry.name] = {
      idFromName: (name: string) => name,
      get: () => absentActor,
      getByName: () => absentActor,
    };
  }
}
for (const secret of graph.secretBindings) {
  appBindings[secret.name] = (await readPrivateText(secret.path)).trim();
}

// The operator, as its own actor would be bound: the same speech budget and
// Study routes, with the only way to a provider being the host's speech socket.
const operator = graph.actors.find((actor) =>
  actor.bindings.some((b) => b.service === "community-speech"),
);
let synchronizeOperatorClock = () => {};
if (operator && appBindings.SPEECH_ADMISSION_CONFIG) {
  const operatorBindings: Record<string, string> = {};
  for (const entry of operator.bindings) {
    if (entry.text !== undefined) operatorBindings[entry.name] = entry.text;
    else if (entry.file !== undefined)
      operatorBindings[entry.name] = (await readPrivateText(entry.file)).trim();
  }
  const speech = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) =>
      fetchCommunitySpeechSocket(
        communitySpeechSocket(graph.readbackKeyFile),
        new Request(input, init),
      ),
  };
  const budget = speechRepairFixture(
    JSON.parse(appBindings.SPEECH_ADMISSION_CONFIG),
  );
  synchronizeOperatorClock = () =>
    budget.advance(Math.floor(Date.now() / 1000) - budget.store.now());
  const operatorEnv = {
    ...operatorBindings,
    ...budget.env,
    COMMUNITY_SPEECH_SERVICE: speech,
  } as unknown as OperatorEnv & StudyPrivateV5Env;
  Object.assign(actorBindings, {
    COMMUNITY_SPEECH_SERVICE: speech,
    SPEECH_BUDGET: budget.env.SPEECH_BUDGET,
    KARAOKE_OPERATOR: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) =>
        (await studyOperatorRoute(
          new Request(input, init),
          operatorEnv,
          budget.store,
        )) ?? absentActor.fetch(),
    },
  });
}

let managedReleaseService: { fetch: () => Promise<Response> } | undefined;
if (appBindings.WEB2_PUBLISHING_ACTIVATION_JSON) {
  const parsedActivation = JSON.parse(
    appBindings.WEB2_PUBLISHING_ACTIVATION_JSON,
  ) as {
    body?: {
      managedProfileHash?: string;
      attachment?: {
        selection?: {
          selectionDigest?: string;
          admissionReference?: string;
          grant?: { sha256?: string };
        };
      };
    };
  };
  const body = parsedActivation.body;
  if (body?.managedProfileHash) {
    appBindings.MANAGED_PROFILE_HASH = body.managedProfileHash;
    managedReleaseService = {
      fetch: async () =>
        Response.json({
          profileHash: body.managedProfileHash,
          ownerRelease: {
            configured: true,
            grantSha256: body.attachment?.selection?.grant?.sha256,
            selectionDigest: body.attachment?.selection?.selectionDigest,
            admissionReference: body.attachment?.selection?.admissionReference,
          },
        }),
    };
  }
}

const env: LinuxCommunityEnv = {
  DB: db,
  MEDIA: media,
  JOBS: {
    send: async () => {},
  },
  ASSETS: {
    fetch: async () =>
      new Response("<!doctype html><html><body>disposable-web2</body></html>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
  },
  // The launcher gives the site this folder to read. Here too: no file is 404.
  UPGRADE_HOLD: {
    fetch: async (url: string) => {
      const file = join(configRoot, new URL(url).pathname.slice(1));
      try {
        return new Response(await readFile(file, "utf8"));
      } catch (error) {
        return new Response(null, { status: (error as NodeJS.ErrnoException).code === "ENOENT" ? 404 : 500 });
      }
    },
  },
  COMMUNITY_PIN_SERVICE: {
    fetch: withMediaRoom(async () =>
      Response.json({
        state: "ok",
        pinCount: 1,
        responseSha256: "0x" + "0".repeat(64),
      })),
  },
  ...(managedReleaseService
    ? { MANAGED_RELEASE_SERVICE: managedReleaseService }
    : {}),
  COMMUNITY_DEPLOYMENT_PROFILE_JSON: graph.directoryRuntimeBinding,
  NATIVE_APPLICATION_ORIGINAL_JSON: originalJson,
  ...(upgradeRaw ? { NATIVE_APPLICATION_UPGRADE_JSON: upgradeRaw } : {}),
  ...appBindings,
  ...actorBindings,
} as unknown as LinuxCommunityEnv;

readyHandler = (req, res) => {
  void (async () => {
    try {
      const host = req.headers.host ?? new URL(activePlan.draft.origin).host;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
      const method = req.method ?? "GET";
      const hasBody =
        method !== "GET" && method !== "HEAD" && chunks.length > 0;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else {
          headers.set(k, v);
        }
      }
      const webReq = new Request(`https://${host}${req.url ?? "/"}`, {
        method,
        headers,
        ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
      });
      synchronizeOperatorClock();
      if (req.url === "/api/capabilities")
        console.log(`capabilities asked with setup nonce: ${headers.get("x-pirate-setup-nonce") ?? "none"}`);
      if (method === "POST" && req.url === MAINTENANCE_TICK_PATH) {
        await linuxApplication.scheduled(
          { scheduledTime: Date.now(), cron: "", noRetry() {} },
          env,
        );
        res.statusCode = 204;
        res.end();
        return;
      }
      // Simulate the predecessor's two blocked song routes at the TLS boundary.
      if (!upgradeRaw && ["/api/feed", "/api/public/community", "/.well-known/pirate-community.json"].includes(req.url ?? "")) {
        const fault = await readFile(join(dirname(configRoot), "old-feed-error"), "utf8").catch(() => "");
        if (fault && req.url !== "/.well-known/pirate-community.json") {
          res.writeHead(503).end(JSON.stringify({ error: fault === "wrong-site" ? "public_ipfs_unavailable" : fault }));
          return;
        }
        if (fault === "wrong-site") { res.writeHead(200).end("{}"); return; }
      }
      const webRes = await linuxApplication.fetch(webReq, env);
      res.statusCode = webRes.status;
      const setCookies =
        typeof webRes.headers.getSetCookie === "function"
          ? webRes.headers.getSetCookie()
          : [];
      for (const [k, v] of webRes.headers.entries()) {
        if (k.toLowerCase() === "set-cookie") continue;
        res.setHeader(k, v);
      }
      if (setCookies.length > 0) {
        res.setHeader("set-cookie", setCookies);
      }
      const out = Buffer.from(await webRes.arrayBuffer());
      res.end(out);
    } catch (error) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  })();
};

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
  });
  await mf.dispose();
  process.exit(0);
};
// Take exclusive ownership of SIGTERM/SIGINT (replacing Miniflare's default
// signal-exit re-raise hook) so Docker stop --time 30 flushes D1/R2 and exits 0.
process.removeAllListeners("SIGTERM");
process.removeAllListeners("SIGINT");
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
