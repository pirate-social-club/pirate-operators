import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createCommunityMediaStorage,
  MEDIA_BUCKETS_FILE,
  type CommunityMediaStorage,
} from "./community-media-storage.ts";
import { privateDirectory, type OperationLease } from "./backend-state.ts";
import type { createManagedKeyClient } from "./managed-key-channel.ts";
import type { IpfsTransport } from "../../packages/community/ipfs.ts";

/** Files whose removal is still open in the pin journal, by address. */
function openRemovals(root: string) {
  const file = join(root, "community-pin-journal", "pin-journal.sqlite");
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='video_pin_removals'").get()) return [];
    return db.prepare(`SELECT DISTINCT json_extract(f.intent_json,'$.uri') AS uri FROM video_pin_removals r
      JOIN funded_pins f ON f.operation_id=r.operation_id WHERE r.completed=0 AND f.state<>'prepared' LIMIT 100`).all().map((row) => String(row.uri));
  } finally { db.close(); }
}

/** Packaged construction of the community media credential vault for the
 * backend's wizard factory. The backend owns the key channel, the operation
 * lease and the installation identity; this module owns the directory
 * convention and the lifecycle shape so every packaged backend wires the
 * vault the same way. The symmetric key itself must already exist in the key
 * agent under the given reference — provisioning it is a bootstrap decision,
 * never something this path fabricates. */
export async function openCommunityMediaVault(input: {
  /** Private state root the installation already owns, e.g. the wizard state
   * directory. The vault lives in a dedicated child created mode 0700. */
  stateRoot: string;
  lease: OperationLease;
  channel: Awaited<ReturnType<typeof createManagedKeyClient>>;
  keyRef: string;
  keyGeneration: number;
  installationId: string;
  send?: IpfsTransport;
}): Promise<CommunityMediaStorage> {
  const root = resolve(input.stateRoot);
  await privateDirectory(root);
  const directory = resolve(root, "community-media-vault");
  await mkdir(directory, { mode: 0o700, recursive: false }).catch(
    (error: { code?: string }) => {
      if (error?.code !== "EEXIST") throw error;
    },
  );
  await privateDirectory(directory);
  return createCommunityMediaStorage({
    directory,
    lease: input.lease,
    channel: input.channel,
    keyRef: input.keyRef,
    keyGeneration: input.keyGeneration,
    installationId: input.installationId,
    bucketsFile: join(root, MEDIA_BUCKETS_FILE),
    openRemovals: () => openRemovals(root),
    ...(input.send ? { send: input.send } : {}),
  });
}
