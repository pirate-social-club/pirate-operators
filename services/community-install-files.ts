// What a phone reads to put this community on its home screen: a web app
// manifest and PNG icons drawn from the community's own signed picture.
import { Buffer } from "node:buffer";
import jpeg from "jpeg-js";
import { encodeProfilePng } from "../packages/community-profile/png.ts";

type Color = readonly [red: number, green: number, blue: number];
/** The colour at a point of the square icon, both coordinates from 0 to 1. */
type Picture = { at(x: number, y: number): Color; edge: Color };

const base = "/api/public/community/";
const background = "#0a0a0a"; // The page's own theme-color.
const icons: Record<string, { size: number; purpose?: "any" | "maskable" }> = {
  "icon-192.png": { size: 192, purpose: "any" },
  "icon-512.png": { size: 512, purpose: "any" },
  "icon-maskable-512.png": { size: 512, purpose: "maskable" },
  "apple-touch-icon.png": { size: 180 },
};

function manifest(name: string) {
  return JSON.stringify({
    id: "/",
    name,
    short_name: name,
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: background,
    theme_color: background,
    icons: Object.entries(icons).flatMap(([file, { size, purpose }]) =>
      purpose ? [{ src: base + file, sizes: `${size}x${size}`, type: "image/png", purpose }] : []),
  });
}

/** A plain ring and dot for a community that has no picture. */
const neutral: Picture = {
  edge: [10, 10, 10],
  at(x, y) {
    const distance = Math.hypot(x - 0.5, y - 0.5);
    const inside = (radius: number) => Math.min(1, Math.max(0, (radius - distance) * 180 + 0.5));
    const shade = Math.round(10 + 235 * (inside(0.34) - inside(0.26) + inside(0.13)));
    return [shade, shade, shade];
  },
};

function communityPicture(encoded: string): Picture {
  const { width, height, data } = jpeg.decode(Buffer.from(encoded, "base64"), {
    useTArray: true,
    maxResolutionInMP: 1,
    maxMemoryUsageInMB: 32,
  });
  // The middle square, as the page itself crops the picture.
  const side = Math.min(width, height);
  const left = (width - side) / 2;
  const top = (height - side) / 2;
  const pixel = (x: number, y: number, channel: number) =>
    data[(Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x))) * 4 + channel]!;
  const at = (x: number, y: number): Color => {
    const px = left + x * side - 0.5, py = top + y * side - 0.5;
    const x0 = Math.floor(px), y0 = Math.floor(py), fx = px - x0, fy = py - y0;
    const mix = (channel: number) => Math.round(
      (pixel(x0, y0, channel) * (1 - fx) + pixel(x0 + 1, y0, channel) * fx) * (1 - fy) +
      (pixel(x0, y0 + 1, channel) * (1 - fx) + pixel(x0 + 1, y0 + 1, channel) * fx) * fy);
    return [mix(0), mix(1), mix(2)];
  };
  // The average border colour continues the picture where a mask needs a margin.
  const total = [0, 0, 0], steps = 64;
  for (let i = 0; i < steps; i++) {
    const along = (i + 0.5) / steps;
    for (const color of [at(along, 0), at(along, 1), at(0, along), at(1, along)])
      color.forEach((value, channel) => { total[channel]! += value; });
  }
  const [red, green, blue] = total.map((value) => Math.round(value / (steps * 4)));
  return { at, edge: [red!, green!, blue!] };
}

function draw(picture: Picture, size: number, maskable: boolean) {
  const pixels = Buffer.alloc(size * size * 4, 255);
  // Launchers may cut a maskable icon to the middle circle, 80% across.
  const scale = maskable ? 0.8 : 1;
  for (let row = 0; row < size; row++)
    for (let column = 0; column < size; column++) {
      const x = ((column + 0.5) / size - 0.5) / scale + 0.5;
      const y = ((row + 0.5) / size - 0.5) / scale + 0.5;
      const inside = x >= 0 && x <= 1 && y >= 0 && y <= 1;
      pixels.set(inside ? picture.at(x, y) : picture.edge, (row * size + column) * 4);
    }
  return encodeProfilePng({ width: size, height: size, pixels });
}

// One Worker serves one community, so its few icons are drawn once.
let drawn: { avatar: string | undefined; files: Map<string, Buffer> } | undefined;
function icon(file: string, avatar: string | undefined) {
  if (!drawn || drawn.avatar !== avatar) drawn = { avatar, files: new Map() };
  const kept = drawn.files.get(file);
  if (kept) return kept;
  const { size, purpose } = icons[file]!;
  const png = draw(avatar ? communityPicture(avatar) : neutral, size, purpose === "maskable");
  drawn.files.set(file, png);
  return png;
}

/** Null when the request is for something else. */
export function communityInstallFile(
  request: Request,
  community: { name: string; avatar?: string | undefined },
  security: Headers,
): Response | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const { pathname, search } = new URL(request.url);
  if (search || !pathname.startsWith(base)) return null;
  const file = pathname.slice(base.length);
  const isManifest = file === "app.webmanifest";
  if (!isManifest && !Object.hasOwn(icons, file)) return null;
  const headers = new Headers(security);
  headers.set("content-type", isManifest ? "application/manifest+json" : "image/png");
  if (request.method === "HEAD") return new Response(null, { headers });
  return new Response(
    isManifest ? manifest(community.name) : new Uint8Array(icon(file, community.avatar)),
    { headers },
  );
}
