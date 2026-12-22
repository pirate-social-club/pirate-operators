import { mkdtemp, realpath, rm } from "node:fs/promises";

/** Ordinary shells set no TMPDIR. Then use a new folder that only this user can
 * open, and remove it afterwards. A TMPDIR that is set stays exactly as it is.
 * Only for a single-use command, because the environment is process-wide. */
export async function withPrivateTemporaryFolder<T>(run: () => Promise<T>): Promise<T> {
  if (process.env.TMPDIR) return run();
  const folder = await realpath(await mkdtemp("/tmp/pirate-enrollment-")); // Always mode 0700.
  process.env.TMPDIR = folder;
  try {
    return await run();
  } finally {
    delete process.env.TMPDIR;
    await rm(folder, { recursive: true, force: true });
  }
}
