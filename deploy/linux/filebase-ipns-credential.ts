import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { CommunityError, insist } from "../../packages/community/common.ts";
import { privateDirectory, privateFile, type OperationLease } from "./backend-state.ts";
import type { CommunityMediaStorage } from "./community-media-storage.ts";

/** The key that publishes the IPNS name. By default it is the bucket key from
 * "Connect storage", which Filebase accepts for IPNS too. A host can project a
 * separate token file instead, for example where a bucket is shared. While
 * anything has that file name, only the file counts: a damaged one is refused
 * and never replaced by the storage key. Both are looked up on every use, so a
 * new, removed or rotated key also applies to the unattended refresh. */
export function filebaseIpnsCredential(
  directory: string,
  lease: Pick<OperationLease, "assertHeld">,
  storage?: Pick<CommunityMediaStorage, "status" | "useToken">,
) {
  const path = join(directory, "filebase-ipns.token");
  const maxBytes = 1024;
  async function openCredential() {
    await privateDirectory(directory);
    const file = await privateFile(path, maxBytes + 1);
    try {
      const { mode, size } = await file.stat();
      insist(
        [0o400, 0o600].includes(mode & 0o7777) && size > 0,
        "ens_mirror_credential_unavailable",
        503,
      );
      return { file, size };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  const unavailable = () => new CommunityError("ens_mirror_credential_unavailable", 503);
  /** Only a missing name allows the storage key. Every other answer, also an
   * unreadable one, keeps the decision with the file. */
  async function projected() {
    try {
      await privateDirectory(directory);
    } catch {
      throw unavailable();
    }
    try {
      await lstat(path);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  }
  async function useStorageToken<T>(action: (token: string) => Promise<T>): Promise<T> {
    if (!storage) throw unavailable();
    let lent = false;
    try {
      return await storage.useToken(async (token) => {
        await lease.assertHeld();
        lent = true;
        return action(token);
      });
    } catch (error) {
      // An error of the publication itself keeps its own reason.
      if (lent) throw error;
      await lease.assertHeld();
      throw unavailable();
    }
  }

  return {
    // Wizard readback only inspects metadata, never the token or provider.
    async isConfigured() {
      try {
        await lease.assertHeld();
        if (!(await projected())) {
          const saved = await storage?.status();
          return Boolean(saved && saved.observation.outcome !== "declined");
        }
        const { file } = await openCredential();
        await file.close();
        return true;
      } catch {
        return false;
      }
    },
    async useIpnsToken<T>(action: (token: string) => Promise<T>): Promise<T> {
      await lease.assertHeld();
      if (!(await projected())) return useStorageToken(action);
      const bytes = Buffer.alloc(maxBytes + 2);
      try {
        let token: string;
        try {
          const { file, size } = await openCredential();
          try {
            const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
            const end = bytes[bytesRead - 1] === 10 ? bytesRead - 1 : bytesRead;
            token = bytes.toString("latin1", 0, end);
            insist(
              bytesRead === size && end <= maxBytes && /^[A-Za-z0-9._~+/-]+=*$/.test(token),
              "ens_mirror_credential_unavailable",
              503,
            );
          } finally {
            await file.close();
          }
        } catch {
          throw unavailable();
        }
        await lease.assertHeld();
        return await action(token);
      } finally {
        bytes.fill(0);
      }
    },
  };
}
