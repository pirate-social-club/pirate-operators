import {
  createWriteStream,
  globSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { run } from "node:test";
import { junit, spec } from "node:test/reporters";
import { fileURLToPath } from "node:url";

const MAX_SHARDS = 16;
const MAX_CONCURRENCY = 8;
// Real-time latency tests must not compete with a neighbour file on the same shard.
const SOLO_FILES = new Set(["test/community-live-slow-chain.test.ts"]);

async function main() {
  // Deterministic LPT bin-packing across 1..total shards using timing hints.
  // Timing hints determine shard balance and order only, never selection or timeout policy.
  const match = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(
    process.env.TEST_SHARD ?? "",
  );
  if (!match || process.argv.length !== 2) {
    throw new Error(
      `Expected TEST_SHARD=i/N (1 <= i <= N <= ${MAX_SHARDS}) and no arguments`,
    );
  }
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(total) ||
    index < 1 ||
    index > total ||
    total > MAX_SHARDS
  ) {
    throw new Error(
      `Expected TEST_SHARD=i/N (1 <= i <= N <= ${MAX_SHARDS}) and no arguments`,
    );
  }

  let concurrency = 2;
  if (process.env.TEST_CONCURRENCY !== undefined && process.env.TEST_CONCURRENCY !== "") {
    if (!/^[1-9][0-9]*$/.test(process.env.TEST_CONCURRENCY)) {
      throw new Error(
        `Expected TEST_CONCURRENCY between 1 and ${MAX_CONCURRENCY}`,
      );
    }
    concurrency = Number(process.env.TEST_CONCURRENCY);
    if (
      !Number.isSafeInteger(concurrency) ||
      concurrency < 1 ||
      concurrency > MAX_CONCURRENCY
    ) {
      throw new Error(
        `Expected TEST_CONCURRENCY between 1 and ${MAX_CONCURRENCY}`,
      );
    }
  }

  // Two tests need Docker and have their own CI jobs, so root shards stay offline.
  // Include test/abi/*.test.ts explicitly so compiled ABI contract checks run in CI.
  const inventory = [
    ...globSync("test/*.test.ts"),
    ...globSync("test/abi/*.test.ts"),
  ]
    .map((file) => file.replaceAll("\\", "/"))
    .sort()
    .filter((file) =>
      file !== "test/linux-image-runtime-ca.test.ts" &&
      file !== "test/web2-upgrade-real-docker.test.ts");
  if (
    inventory.length === 0 ||
    new Set(inventory).size !== inventory.length ||
    inventory.some((file) => !statSync(file).isFile())
  ) {
    throw new Error(
      "Root test inventory is empty, contains duplicates, or contains a non-file",
    );
  }

  const hints = JSON.parse(
    readFileSync(
      new URL("./root-test-durations.json", import.meta.url),
      "utf8",
    ),
  );
  if (
    hints.schema !== 1 ||
    !hints.seconds ||
    typeof hints.seconds !== "object" ||
    Array.isArray(hints.seconds)
  ) {
    throw new Error("Invalid root test duration hints");
  }
  for (const [file, seconds] of Object.entries(hints.seconds)) {
    if (
      !/^test\/(?:abi\/)?[^/]+\.test\.ts$/.test(file) ||
      typeof seconds !== "number" ||
      !Number.isFinite(seconds) ||
      seconds < 0
    ) {
      throw new Error("Invalid root test duration entry");
    }
  }

  // A file without a hint counts as an average one. At zero seconds every new
  // file would land on the same shard.
  const known = Object.values(hints.seconds);
  const average = known.reduce((sum, seconds) => sum + seconds, 0) / (known.length || 1);
  const cost = (/** @type {string} */ file) => hints.seconds[file] ?? average;

  const ordered = [...inventory].sort(
    (a, b) =>
      cost(b) - cost(a) ||
      (a < b ? -1 : a > b ? 1 : 0),
  );
  const shards = Array.from({ length: total }, () => ({
    load: 0,
    files: /** @type {string[]} */ ([]),
  }));
  for (const file of ordered) {
    let best = 0;
    for (let i = 1; i < total; i++) {
      if (
        shards[i].load < shards[best].load ||
        (shards[i].load === shards[best].load &&
          shards[i].files.length < shards[best].files.length)
      ) {
        best = i;
      }
    }
    shards[best].files.push(file);
    shards[best].load += cost(file);
  }

  const assigned = shards.flatMap((shard) => shard.files);
  if (
    assigned.length !== inventory.length ||
    new Set(assigned).size !== inventory.length
  ) {
    throw new Error("Root test shard partition invariant violated");
  }

  const selected = shards[index - 1];
  const files = selected.files;
  if (files.length === 0) throw new Error("Selected root test shard is empty");

  mkdirSync(".local", { recursive: true });
  writeFileSync(
    `.local/root-test-plan-${index}.json`,
    JSON.stringify(
      {
        schema: 1,
        shard: `${index}/${total}`,
        totalShards: total,
        strategy: "lpt",
        concurrency,
        predictedSeconds: Math.round(selected.load * 1000) / 1000,
        isolation: "process",
        inventory,
        files,
        durationSourceRuns: hints.sourceRuns,
      },
      null,
      2,
    ) + "\n",
  );

  const controller = new AbortController();
  // Separate object-mode branches ensure each reporter receives every event.
  const specEvents = new PassThrough({ objectMode: true });
  const junitEvents = new PassThrough({ objectMode: true });
  const reports = Promise.all([
    pipeline(specEvents, new spec(), process.stdout, { end: false }),
    pipeline(
      junitEvents,
      junit,
      createWriteStream(`.local/root-tests-${index}.xml`),
    ),
  ]);
  // Reporter failure cancels the same run and remains a nonzero result.
  reports.catch(() => controller.abort());
  const solo = files.filter((file) => SOLO_FILES.has(file));
  const parallel = files.filter((file) => !SOLO_FILES.has(file));
  const batches = [
    ...solo.map((file) => ({ files: [file], concurrency: 1 })),
    ...(parallel.length ? [{ files: parallel, concurrency }] : []),
  ];
  const runBatch = (/** @type {{ files: string[]; concurrency: number }} */ batch) =>
    new Promise((resolve, reject) => {
      /** @type {ReturnType<typeof run> | undefined} */
      let active;
      let settled = false;
      const done = (/** @type {unknown} */ error) => {
        if (settled) return;
        settled = true;
        active?.unpipe(specEvents);
        active?.unpipe(junitEvents);
        if (error) reject(error);
        else resolve(undefined);
      };
      const stream = run({
        files: batch.files,
        concurrency: batch.concurrency,
        isolation: "process",
        execArgv: [
          `--require=${fileURLToPath(new URL("./miniflare-sync-wait.cjs", import.meta.url))}`,
        ],
        forceExit: false,
        signal: controller.signal,
        setup(s) {
          active = s;
          s.on("test:fail", () => {
            process.exitCode = 1;
          });
          s.on("error", (error) => {
            process.exitCode = 1;
            specEvents.destroy(error);
            junitEvents.destroy(error);
            controller.abort();
            done(error);
          });
          s.pipe(specEvents, { end: false });
          s.pipe(junitEvents, { end: false });
        },
      });
      active = stream;
      stream.once("end", () => done(undefined));
      stream.once("close", () => done(undefined));
    });
  try {
    for (const batch of batches) {
      if (controller.signal.aborted) break;
      await runBatch(batch);
    }
    if (!specEvents.destroyed) specEvents.end();
    if (!junitEvents.destroyed) junitEvents.end();
    await reports;
  } catch (error) {
    controller.abort();
    specEvents.destroy(error);
    junitEvents.destroy(error);
    await reports.catch(() => {});
    throw error;
  }
  if (statSync(`.local/root-tests-${index}.xml`).size === 0)
    throw new Error("Empty root test report");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
