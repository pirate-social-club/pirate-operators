// Ways this can fail:
// - a second tick starts a slow job again while the first run is still in progress;
// - a run that never comes back blocks later ticks for good, or its late settlement
//   clears the running guard of the run that replaced it.
import assert from "node:assert/strict";
import test from "node:test";
import { ScheduledJobs } from "../services/scheduled-jobs.ts";

test("a second tick does not start a job that is still running", async () => {
  let clock = 0, runs = 0, finish!: () => void;
  const jobs = new ScheduledJobs(() => clock, () => {});
  const first = jobs.run("song_manifests", () => {
    runs++;
    return new Promise<void>((resolve) => { finish = resolve; });
  });
  clock = 30_000;
  await jobs.run("song_manifests", async () => { runs++; });
  assert.equal(runs, 1);
  finish();
  await first;
  clock = 60_000;
  await jobs.run("song_manifests", async () => { runs++; });
  assert.equal(runs, 2);
});

test("a hung run stops blocking the next tick after ten minutes", async () => {
  let clock = 0, runs = 0, failFirst!: (error: Error) => void, finishSecond!: () => void;
  const jobs = new ScheduledJobs(() => clock, () => {});
  const first = jobs.run("song_manifests", () => {
    runs++;
    return new Promise<void>((_, reject) => { failFirst = reject; });
  });
  clock = 10 * 60_000 - 1;
  await jobs.run("song_manifests", async () => { runs++; });
  assert.equal(runs, 1);
  clock = 10 * 60_000;
  const second = jobs.run("song_manifests", () => {
    runs++;
    return new Promise<void>((resolve) => { finishSecond = resolve; });
  });
  assert.equal(runs, 2);
  failFirst(new Error("late_failure"));
  assert.deepEqual(await first, []);
  clock = 10 * 60_000 + 30_000;
  await jobs.run("song_manifests", async () => { runs++; });
  assert.equal(runs, 2);
  finishSecond();
  await second;
  clock = 11 * 60_000;
  await jobs.run("song_manifests", async () => { runs++; });
  assert.equal(runs, 3);
});
