// Runs a launch command as a real process on synthetic private files.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

const root = join(import.meta.dirname, "../..");

export function runLaunch(script: string, args: readonly string[]) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, [join(root, "harness", script), ...args], { cwd: root, timeout: 60_000 },
      (error, stdout, stderr) => resolve({
        code: error ? typeof error.code === "number" ? error.code : -1 : 0, stdout, stderr,
      }));
  });
}

/** The complete result of a command that stopped with one fixed code. */
export const refused = (code: string) => ({ code: 1, stdout: "", stderr: JSON.stringify({ error: code }) + "\n" });

export async function launchFiles(t: TestContext) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "launch-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return {
    directory,
    async text(name: string, text: string, mode = 0o600) {
      const path = join(directory, name);
      await writeFile(path, text, { mode, flag: "wx" });
      await chmod(path, mode); // The caller's umask must not change the case.
      return { path, sha256: createHash("sha256").update(text).digest("hex") };
    },
    json(name: string, value: unknown) {
      return this.text(name, JSON.stringify(value, null, 2) + "\n");
    },
  };
}
