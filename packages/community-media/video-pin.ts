import type { PrivateKeyAccount } from "viem/accounts";
import { canonical, hashJson, insist } from "../community/common.ts";
import type { CommunityConfig } from "../community/config-manifest.ts";
import type { PinIntent } from "../community/ipfs.ts";

export const VIDEO_PIN_PATH = "/v1/owner-releases/video";
/** Where the site asks whether the storage in use has a published video or song
 * audio file. It changes nothing and reads nothing from the chain. */
export const VIDEO_HELD_PATH = "/v1/owner-releases/video/held";
export const VIDEO_PIN_LIMIT = 32 * 1024 * 1024 + 8196;
export type VideoRole = "video" | "manifest" | "hidden";
export type HeldRole = "video" | "audio";

/** What a question or request about a pinned file is bound to. None of it
 * changes while a site is installed, so checking it needs no read from the chain. */
export type VideoPinSite = Pick<CommunityConfig, "communityId" | "postsContract" | "publisher"> & {
  readonly app: Pick<CommunityConfig["app"], "origin">;
};

export function videoPinScope(
  config: VideoPinSite,
  postId: string,
  role: VideoRole | HeldRole,
) {
  return {
    schema: "pirate.video-pin/1",
    communityId: config.communityId,
    postsContract: config.postsContract,
    origin: config.app.origin,
    postId,
    role,
  };
}

export async function videoPinRequest(
  config: VideoPinSite,
  signer: PrivateKeyAccount,
  postId: string,
  role: VideoRole | HeldRole,
  intent: PinIntent,
  bytes?: Uint8Array,
  action: "pin" | "remove" | "held" = bytes ? "pin" : "remove",
) {
  insist(action === "held" || role !== "audio", "video_pin_invalid");
  const scope = videoPinScope(config, postId, role);
  const message = {
    scope,
    intent,
    action,
    expiresAt: Date.now() + 120000,
  };
  const signature = await signer.signMessage({ message: hashJson(message) });
  const header = new TextEncoder().encode(canonical({ message, signature }));
  const body = new Uint8Array(4 + header.length + (bytes?.length ?? 0));
  new DataView(body.buffer).setUint32(0, header.length);
  body.set(header, 4);
  if (bytes) body.set(bytes, header.length + 4);
  return new Request(config.app.origin + (action === "held" ? VIDEO_HELD_PATH : VIDEO_PIN_PATH), {
    method: "POST",
    body,
    redirect: "manual",
  });
}
