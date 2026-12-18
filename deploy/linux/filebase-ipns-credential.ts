import { join } from "node:path";
import { CommunityError, insist } from "../../packages/community/common.ts";
import { privateDirectory, privateFile, type OperationLease } from "./backend-state.ts";

// Host-projected secret, separate from the media vault and the signed admission.
// Reopen on every use so removal and atomic rotation apply to unattended refresh.
export function filebaseIpnsCredential(
  directory: string,
  lease: Pick<OperationLease, "assertHeld">,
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

  return {
    // Wizard readback only inspects metadata, never the token or provider.
    async isConfigured() {
      try {
        const { file } = await openCredential();
        await file.close();
        return true;
      } catch {
        return false;
      }
    },
    async useIpnsToken<T>(action: (token: string) => Promise<T>): Promise<T> {
      await lease.assertHeld();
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
          throw new CommunityError("ens_mirror_credential_unavailable", 503);
        }
        await lease.assertHeld();
        return await action(token);
      } finally {
        bytes.fill(0);
      }
    },
  };
}
