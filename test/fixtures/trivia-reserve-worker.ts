import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import * as Effect from "effect/Effect";
import { triviaStore } from "../../services/song-trivia-sqlite.ts";
import { triviaStep } from "../../services/song-trivia-step.ts";
import { triviaFixture } from "./trivia-manual.ts";

const { path, policy, id, barrier } = workerData;
const db = new DatabaseSync(path);
try {
  const store = triviaStore(db, "group", () => policy);
  const f = triviaFixture(), send = f.host.provider.send;
  f.host.provider.send = async request => {
    const response = await send(request);
    if (f.requests.length === 4) {
      const flag = new Int32Array(barrier);
      if (Atomics.add(flag, 0, 1) === 0) Atomics.wait(flag, 0, 1, 10_000);
      else Atomics.notify(flag, 0);
    }
    return response;
  };
  await Effect.runPromise(triviaStep(store, id, f.host)).catch(() => {});
  parentPort!.postMessage({ calls: f.stages.length, phase: store.phase(id) });
} finally { db.close(); }
