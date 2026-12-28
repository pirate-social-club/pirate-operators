import { communityOrigin, memberFetch } from "../live/member-service.ts";

// A grant identifies a resource on the canonical community. It never
// selects the destination of a private request.
export function guideAudio(url: URL, init?: RequestInit) {
  if (url.href !== communityOrigin + url.pathname ||
    !/^\/api\/public\/posts\/0x[a-f0-9]{64}\/audio$/.test(url.pathname))
    throw Error("dance_guide_target_changed");
  return memberFetch(url.pathname, init);
}

export async function memberClip(url: URL, signal: AbortSignal, lifetime = signal) {
  if (url.href !== communityOrigin + url.pathname ||
    !/^\/api\/media\/[a-f0-9-]{36}\/playback$/.test(url.pathname))
    throw Error("dance_playback_grant_invalid");
  const response = await memberFetch(url.pathname, { signal });
  if (!response.ok || response.headers.get("content-type") !== "video/mp4")
    throw Object.assign(Error("dance_review_media_unavailable"), { status: response.status });
  const file = await response.blob();
  signal.throwIfAborted();
  lifetime.throwIfAborted();
  const local = URL.createObjectURL(file);
  lifetime.addEventListener("abort", () => URL.revokeObjectURL(local), { once: true });
  return local;
}
