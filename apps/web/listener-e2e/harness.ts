// Local Kubo subdomain gateway + distinct-origin HTTPS communityFetch harness.
// Runs real built dist/live assets, real communityFetch/D1/R2, real TLS and an
// offline pinned Kubo daemon; no public network, real MOSS or provider writes.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { importer } from "ipfs-unixfs-importer";
import { fixedSize } from "ipfs-unixfs-importer/chunker";
import { balanced } from "ipfs-unixfs-importer/layout";
import type { CID } from "multiformats/cid";
import { encodeFunctionData, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  communityFetch,
  type CommunityDependencies,
  type CommunityEnv,
} from "../../../services/community-application.ts";
import { canonical, CommunityError, hashJson } from "../../../packages/community/common.ts";
import { validateConfig } from "../../../packages/community/config-manifest.ts";
import { createLyrics } from "../../../packages/community/lyric-manifest.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../../../packages/community/owner-policy.ts";
import { ABSENT_REGISTRATION } from "../../../packages/community/post-manifest.ts";
import { postsAbi } from "../../../packages/community/post-chain.ts";
import { firstSong } from "../../../services/first-song-profile.ts";
import { verifyLoginOffline } from "../../../harness/login-verifier.ts";
import { communityRuntime } from "../../../test/community-runtime.ts";
import { publisher } from "../../../test/fixtures/release-admission.ts";
import { jpeg } from "../../../test/fixtures/community-image.ts";
import { releasePostsFixture } from "../../../test/fixtures/release-posts.ts";
import { buildListenerRelease } from "../scripts/build-listener.ts";

export const KUBO_IMAGE =
  "ipfs/kubo@sha256:b293923d66e490e70ced64df42ea7a6cf7eac2740e3fb29101df18070fa7be48";

function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = resolve(webRoot, "../..");
const liveDistDir = join(webRoot, "dist/live");

const mimeTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".ttf": "font/ttf",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

export interface ObservedRequest {
  readonly method: string;
  readonly pathname: string;
  readonly search: string;
  readonly origin: string | null;
  readonly hasCookie: boolean;
  readonly range: string | null;
  readonly status: number;
  readonly acao: string | null;
  readonly acac: string | null;
  readonly contentRange: string | null;
}

class MemoryBlockstore {
  async put(cid: CID, _bytes: Uint8Array) {
    return cid;
  }
}

async function computeFileCid(bytes: Uint8Array): Promise<string> {
  let root: CID | undefined;
  for await (const entry of importer([{ content: bytes }], new MemoryBlockstore(), {
    cidVersion: 1,
    rawLeaves: true,
    chunker: fixedSize({ chunkSize: 262144 }),
    layout: balanced(),
  })) {
    root = entry.cid;
  }
  if (!root) throw new Error("failed_to_compute_cid");
  return root.toString();
}

const sha256Hex = (bytes: Uint8Array): Hex =>
  ("0x" + createHash("sha256").update(bytes).digest("hex")) as Hex;

function docker(...args: string[]) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function stopListenerKubo(containerName?: string) {
  if (!containerName) return;
  try {
    docker("rm", "-f", "-v", containerName);
  } catch {
    /* container not present */
  }
}

