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
  return /^\/api\/public\/posts\/0x[0-9a-f]{64}\/engagement(?:\?(?:cursor=[0-9a-f]{64}|view=vote))?$/.test(path);
}

export function publicRead(path: string) {
  return publicReads.has(path) || publicEngagement(path) ||
    singleSong(path) || /^\/api\/public\/posts\/0x[0-9a-f]{64}\/(proof|karaoke)$/.test(path) ||
    /^\/api\/public\/authors\?ids=0x[0-9a-f]{64}(?:,0x[0-9a-f]{64}){0,31}$/.test(path) ||
    /^\/api\/public\/songs\?after=0x[0-9a-f]{64}$/.test(path) ||
    /^\/api\/media\/feed\?author=0x[0-9a-f]{64}(?:&cursor=[^&#?]+)?$/.test(path) ||
    /^\/api\/media\/feed\?(?:cursor|video)=[^&#?]+$/.test(path);
}

// Home needs only the picture rules. Keep the Live metadata and media
// classifiers in the player and entrance bundles.
export function phoneImage(path: string) {
  return path === "/api/public/community/avatar.jpg" || path === "/api/public/community/cover.jpg" ||
    /^\/api\/public\/posts\/0x[0-9a-f]{64}\/artwork$/.test(path) ||
    /^\/api\/public\/authors\/0x[0-9a-f]{64}\/media\/(avatar|cover)\/[0-9a-f]{64}\.png$/.test(path);
}
