import type { CommunityConfig } from "../packages/community/config-manifest.ts";

/** True when the account is currently bound to the community controller wallet,
 * the community owner under the Web2 and HNS identity model. This is read from
 * the durable credential binding on every call so a stale session or a rebound
 * wallet never keeps owner authority. It backs only the designated Dance
 * reference exception to a song's public-video setting; it grants nothing else. */
export async function accountIsCommunityOwner(
  db: D1Database,
  config: CommunityConfig,
  accountId: string,
): Promise<boolean> {
  const controller = (config as { controller?: unknown }).controller;
  if (typeof controller !== "string" || controller.length === 0) return false;
  const row = await db
    .prepare(
      `SELECT count(*) AS n FROM credential_bindings
      WHERE account_id=? AND namespace='moss' AND network=6343 AND lower(subject)=lower(?)`,
    )
    .bind(accountId, controller)
    .first<{ n: number }>();
  return row?.n === 1;
}
