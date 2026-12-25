// Actual disposable RPC/contracts. Only public test keys are used.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  keccak256,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { pendingSends } from "./anvil-confirmation.ts";
import { startHostedAnvil, type AnvilChildRecord } from "./hosted-anvil.ts";
import { canonical, hashText } from "../../packages/community/common.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import { directoryInstanceId } from "../../packages/community/shared-identity.ts";
import {
  directoryV3Abi,
  directoryV3Build,
  validateWeb2Profile,
  web2ProfileDocument,
} from "../../packages/community/web2-directory.ts";
import {
  bindWeb2RegistrationTransaction,
  observeWeb2Registration,
  prepareWeb2Registration,
} from "../../packages/community/web2-registration-chain.ts";
import { validateWeb2Configuration } from "../../packages/community/web2-config-manifest.ts";
import type { RecognitionProfile } from "../../packages/recognition/intent.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../../packages/community/owner-policy.ts";

export const web2Owner = privateKeyToAccount(`0x${"51".repeat(32)}`),
  web2Other = privateKeyToAccount(`0x${"52".repeat(32)}`),
  web2Controller = privateKeyToAccount(`0x${"41".repeat(32)}`),
  web2Publisher = privateKeyToAccount(`0x${"11".repeat(32)}`);
export const web2Admin = privateKeyToAccount(`0x${"61".repeat(32)}`);