async function startListenerKubo(
  containerName: string,
  gatewayPort: number,
  apiPort: number,
  carDir: string,
  rootCid: string,
  tempDir: string,
) {
  const initScript = join(tempDir, "kubo-listener-init.sh");
  await writeFile(
    initScript,
    [
      "#!/bin/sh",
      "set -e",
      "ipfs config --json AutoConf.Enabled false",
      "ipfs config --json Bootstrap '[]'",
      "ipfs config --json DNS.Resolvers '{}'",
      "ipfs config --json Routing.DelegatedRouters '[]'",
      "ipfs config --json Ipns.DelegatedPublishers '[]'",
      `ipfs config Addresses.Gateway /ip4/127.0.0.1/tcp/${gatewayPort}`,
      `ipfs config Addresses.API /ip4/127.0.0.1/tcp/${apiPort}`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );

  docker(
    "run",
    "--pull=never",
    "-d",
    "--name",
    containerName,
    "--network",
    "host",
    "-v",
    `${carDir}:/import:ro`,
    "-v",
    `${initScript}:/container-init.d/001-offline.sh:ro`,
    KUBO_IMAGE,
    "daemon",
    "--offline",
  );

  const deadline = Date.now() + 60_000;
  for (;;) {
    const logs = spawnSync("docker", ["logs", containerName], {
      encoding: "utf8",
    });
    const combined = `${logs.stdout}${logs.stderr}`;
    if (combined.includes("Daemon is ready")) break;
    if (Date.now() > deadline) {
      throw new Error(`listener kubo failed to start: ${combined}`);
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  const imported = docker(
    "exec",
    containerName,
    "ipfs",
    "dag",
    "import",
    "--pin-roots",
    "/import/site.car",
  );
  if (!imported.includes(rootCid)) {
    throw new Error(`kubo dag import did not pin ${rootCid}: ${imported}`);
  }

  for (;;) {
    const probe = await fetch(
      `http://127.0.0.1:${gatewayPort}/ipfs/${rootCid}/index.html`,
      { redirect: "manual" },
    ).catch(() => undefined);
    if (probe && probe.status < 500) break;
    if (Date.now() > deadline) throw new Error("listener kubo gateway did not answer");
    await new Promise((r) => setTimeout(r, 300));
  }
}

export async function startListenerQualificationHarness() {
  const tempDir = await mkdtemp(join(tmpdir(), "pirate-ens-listener-e2e-"));
  const runtime = await communityRuntime({ profiles: true });
  let requests: ObservedRequest[] = [];
  let server: https.Server | undefined;
  let kuboContainer: string | undefined;

  try {
    // Generate ephemeral TLS cert for https://127.0.0.1:<port> and 12s CBR MP3.
    const keyPath = join(tempDir, "tls.key");
    const certPath = join(tempDir, "tls.crt");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const audioPath = join(tempDir, "fixture-song.mp3");
    execFileSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=12",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "128k",
        "-y",
        audioPath,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const audioBytes = new Uint8Array(await readFile(audioPath));

    const tlsKey = await readFile(keyPath);
    const tlsCert = await readFile(certPath);

    let feedOutage = false;
    let songPublished = false;
    let pictures = false;
    const pictureBytes = Uint8Array.from(Buffer.from(jpeg, "base64"));
    let mirrorCid = "";
    const ipfsByCid = new Map<string, Uint8Array>();
    const postId = ("0x" + "7".repeat(64)) as Hex;

    const authorWallet = privateKeyToAccount(`0x${"32".repeat(32)}`);

    const deploymentDoc = JSON.parse(
      await readFile(
        join(repoRoot, "docs/deployments/first-song-managed-20261105.configuration.json"),
        "utf8",
      ),
    );

    let canonicalOrigin = "";
    let envRef!: CommunityEnv;
    let portsRef!: CommunityDependencies;
    let postsFixture!: ReturnType<typeof releasePostsFixture>;
    let configRef!: ReturnType<typeof validateConfig>;

    const serveStaticAsset = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      let rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
      if (rel.includes("..") || rel.includes("\\")) {
        return new Response("Not found", { status: 404 });
      }
      let target = join(liveDistDir, rel);
      let bytes: Buffer;
      try {
        bytes = await readFile(target);
      } catch {
        target = join(liveDistDir, "index.html");
        bytes = await readFile(target);
        rel = "index.html";
      }
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          "content-type": mimeTypes[extname(rel)] ?? "application/octet-stream",
        },
      });
    };

    // Stand-in: the community's own pictures come only from a signed installed
    // record, which this harness lacks. web2-community-images.test.ts checks the
    // real routes. Song artwork below runs through the real handler.
    const withPictures = async (url: URL, response: Response) => {
      if (!pictures) return response;
      const paths = ["/api/public/community/avatar.jpg", "/api/public/community/cover.jpg"];
      if (paths.includes(url.pathname) && !url.search)
        return new Response(pictureBytes, {
          headers: { "content-type": "image/jpeg", "access-control-allow-origin": "*" },
        });
      if (url.pathname !== "/api/public/community" || !response.ok) return response;
      return Response.json(
        { ...((await response.json()) as object), avatarUrl: paths[0], coverUrl: paths[1] },
        { headers: { "access-control-allow-origin": "*" } },
      );
    };

    server = https.createServer({ key: tlsKey, cert: tlsCert }, (req, res) => {
      // A handler can finish after the next browser phase has begun.
      // Keep its response with the phase that received the request.
      const phaseRequests = requests;
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = chunks.length ? Buffer.concat(chunks) : undefined;
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) headers.set(key, value.join(", "));
          else headers.set(key, value);
        }
        const fullUrl = new URL(req.url ?? "/", canonicalOrigin);
        const fetchReq = new Request(fullUrl, {
          method: req.method ?? "GET",
          headers,
          body:
            req.method === "GET" || req.method === "HEAD" ? undefined : body,
        });
        const response = await withPictures(fullUrl, await communityFetch(fetchReq, envRef, portsRef));
        phaseRequests.push({
          method: req.method ?? "GET",
          pathname: fullUrl.pathname,
          search: fullUrl.search,
          origin: req.headers.origin ?? null,
          hasCookie: Boolean(req.headers.cookie),
          range: req.headers.range ?? null,
          status: response.status,
          acao: response.headers.get("access-control-allow-origin"),
          acac: response.headers.get("access-control-allow-credentials"),
          contentRange: response.headers.get("content-range"),
        });

        const outHeaders: Record<string, string | string[]> = {};
        response.headers.forEach((value, key) => {
          outHeaders[key] = value;
        });
        const setCookies = response.headers.getSetCookie?.() ?? [];
        if (setCookies.length) outHeaders["set-cookie"] = setCookies;
        res.writeHead(response.status, outHeaders);
        const responseBody =
          req.method === "HEAD"
            ? Buffer.alloc(0)
            : Buffer.from(await response.arrayBuffer());
        res.end(responseBody);
      })().catch((err) => {
        res.statusCode = 500;
        res.end(String(err));
      });
    });

    await new Promise<void>((resolveListen) => {
      server!.listen(0, "127.0.0.1", () => resolveListen());
    });
    const port = (server.address() as AddressInfo).port;
    canonicalOrigin = `https://127.0.0.1:${port}`;

    configRef = validateConfig({
      ...deploymentDoc.configuration,
      publisher: publisher.address.toLowerCase(),
      app: {
        ...deploymentDoc.configuration.app,
        origin: canonicalOrigin,
      },
      feed: {
        ...deploymentDoc.configuration.feed,
        endpoint: `${canonicalOrigin}/api/feed`,
      },
      policies: {
        ...deploymentDoc.configuration.policies,
        admission: {
          version: UNREGISTERED_OWNER_POLICY_VERSION,
          sha256: UNREGISTERED_OWNER_POLICY_HASH,
        },
      },
    });
    postsFixture = releasePostsFixture(publisher, configRef);

    const deployment = {
      ...firstSong,
      origin: canonicalOrigin,
      name: "Launch Jazz Club",
    };

    const listenerOutDir = join(tempDir, "listener-build");
    const built = await buildListenerRelease({
      canonicalOrigin,
      expectedCommunityId: configRef.communityId,
      outDir: listenerOutDir,
      siteTitle: "Launch Jazz Club · Pirate",
    });
    mirrorCid = built.carRecord.rootCid;

    envRef = {
      DB: runtime.db,
      MEDIA: runtime.media,
      JOBS: {
        send: async () => {
          throw new Error("unexpected_job_dispatch");
        },
      },
      ASSETS: { fetch: serveStaticAsset },
      COMMUNITY_NAME: deployment.name,
      PLAN_ID: deployment.planId,
      APPLICATION_PROFILE_HASH: `0x${"a".repeat(64)}`,
      CREATOR_PROFILE_HASH: `0x${"b".repeat(64)}`,
      COMMUNITY_MIRRORS_JSON: JSON.stringify([mirrorCid]),
    } as unknown as CommunityEnv;

    const baseClient = postsFixture.client;
    const outageAwareClient = new Proxy(baseClient, {
      get(target, prop, receiver) {
        if ((prop === "getBlockNumber" || prop === "getLogs") && feedOutage) {
          return async () => {
            throw new CommunityError("public_index_catching_up", 503);
          };
        }
        if (prop === "getBlockNumber") {
          return async () => (songPublished ? 101n : 99n);
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const ipfsTransport = async (request: Request): Promise<Response> => {
      const match = /\/ipfs\/([^/?#]+)$/.exec(new URL(request.url).pathname);
      const bytes = match ? ipfsByCid.get(match[1]!) : undefined;
      if (!bytes) return new Response("not found", { status: 404 });
      return new Response(new Uint8Array(bytes), { status: 200 });
    };

    portsRef = {
      deployment,
      configuration: async () => configRef,
      publicReads: {
        client: outageAwareClient,
        profile: postsFixture.profile,
        transport: ipfsTransport,
        artwork: {
          posts: async () => new Set(pictures ? [postId] : []),
          read: async () =>
            pictures
              ? { bytes: pictureBytes, contentType: "image/jpeg" as const, digest: sha256Hex(pictureBytes) }
              : undefined,
        },
      },
      verifyLogin: verifyLoginOffline,
      creatorHealth: async () => false,
    };

    // Create authenticated author account + public profile ("Club Musician").
    const callCanonical = (path: string, init: RequestInit = {}) =>
      communityFetch(new Request(canonicalOrigin + path, init), envRef, portsRef);
    const challengeRes = await callCanonical("/api/auth/challenge", {
      method: "POST",
      headers: {
        origin: canonicalOrigin,
        "content-type": "application/json",
      },
      body: JSON.stringify({ address: authorWallet.address }),
    });
    const challenge = (await challengeRes.json()) as {
      id: string;
      message: string;
    };
    const verifyRes = await callCanonical("/api/auth/verify", {
      method: "POST",
      headers: {
        origin: canonicalOrigin,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: challenge.id,
        signature: await authorWallet.signMessage({
          message: challenge.message,
        }),
      }),
    });
    if (verifyRes.status !== 200) {
      throw new Error(`fixture login verify failed: ${verifyRes.status}`);
    }
    const verifiedBody = (await verifyRes.json()) as { csrf: string };
    const setCookieHeader = verifyRes.headers.get("set-cookie")!;
    const cookiePair = setCookieHeader.split(";")[0]!;
    const [cookieName, cookieValue] = cookiePair.split("=") as [string, string];

    const ownerProfileRes = await callCanonical("/api/profile/owner", {
      headers: { cookie: cookiePair },
    });
    const ownerProfile = (await ownerProfileRes.json()) as {
      profile: { authorId: Hex };
    };
    const authorId = ownerProfile.profile.authorId;
    const authorDisplayName = "Club Musician";

    const putProfileRes = await callCanonical("/api/profile/owner", {
      method: "PUT",
      headers: {
        origin: canonicalOrigin,
        cookie: cookiePair,
        "x-csrf-token": verifiedBody.csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        mutationId: "11111111-1111-4111-8111-111111111111",
        expectedRevision: 0,
        displayName: authorDisplayName,
        bio: "Fixture launch musician",
        avatarRef: null,
        coverRef: null,
      }),
    });
    if (putProfileRes.status !== 200) {
      throw new Error(`fixture profile save failed: ${putProfileRes.status}`);
    }

    // Start per-run offline Kubo subdomain gateway pinned to the built listener CAR.
    kuboContainer = `pirate-ens-listener-kubo-${randomUUID().slice(0, 12)}`;
    const gatewayPort = await allocateLoopbackPort();
    const apiPort = await allocateLoopbackPort();
    await startListenerKubo(
      kuboContainer,
      gatewayPort,
      apiPort,
      built.carDir,
      mirrorCid,
      tempDir,
    );
    const mirrorOrigin = `http://${mirrorCid}.ipfs.localhost:${gatewayPort}`;

    const songTitle = "Midnight Brass Rehearsal";

    let publishedResult:
      | {
          postId: Hex;
          songTitle: string;
          audioBytesLength: number;
          audioCid: string;
          manifestCid: string;
        }
      | undefined;

    const publishFixtureSong = async () => {
      if (publishedResult) return publishedResult;
      const audioCid = await computeFileCid(audioBytes);
      ipfsByCid.set(audioCid, audioBytes);

      const lyrics = createLyrics(
        {
          chainId: 6343,
          postsContract: configRef.postsContract,
          communityId: configRef.communityId,
          postId,
        },
        "Midnight brass across the floor\nPlay that chorus one time more",
        "en",
      );
      const lyricsBytes = new TextEncoder().encode(canonical(lyrics));
      const lyricsCid = await computeFileCid(lyricsBytes);
      ipfsByCid.set(lyricsCid, lyricsBytes);

      const manifest = {
        schema: "pirate.community-post/3" as const,
        chainId: 6343 as const,
        postsContract: configRef.postsContract,
        communityId: configRef.communityId,
        postId,
        revision: 1,
        configurationRevision: configRef.configurationRevision,
        authorId,
        kind: "song" as const,
        title: songTitle,
        language: "en",
        rating: "general" as const,
        publishedAt: Math.floor(Date.now() / 1000),
        media: [
          {
            role: "audio" as const,
            uri: `ipfs://${audioCid}`,
            sha256: sha256Hex(audioBytes),
            byteLength: audioBytes.byteLength,
            mediaType: "audio/mpeg",
          },
          {
            role: "lyrics" as const,
            uri: `ipfs://${lyricsCid}`,
            sha256: hashJson(lyrics),
            byteLength: lyricsBytes.byteLength,
            mediaType: "application/json",
          },
        ],
        registration: { ...ABSENT_REGISTRATION },
        admission: {
          policyVersion: UNREGISTERED_OWNER_POLICY_VERSION,
          policySha256: UNREGISTERED_OWNER_POLICY_HASH,
          decision: "publish" as const,
          rating: "general" as const,
          coverDisplayed: false,
          evidenceSha256: sha256Hex(audioBytes),
          declarationSource: "operator_declared" as const,
          automatedContent: "deferred" as const,
        },
      };
      const manifestBytes = new TextEncoder().encode(canonical(manifest));
      const manifestCid = await computeFileCid(manifestBytes);
      ipfsByCid.set(manifestCid, manifestBytes);

      const callData = encodeFunctionData({
        abi: postsAbi,
        functionName: "publishRevision",
        args: [
          configRef.communityId,
          postId,
          0n,
          BigInt(configRef.configurationRevision),
          authorId,
          0,
          hashJson(manifest),
          `ipfs://${manifestCid}`,
        ],
      });
      const signedTx = await publisher.signTransaction({
        chainId: 6343,
        to: configRef.postsContract,
        nonce: 3,
        gas: 300000n,
        maxFeePerGas: 1000000n,
        maxPriorityFeePerGas: 1000000n,
        data: callData,
      });
      await postsFixture.client.sendRawTransaction({
        serializedTransaction: signedTx,
      });
      postsFixture.mine();
      songPublished = true;
      publishedResult = {
        postId,
        songTitle,
        audioBytesLength: audioBytes.byteLength,
        audioCid,
        manifestCid,
      };
      return publishedResult;
    };

    return {
      canonicalOrigin,
      mirrorOrigin,
      rootCid: mirrorCid,
      carSha256: built.carRecord.carSha256,
      initialJsGzipBytes: built.budget.totalGzipBytes,
      communityId: configRef.communityId,
      communityName: deployment.name,
      authorId,
      authorDisplayName,
      postId,
      songTitle,
      sessionCookie: { name: cookieName, value: cookieValue },
      get requests() {
        return requests;
      },
      setFeedOutage(down: boolean) {
        feedOutage = down;
      },
      setPictures(shown: boolean) {
        pictures = shown;
      },
      publishFixtureSong,
      clearRequests() {
        requests = [];
      },
      async dispose() {
        stopListenerKubo(kuboContainer);
        await new Promise<void>((resolveClose) => {
          if (!server) return resolveClose();
          server.close(() => resolveClose());
          server.closeAllConnections();
        });
        await runtime.dispose();
        await rm(tempDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    stopListenerKubo(kuboContainer);
    server?.close();
    server?.closeAllConnections();
    await runtime.dispose();
    await rm(tempDir, { recursive: true, force: true });
    throw error;
  }
}
