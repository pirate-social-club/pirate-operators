import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { web2RewardProfile } from "../../packages/rewards/validation.ts";
import { privateFile } from "./backend-state.ts";
import type { NativeGraph } from "./full-native-config.ts";
import {
  assertDrawingKeyOutsideState,
  DRAWING_KEY_BINDING,
  type Web2PrivatePracticePolicySelection,
} from "./web2-private-practice-release.ts";

/** The runtime embeds the file's exact text, so read it the same way. Errors
 * never repeat the path, the address or any of the key. */
async function verifyDrawingKeyFile(path: string, wallet: string, roots: readonly (string | undefined)[]) {
  assertDrawingKeyOutsideState(path, roots);
  let file: Awaited<ReturnType<typeof privateFile>>;
  try { file = await privateFile(path, 66); }
  catch { throw new Error("web2_drawing_key_private_file_required"); }
  let bytes: Buffer;
  try { bytes = await file.readFile(); }
  finally { await file.close(); }
  let address: string | undefined;
  try {
    const key = bytes.toString("latin1");
    if (/^0x[0-9a-fA-F]{64}$/.test(key) && key.length === 66)
      address = privateKeyToAccount(key.toLowerCase() as Hex).address.toLowerCase();
  } catch {
    // Not a usable key, so it signs for nobody.
  } finally { bytes.fill(0); }
  assert(address === wallet.toLowerCase(), "web2_drawing_key_mismatch");
}

/** Before the runtime starts: the merged graph names one key for one wallet. */
export async function verifyWeb2DrawingKeyCustody(graph: NativeGraph): Promise<void> {
  const profile = graph.applicationBindings.find(b => b.name === "REWARDS_PROFILE_JSON")?.text;
  const wallet = profile ? web2RewardProfile(profile).drawingWallet : undefined;
  const keys = graph.secretBindings.filter(b => b.name === DRAWING_KEY_BINDING);
  assert(keys.length === (wallet === undefined ? 0 : 1), "web2_drawing_key_conflict");
  if (wallet === undefined) return;
  await verifyDrawingKeyFile(keys[0]!.path, wallet, [graph.releaseRoot, ...Object.values(graph.stateRoots)]);
}

/** Before an upgrade stops the running generation: the successor can sign. */
export async function verifyWeb2DrawingKeySelection(
  graph: Pick<NativeGraph, "releaseRoot" | "stateRoots">,
  selection: Web2PrivatePracticePolicySelection | undefined,
): Promise<void> {
  const rewards = selection?.rewards;
  const wallet = rewards?.profile.drawingWallet;
  assert((wallet === undefined) === (rewards?.drawingKeyFile === undefined), "web2_drawing_key_selection_invalid");
  if (wallet === undefined || rewards?.drawingKeyFile === undefined) return;
  await verifyDrawingKeyFile(rewards.drawingKeyFile, wallet, [graph.releaseRoot, ...Object.values(graph.stateRoots),
    selection?.learning?.karaokeOperator.stateRoot, selection?.dance?.rendererStateRoot]);
}
