import { hashJson, hashText } from "../../packages/community/common.ts";
import type { web2FirstSongFixture } from "./web2-first-song.ts";

export const practicePage = "https://practice.eth";
// Give the already authenticated fixture account a distinct, expiring tab.
// No browser cookie, signature or session token is forwarded to the operator.
export async function practiceTab(app: Awaited<ReturnType<typeof web2FirstSongFixture>>["application"],
  actor: { cookie: string; session: { mossAddress: string } }) {
  const config = app.configuration(), wallet = actor.session.mossAddress.toLowerCase();
  const token = "c".repeat(64), until = Date.now() + 300000;
  await app.db.prepare(`INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at)
    SELECT ?,community_id,?,account_id,binding_id,?,? FROM community_sessions WHERE session_hash=?`)
    .bind(hashText(token), "named-member:" + hashJson([app.deployment.planId, config, practicePage]),
      "until:" + until + ":" + wallet, until, hashText(actor.cookie.split("=")[1])).run();
  return (path: string, body?: object) => app.fetch("/api/named/actions/" + path, {
    headers: { origin: practicePage, authorization: "Bearer " + token, "x-study-account": wallet,
      ...(body instanceof Uint8Array ? { "content-type": "audio/webm", "x-study-duration-ms": "1000" }
        : body && { "content-type": "application/json" }) },
    ...(body instanceof Uint8Array ? { method: "PUT", body: new Uint8Array(body) }
      : body && { method: "POST", body: JSON.stringify(body) }),
  });
}