export async function web2SongChain(recognition: RecognitionProfile, options: {contractController?:boolean;evidenceDirectory?:string;historyLimit?:number} = {}) {
  // Long-running installed demos must retain the original configuration states.
  // This bound applies only to the disposable node, never a community server.
  if (options.historyLimit !== undefined) {
    assert.ok(Number.isSafeInteger(options.historyLimit) && options.historyLimit >= 1024 && options.historyLimit <= 20000,
      "fixture history limit must be between 1024 and 20000 states");
  }
  const evidenceDirectory=options.evidenceDirectory ?? ".local/web2-owner-signing-implementation/completion/first-song";
  const startedAt = new Date().toISOString(),
    timestamp = Math.floor(Date.now() / 1000) - 300;
  async function recordChild(child: AnvilChildRecord) {
    await mkdir(evidenceDirectory, { recursive: true });
    await writeFile(
      `${evidenceDirectory}/anvil-${child.pid}-${child.port}-${startedAt.replace(/[^0-9]/g,"")}.json`,
      JSON.stringify(
        {
          pid: child.pid,
          startedAt,
          port: child.port,
          exitCode: child.exitCode,
          signal: child.signal,
          stderr: child.stderr,
        },
        null,
        2,
      ),
    );
  }
  const anvil = await startHostedAnvil({
    chainId: 6343,
    initialTimestamp: timestamp,
    stopGraceMs: 2000,
    // No --silent: the bound port is read from Anvil's listening line.
    args: [
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--chain-id",
      "6343",
      "--timestamp",
      String(timestamp),
      "--block-base-fee-per-gas",
      "1000000",
      "--gas-price",
      "1000000",
      "--disable-min-priority-fee",
      ...(options.historyLimit === undefined ? [] : ["--prune-history", String(options.historyLimit)]),
    ],
  }).catch(async (error) => {
    if (error?.anvilChild) await recordChild(error.anvilChild);
    throw error;
  });
  const { port } = anvil;
  const network = defineChain({
      id: 6343,
      name: "Disposable Web2 integration",
      nativeCurrency: { name: "Test Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [`http://127.0.0.1:${port}`] } },
    }),
    direct = `http://127.0.0.1:${port}`;
  const client = createPublicClient({
    chain: network,
    transport: http(direct, { retryCount: 0, timeout: 1000 }),
    cacheTime: 0,
    pollingInterval: 20,
  });
  const contents = new Map<string, Uint8Array>(),
    effects = { broadcasts: 0, catalogUploads: 0, pinAdds: 0 },
    rpcMethods: string[] = [],
    blockTags: string[] = [],
    logSearches: bigint[] = [],
    documentReads: string[] = [],
    slowDocuments = new Map<string, number>();
  let heldSafe: Hex | undefined, safeUnavailable = false, lagging = false;
  let replyDelayMs = 0;
  let unavailable = false,
    loseBroadcastAck = false,
    dropBroadcast = false,
    broadcastAckLost = false,
    holdReadsAfterBroadcast = false;
  let afterVerification: (()=>Promise<void>) | undefined;
  let logSearch: { from: bigint; last: bigint; action: () => Promise<void>; done: Promise<void>; end: () => void } | undefined;
  let afterBlock: { block: bigint; action: () => Promise<void> } | undefined;
  const broadcastTransactions: Hex[] = [];
  const sends = pendingSends();
  const gateway = httpServer(async (req, res) => {
    try {
      if (req.url === "/rpc") {
        if (unavailable) {
          res.writeHead(503);
          res.end("explicit canonical RPC outage");
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks),
          calls = JSON.parse(body.toString()) as
            | { method: string; params?: Hex[] }
            | { method: string; params?: Hex[] }[];
        if (dropBroadcast && !Array.isArray(calls) && calls.method === "eth_sendRawTransaction") {
          dropBroadcast = false;
          assert.ok(calls.params?.[0]);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: (calls as { id?: unknown }).id, result: keccak256(calls.params[0]) }));
          return;
        }
        let broadcast = false;
        for (const call of Array.isArray(calls) ? calls : [calls]) {
          rpcMethods.push(call.method);
          if (call.method === "eth_getLogs")
            logSearches.push(BigInt((call.params?.[0] as unknown as { fromBlock: Hex }).fromBlock));
          if (call.method === "eth_getBlockByNumber" && ["safe", "latest"].includes(String(call.params?.[0])))
            blockTags.push(String(call.params?.[0]));
          if (call.method === "eth_sendRawTransaction") {
            effects.broadcasts++;
            broadcast = true;
            assert.ok(call.params?.[0]);
            broadcastTransactions.push(call.params[0]);
          }
        }
        if (safeUnavailable && !Array.isArray(calls) && String(calls.params?.[0]) === "safe") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: (calls as { id?: unknown }).id,
            error: { code: -32000, message: "safe block not found" } }));
          return;
        }
        // Only change the RPC selector. All replies and receipts come from Anvil.
        if (heldSafe) for (const call of Array.isArray(calls) ? calls : [calls]) {
          if (call.method === "eth_getBlockByNumber" && String(call.params?.[0]) === "safe")
            call.params![0] = heldSafe;
          if (call.method === "eth_getTransactionCount" && String(call.params?.[1]) === "safe")
            call.params![1] = heldSafe;
          const at = call.params?.[1] as unknown;
          if (!lagging || call.method !== "eth_call") continue;
          if (typeof at === "string" && at.startsWith("0x") && BigInt(at) > BigInt(heldSafe))
            call.params![1] = heldSafe;
          else if (typeof at === "object" && at && "blockHash" in at)
            (at as { blockHash: Hex }).blockHash = `0x${"0".repeat(63)}1`;
        }
        if (replyDelayMs) await new Promise((done) => setTimeout(done, replyDelayMs));
        const list = Array.isArray(calls) ? calls : [calls];
        const searched = logSearch && list.some((call) => call.method === "eth_getLogs" &&
          BigInt((call.params?.[0] as unknown as { fromBlock: Hex }).fromBlock) === logSearch!.from) ? logSearch : undefined;
        // A reader that asks for the last block beside its search gets that
        // answer after it. One that asked before is only held for a moment.
        if (logSearch && !searched && list.some((call) => call.method === "eth_getBlockByNumber" &&
          /^0x[0-9a-f]+$/.test(String(call.params?.[0])) && BigInt(call.params![0]!) === logSearch!.last))
          await Promise.race([logSearch.done, new Promise((done) => setTimeout(done, 500))]);
        const response = await fetch(direct, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: heldSafe ? JSON.stringify(calls) : body,
        });
        let bytes = Buffer.from(await response.arrayBuffer());
        // The same outage for a safe block asked for inside a batch.
        if (safeUnavailable && Array.isArray(calls)) {
          const lost = new Set((calls as { id?: unknown; params?: unknown[] }[])
            .filter((call) => String(call.params?.[0]) === "safe").map((call) => call.id));
          bytes = Buffer.from(JSON.stringify((JSON.parse(bytes.toString()) as { id: unknown }[]).map((answer) =>
            lost.has(answer.id) ? { jsonrpc: "2.0", id: answer.id, error: { code: -32000, message: "safe block not found" } } : answer)));
        }
        // Record genuine acceptance before any simulated reply loss. An
        // unreadable reply accepts nothing and is still passed on unchanged.
        if (broadcast && response.ok)
          sends.observe(Array.isArray(calls) ? calls : [calls], bytes.toString());
        if (searched) {
          await searched.action();
          logSearch = undefined;
          searched.end();
        }
        if (afterBlock && (Array.isArray(calls) ? calls : [calls]).some((call) =>
          call.method === "eth_getBlockByNumber" && /^0x[0-9a-f]+$/.test(String(call.params?.[0])) &&
          BigInt(call.params![0]!) === afterBlock!.block)) {
          const { action } = afterBlock;
          afterBlock = undefined;
          await action();
        }
        if ((Array.isArray(calls) ? calls : [calls]).some(c=>c.method === "eth_call") && afterVerification) {
          const after=afterVerification;afterVerification=undefined;await after();
        }
        if (
          broadcast &&
          loseBroadcastAck &&
          typeof JSON.parse(bytes.toString()).result === "string"
        ) {
          loseBroadcastAck = false;
          broadcastAckLost = true;
          if(holdReadsAfterBroadcast)unavailable=true;
          res.destroy();
          return;
        }
        res.writeHead(response.status, { "content-type": "application/json" });
        res.end(bytes);
        return;
      }
      documentReads.push(req.url ?? "");
      const slow = slowDocuments.get((req.url ?? "").slice("/ipfs/".length));
      if (slow) await new Promise((done) => setTimeout(done, slow));
      const bytes = contents.get((req.url ?? "").slice("/ipfs/".length));
      if (!bytes) {
        res.writeHead(404);
        res.end("missing explicit simulated IPFS object");
        return;
      }
      const range = req.headers.range;
      const match =
        typeof range === "string" ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
      if (match) {
        const start = Number(match[1]);
        const end = Math.min(Number(match[2]), bytes.length - 1);
        if (start >= 0 && start <= end && start < bytes.length) {
          res.writeHead(206, {
            "content-range": `bytes ${start}-${end}/${bytes.length}`,
            "content-length": String(end - start + 1),
          });
          res.end(Buffer.from(bytes.subarray(start, end + 1)));
          return;
        }
      }
      res.writeHead(200);
      res.end(Buffer.from(bytes));
    } catch (error) {
      res.writeHead(503);
      res.end(String(error));
    }
  });
  let gatewayStarted = false,
    closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    if (gatewayStarted) {
      gateway.closeAllConnections();
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
    }
    // Only this owned child handle may be signalled; unrelated services stay untouched.
    await anvil.stop();
    await recordChild(anvil.childRecord());
  }
  try {
    gateway.listen(0, "127.0.0.1");
    await once(gateway, "listening");
    gatewayStarted = true;
    const gatewayOrigin = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;
    async function rpc(method: string, params: unknown[] = [], signal?: AbortSignal) {
      const response = await fetch(direct, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal,
      });
      const value = (await response.json()) as {
        result: unknown;
        error?: unknown;
      };
      assert.equal(value.error, undefined, JSON.stringify(value.error));
      return value.result;
    }
    for (const account of [
      web2Owner,
      web2Other,
      web2Controller,
      web2Publisher,
      web2Admin,
    ])
      await rpc("anvil_setBalance", [account.address, "0x3635c9adc5dea00000"]);
    const wallet = createWalletClient({
      chain: network,
      transport: http(direct),
      account: web2Controller,
    });
    const adminWallet = createWalletClient({
      chain: network,
      transport: http(direct),
      account: web2Admin,
    });
    async function artifact(name: string) {
      const raw = JSON.parse(
        await readFile(`out/${name}.sol/${name}.json`, "utf8"),
      );
      assert.ok(
        raw.bytecode.object,
        "run forge build before this integration test",
      );
      return raw as { abi: Abi; bytecode: { object: Hex } };
    }
    const directoryArtifact = await artifact("CommunityDirectoryV3"),
      postsArtifact = await artifact("CommunityPostsV1");
    async function deploy(
      artifact: typeof directoryArtifact,
      args: readonly unknown[],
    ) {
      const hash = await wallet.deployContract({
        abi: artifact.abi,
        bytecode: artifact.bytecode.object,
        args,
        gasPrice: 1000000n,
      });
      const receipt = await client.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, "success");
      assert.ok(receipt.contractAddress);
      return {
        address: receipt.contractAddress.toLowerCase() as Address,
        block: receipt.blockNumber,
      };
    }
    const directory = await deploy(directoryArtifact, [web2Admin.address]),
      posts = await deploy(postsArtifact, [directory.address]);
    assert.equal(
      keccak256((await client.getCode({ address: directory.address }))!),
      directoryV3Build.runtimeCodeHash,
    );
    const profile = validateWeb2Profile({
      schema: "pirate.web2-directory/3",
      chainId: 6343,
      directory: directory.address,
      directoryCodeHash: directoryV3Build.runtimeCodeHash,
      directoryAbiSha256: directoryV3Build.abiSha256,
      sourceCommit: "aef30d0cbcdd8f10dd884ffa988292561c7e8267",
      deploymentBlock: directory.block,
      communityKey: hashText("actual Web2 first-song key"),
      communityId: directoryInstanceId(
        6343,
        hashText("actual Web2 first-song key"),
      ),
      installationId: hashText("actual Web2 first-song installation"),
    });
    let controller = web2Controller.address.toLowerCase() as Address;
    if(options.contractController) {
      const account=await artifact("MockAccount"), deployed=await deploy(account,[]);
      await client.waitForTransactionReceipt({hash:await wallet.writeContract({address:deployed.address,abi:account.abi,
        functionName:"initialize",args:[web2Controller.address],gasPrice:1000000n})});
      controller=deployed.address;
    }
    let config = validateWeb2Configuration(
      {
        schema: "pirate.community-config/4",
        chainId: 6343,
        directory: directory.address,
        communityKey: profile.communityKey,
        communityId: profile.communityId,
        installationId: profile.installationId,
        configurationRevision: 1,
        postsContract: posts.address,
        controller,
        publisher: web2Publisher.address.toLowerCase(),
        operatorPayments: "0x" + "0".repeat(40),
        learningRecords: "0x" + "0".repeat(40),
        app: {
          label: "Actual Web2 first song",
          origin: "https://web2.community.example",
        },
        feed: {
          endpoint: "https://web2.community.example/api/feed",
          signingKeyId: "actual-web2-fixture",
        },
        policies: {
          admission: {
            version: CATALOG_OWNER_POLICY_VERSION,
            sha256: CATALOG_OWNER_POLICY_HASH,
          },
          moderationSigner: web2Controller.address.toLowerCase(),
          recognition,
        },
        publisherRevocations: [],
      },
      profile,
    );
    async function write(
      functionName: string,
      args: readonly unknown[],
      admin = false,
    ) {
      const hash = await (admin ? adminWallet : wallet).writeContract({
        address: directory.address,
        abi: directoryArtifact.abi,
        functionName,
        args,
        gasPrice: 1000000n,
      });
      const receipt = await client.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, "success");
      return receipt;
    }
    await write(
      "configureRegistrar",
      [web2Controller.address, BigInt(timestamp + 3600), 10n, 0n],
      true,
    );
    const firstBytes = new TextEncoder().encode(canonical(config)),
      pin = await preparePin(firstBytes, "application/json");
    contents.set(pin.uri.slice(7), firstBytes);
    const plan = prepareWeb2Registration(
        profile,
        config,
        pin.uri,
        web2Controller.address.toLowerCase() as Address,
        1n,
      ),
      limits = {
        nonce: await client.getTransactionCount({
          address: web2Controller.address,
        }),
        gas: 3000000n,
        maxFeePerGas: 1000000n,
        maxPriorityFeePerGas: 1n,
      },
      raw = await web2Controller.signTransaction({
        chainId: 6343,
        type: "eip1559",
        to: directory.address,
        data: plan.data,
        value: 0n,
        ...limits,
      }),
      original = await bindWeb2RegistrationTransaction(plan, raw, limits);
    const beforeRegistration = await rpc("evm_snapshot", []);
    await client.sendRawTransaction({ serializedTransaction: raw });
    await client.waitForTransactionReceipt({ hash: original.transactionHash });
    await rpc("anvil_mine", ["0x40", "0x0"]);
    const enrolled = await observeWeb2Registration(client, original);
    assert.equal(enrolled.status, "consumed");
    const deployment = {
      schema: "pirate.community-deployment/2" as const,
      origin: config.app.origin,
      name: config.app.label,
      planId: hashText("actual first-song deployment").slice(2),
      postingPeriod: "actual-web2-first-song",
      rpcUrl: gatewayOrigin + "/rpc",
      ipfsGateways: [gatewayOrigin],
      managedOrigin: "https://managed.web2.example",
      directoryProfile: web2ProfileDocument(profile),
      posts: {
        address: posts.address,
        runtimeCodeHash: keccak256(
          (await client.getCode({ address: posts.address }))!,
        ),
        deploymentBlock: String(posts.block),
      },
      freshness: { maxSafeBlockAgeSeconds: "600" },
    };
    return {
      client,
      profile,
      deployment,
      contents,
      effects,
      rpcMethods,
      blockTags,
      /** First block of each event search, and each document request. */
      logSearches,
      documentReads,
      /** Milliseconds a gateway needs for a document, by its CID. */
      slowDocuments,
      original,
      beforeRegistration,
      enrolled,
      close,
      rpc,
      /** Mine once every accepted send has a receipt. `expected` must also succeed. */
      mine: (options: Parameters<typeof sends.mine>[1] = {}, expected?: readonly string[]) =>
        sends.mine(rpc, options, expected),
      broadcastTransactions,
      holdSafe: async (number?: bigint) => {
        heldSafe = number === undefined ? await rpc("eth_blockNumber") as Hex : `0x${number.toString(16)}`;
        return BigInt(heldSafe);
      },
      releaseSafe: () => { heldSafe = undefined; },
      /** With a held safe block: contract calls reach a node that has nothing
       * above it. It answers a higher number from its own state, and has no
       * block for a hash. */
      lagCalls: (value: boolean) => { lagging = value; },
      /** Answer only the safe tag with the error a node without one returns. */
      safeUnavailable: (value: boolean) => { safeUnavailable = value; },
      /** Accept the next transaction without sending it to the chain. */
      dropNextBroadcast: () => {
        dropBroadcast = true;
      },
      loseNextBroadcastAcknowledgement: (holdReads=false) => {
        loseBroadcastAck = true;holdReadsAfterBroadcast=holdReads;
      },
      broadcastAcknowledgementLost: () => broadcastAckLost,
      current: () => config,
      /** Hold every RPC reply this long, as a remote node would. */
      delayReplies: (ms: number) => { replyDelayMs = ms; },
      afterNextVerification:(action:()=>Promise<void>)=>{afterVerification=action;},
      /** Between the answer to the event search of these blocks and that to a
       * read of the last one which travels beside it. */
      afterNextSearch: (from: bigint, last: bigint, action: () => Promise<void>) => {
        let end!: () => void;
        const done = new Promise<void>((resolve) => { end = resolve; });
        logSearch = { from, last, action, done, end };
      },
      /** Once this block was read, and before its reader has the answer. */
      afterNextRead: (block: bigint, action: () => Promise<void>) => { afterBlock = { block, action }; },
      unavailable: (value: boolean) => {
        unavailable = value;
      },
      async deployLearningResultsV5(communityIdOverride?: Hex): Promise<Address> {
        const lrArtifact = await artifact("LearningResultsV5");
        const deployed = await deploy(lrArtifact, [
          directory.address,
          profile.directoryCodeHash,
          communityIdOverride ?? profile.communityId,
        ]);
        await rpc("anvil_mine", ["0x40", "0x0"]);
        return deployed.address;
      },
      async publishRevision(mutate: (current: typeof config) => typeof config) {
        config = validateWeb2Configuration(
          mutate(structuredClone(config)),
          profile,
        );
        const bytes = new TextEncoder().encode(canonical(config)),
          reference = await preparePin(bytes, "application/json");
        contents.set(reference.uri.slice(7), bytes);
        await write("configure", [
          config.communityId,
          BigInt(config.configurationRevision - 1),
          {
            controller: config.controller,
            publisher: config.publisher,
            operatorPayments: config.operatorPayments,
            learningRecords: config.learningRecords,
            sha256Digest: reference.sha256,
            uri: reference.uri,
          },
        ]);
        await rpc("anvil_mine", ["0x40", "0x0"]);
        return config;
      },
      async publishPrivatePracticeRevision(learningRecords: Address) {
        config = validateWeb2Configuration(
          {
            ...structuredClone(config),
            configurationRevision: config.configurationRevision + 1,
            learningRecords,
          },
          profile,
        );
        const bytes = new TextEncoder().encode(canonical(config)),
          reference = await preparePin(bytes, "application/json");
        contents.set(reference.uri.slice(7), bytes);
        await write("configure", [
          config.communityId,
          BigInt(config.configurationRevision - 1),
          {
            controller: config.controller,
            publisher: config.publisher,
            operatorPayments: config.operatorPayments,
            learningRecords: config.learningRecords,
            sha256Digest: reference.sha256,
            uri: reference.uri,
          },
        ]);
        await rpc("anvil_mine", ["0x40", "0x0"]);
        return config;
      },
      async nextRevision(changes: Partial<Pick<typeof config, "publisher" | "publisherRevocations">> = {}) {
        config = validateWeb2Configuration(
          {
            ...config,
            ...changes,
            configurationRevision: config.configurationRevision + 1,
            app: { ...config.app, label: "Updated title" },
          },
          profile,
        );
        const bytes = new TextEncoder().encode(canonical(config)),
          reference = await preparePin(bytes, "application/json");
        contents.set(reference.uri.slice(7), bytes);
        await write("configure", [
          config.communityId,
          BigInt(config.configurationRevision - 1),
          {
            controller: config.controller,
            publisher: config.publisher,
            operatorPayments: config.operatorPayments,
            learningRecords: config.learningRecords,
            sha256Digest: reference.sha256,
            uri: reference.uri,
          },
        ]);
        await rpc("anvil_mine", ["0x40", "0x0"]);
      },
      /** Hands the community to another wallet, as the two of them would. */
      async transferController(to: typeof web2Other, learningRecords: Address = config.learningRecords) {
        config = validateWeb2Configuration(
          {
            ...config,
            configurationRevision: config.configurationRevision + 1,
            controller: to.address.toLowerCase(),
            learningRecords,
          },
          profile,
        );
        const bytes = new TextEncoder().encode(canonical(config)),
          reference = await preparePin(bytes, "application/json"),
          next = {
            controller: config.controller,
            publisher: config.publisher,
            operatorPayments: config.operatorPayments,
            learningRecords: config.learningRecords,
            sha256Digest: reference.sha256,
            uri: reference.uri,
          };
        contents.set(reference.uri.slice(7), bytes);
        await write("proposeControllerTransfer", [
          config.communityId,
          BigInt(config.configurationRevision - 1),
          next,
          (await client.getBlock()).timestamp + 3600n,
        ]);
        const hash = await createWalletClient({
          chain: network,
          transport: http(direct),
          account: to,
        }).writeContract({
          address: directory.address,
          abi: directoryArtifact.abi,
          functionName: "acceptControllerTransfer",
          args: [config.communityId, 1n, next],
          gasPrice: 1000000n,
        });
        assert.equal((await client.waitForTransactionReceipt({ hash })).status, "success");
        await rpc("anvil_mine", ["0x40", "0x0"]);
      },
      async expireDiscovery() {
        await write(
          "setVerificationRoles",
          [web2Admin.address, web2Admin.address, web2Admin.address],
          true,
        );
        const block = await client.getBlock();
        await write(
          "verifyWeb2",
          [
            config.communityId,
            0n,
            {
              originRevision: 1n,
              controllerRevision: 1n,
              observedAt: block.timestamp,
              validUntil: block.timestamp + 20n,
              evidenceSha256: hashText(
                "explicit fixture HTTP verification evidence",
              ),
            },
          ],
          true,
        );
        await rpc("anvil_mine", ["0x40", "0x0"]);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Independent fixture projection of the public V2 contract. It deliberately
 * does not call the production payload builder used by verification. */
export function web2OwnerAuthorizationData(a: import("../../packages/community/owner-authorization.ts").OwnerAuthorization,
  config: import("../../packages/community/config-manifest.ts").CommunityConfig) {
  return {domain:{name:"Pirate Owner Publishing Authorization",version:"2",chainId:config.chainId,verifyingContract:config.directory as Address},
    primaryType:"OwnerPublishingAuthorization" as const,types:{OwnerPublishingAuthorization:[
      {name:"schema",type:"string"},{name:"communityId",type:"bytes32"},{name:"ownerWallet",type:"address"},
      {name:"policyVersion",type:"string"},{name:"policySha256",type:"bytes32"},{name:"validFrom",type:"uint64"},{name:"expiresAt",type:"uint64"}]},
    message:{schema:a.schema,communityId:a.communityId as Hex,ownerWallet:a.ownerWallet as Address,policyVersion:a.policy.version,
      policySha256:a.policy.sha256 as Hex,validFrom:BigInt(a.validFrom),expiresAt:BigInt(a.expiresAt)}};
}
