export const client = "/.well-known/pirate-client.json";
export const identity = "/.well-known/pirate-community.json";
const publicReads = new Set([
  client, identity, "/api/public/community", "/api/capabilities/opening", "/api/capabilities",
  "/api/feed", "/api/media/feed",
]);

export function singleSong(path: string) {
  return /^\/api\/public\/posts\/0x[0-9a-f]{64}$/.test(path);
}

export function publicAuthor(path: string) {
  return /^\/api\/public\/authors\/0x[0-9a-f]{64}(?:\/activity\?limit=20(?:&cursor=[0-9a-f]{64})?)?$/.test(path);
}

export function publicEngagement(path: string) {
  return /^\/api\/public\/posts\/0x[0-9a-f]{64}\/engagement(?:\?cursor=[0-9a-f]{64})?$/.test(path);
}

export function publicRead(path: string) {
  return publicReads.has(path) || publicEngagement(path) ||
    singleSong(path) || /^\/api\/public\/posts\/0x[0-9a-f]{64}\/proof$/.test(path) ||
    /^\/api\/public\/authors\?ids=0x[0-9a-f]{64}(?:,0x[0-9a-f]{64}){0,31}$/.test(path) ||
    /^\/api\/public\/songs\?after=0x[0-9a-f]{64}$/.test(path) ||
    /^\/api\/media\/feed\?author=0x[0-9a-f]{64}(?:&cursor=[^&#?]+)?$/.test(path) ||
    /^\/api\/media\/feed\?(?:cursor|video)=[^&#?]+$/.test(path);
}

/** Only these additional routes may cross the anonymous address entrance.
 * Keep the existing named page's narrower fetch policy above. */
export function phoneRead(path: string) {
  if (/[\\\x00-\x1f#]/.test(path)) return;
  if (path === "/.well-known/pirate-address.json" || path.startsWith("/.well-known/pirate-address.json?")) return "proof";
  if (path === "/api/public/community/avatar.jpg" || path === "/api/public/community/cover.jpg" ||
      /^\/api\/public\/posts\/0x[0-9a-f]{64}\/artwork$/.test(path)) return "image";
  if (/^\/api\/public\/authors\/0x[0-9a-f]{64}\/media\/(avatar|cover)\/[0-9a-f]{64}\.png$/.test(path)) return "image";
  if (publicRead(path) || publicAuthor(path) || path === "/api/live/posts" ||
      /^\/api\/public\/live-post\/[a-z0-9][a-z0-9-]{1,80}$/.test(path) ||
      /^\/api\/public\/live\/0x[0-9a-f]{64}$/.test(path)) return "json";
  if (/^\/api\/public\/posts\/0x[0-9a-f]{64}\/audio$/.test(path)) return "audio";
  if (/^\/api\/media\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/playback$/.test(path)) return "video";
  const file = /^\/api\/public\/live\/0x[0-9a-f]{64}\/([^/]+)$/.exec(path)?.[1];
  if (file && /^(live|master)\.m3u8$/.test(file)) return "playlist";
  if (file && /^(init(-r[1-9]\d{0,8})?|segment-[1-9]\d{0,8})\.m4s$/.test(file)) return "segment";
}
