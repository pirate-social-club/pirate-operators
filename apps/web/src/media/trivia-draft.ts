import { geniusURL } from "../../../../packages/community/trivia-jobs.ts";
import type { CommunitySongDraft } from "./community-song-controller.ts";

// One optional sidecar per scoped saved song. A restore can refill a field,
// never authorize a delivery. Neither storage failure nor corrupt data can
// prevent a song from posting.
export function triviaDraft(draft: CommunitySongDraft) {
  const key = "trivia-draft/" + JSON.stringify([draft.communityId, draft.accountId, draft.authorId]);
  const identity = JSON.stringify([draft.requestId, draft.bodyDigest]);
  function read() {
    try {
      const data = JSON.parse(localStorage.getItem(key) ?? "null");
      if (data?.identity === identity && typeof data.url === "string") return geniusURL(data.url);
    } catch { /* Optional. */ }
  }
  function save(url?: string) {
    try {
      if (url) localStorage.setItem(key, JSON.stringify({ identity, url }));
      else if (read()) localStorage.removeItem(key);
    } catch { /* Optional. */ }
  }
  return { read, save };
}
