import { phoneImage, publicAuthor, publicRead } from "./member-reads.ts";

export function liveMetadata(path: string) {
  return /^\/api\/public\/live-post\/[a-z0-9][a-z0-9-]{1,80}$/.test(path) ||
    /^\/api\/public\/live\/0x[0-9a-f]{64}$/.test(path);
}

/** Only these additional routes may cross the anonymous address entrance.
 * Keep the existing named page's narrower fetch policy in member-reads.ts. */
export function phoneRead(path: string) {
  if (/[\\\x00-\x1f#]/.test(path)) return;
  if (path === "/.well-known/pirate-address.json" || path.startsWith("/.well-known/pirate-address.json?")) return "proof";
  if (phoneImage(path)) return "image";
  if (publicRead(path) || publicAuthor(path) || path === "/api/live/posts" ||
      /^\/api\/public\/live-payment\/[a-f0-9]{64}$/.test(path) ||
      liveMetadata(path)) return "json";
  if (/^\/api\/public\/posts\/0x[0-9a-f]{64}\/audio$/.test(path)) return "audio";
  if (/^\/api\/media\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/playback$/.test(path)) return "video";
  const file = /^\/api\/public\/live\/0x[0-9a-f]{64}\/([^/]+)$/.exec(path)?.[1];
  if (file && /^(live|master)\.m3u8$/.test(file)) return "playlist";
  if (file && /^(init(-r[1-9]\d{0,8})?|segment-[1-9]\d{0,8})\.m4s$/.test(file)) return "segment";
}
