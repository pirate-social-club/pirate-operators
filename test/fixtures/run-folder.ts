// The launcher allows a boot's socket only below /run. Import this before
// service-user.ts: only root may make a folder there on a CI shard, and the
// file then goes on as the checkout's owner.
import { chownSync, mkdtempSync, rmSync } from "node:fs";
import { after } from "node:test";
import { checkoutAccount } from "./web2-shipment-root.ts";

const uid = process.getuid!();
export const runFolder = mkdtempSync(uid === 0 ? "/run/song-" : "/run/user/" + uid + "/song-");
if (uid === 0) {
  const account = checkoutAccount();
  chownSync(runFolder, account.uid, account.gid);
}
// Its contents, where the folder itself still belongs to root's /run.
after(() => { try { rmSync(runFolder, { recursive: true, force: true }); } catch { /* empty, on a CI shard */ } });
