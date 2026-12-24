import { open, readFile, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  keccak256,
  serializeTransaction,
  TransactionNotFoundError,
  type Hex,
  type PublicClient,
  type TransactionSerializable,
} from "viem";
import { isBlockHash } from "../../../packages/community/canonical-transaction.ts";
import { canonical, exact, object } from "../../../packages/community/common.ts";

const SCHEMA = "pirate.web2-activation-transaction/1";
const MAX_BYTES = 256 * 1024;
const file = (directory: string) => join(directory, "web2-activation-transaction.json");

/** Keep the owner's signed activation as the network has it, so a replaced
 * block cannot lose it. It is public chain data, and only bytes that hash to
 * the accepted transaction are kept. Without a copy, setup still works and a
 * lost transaction has to be included again by the network. */
export async function retainActivationTransaction(directory: string, client: PublicClient, hash: Hex) {
  try {
    if (await retained(directory, hash)) return;
    const { r, s, v, yParity, input, type, ...tx } = await client.getTransaction({ hash });
    const raw = serializeTransaction({ ...tx, type, data: input } as TransactionSerializable, {
      r, s, ...(type === "legacy" ? { v } : { yParity: yParity ?? Number(v) }),
    } as Parameters<typeof serializeTransaction>[1]);
    if (keccak256(raw) !== hash) return;
    const temporary = join(directory, `.web2-activation-${randomUUID()}.tmp`);
    try {
      const handle = await open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(canonical({ schema: SCHEMA, raw }) + "\n");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, file(directory));
    } finally {
      await rm(temporary, { force: true });
    }
  } catch {
    // A copy is a convenience. It never decides whether activation continues.
  }
}

async function retained(directory: string, hash: Hex): Promise<Hex | null> {
  try {
    const text = await readFile(file(directory), "utf8");
    if (text.length > MAX_BYTES) return null;
    const value = object(JSON.parse(text));
    exact(value, ["schema", "raw"]);
    return value.schema === SCHEMA && typeof value.raw === "string" && /^0x([0-9a-f]{2})+$/.test(value.raw) &&
      keccak256(value.raw as Hex) === hash ? value.raw as Hex : null;
  } catch {
    return null;
  }
}

/** Offer the network the same signed transaction again, only if it no longer
 * knows it. Waiting for a pending transaction costs no send attempts. */
export async function resendActivationTransaction(
  directory: string, client: PublicClient, hash: Hex,
): Promise<"sent" | "waiting" | false> {
  const raw = await retained(directory, hash);
  if (!raw) return false;
  try {
    return isBlockHash((await client.getTransaction({ hash })).blockHash) ? false : "waiting";
  } catch (error) {
    // The next read decides. A refusal here is not evidence of failure.
    if (!(error instanceof TransactionNotFoundError)) return "waiting";
    await client.sendRawTransaction({ serializedTransaction: raw }).catch(() => {});
    return "sent";
  }
}
