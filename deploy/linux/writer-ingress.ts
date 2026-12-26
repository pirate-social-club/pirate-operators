/** The names of a Swarm writer that runs beside the site on one server. The
 * site's Caddy is the only one on ports 80 and 443 and hands them on. */
import assert from "node:assert/strict";
import { open } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { exact, object } from "../../packages/community/common.ts";
import type { PublicIngress } from "./public-ingress.ts";

/** Where the writer's proxy listens, on 127.0.0.1 only. */
export const WRITER_PORT = 17633;

export interface WriterIngress {
  writerHost: string;
  gatewayHost: string;
  /** The network of the site's own container, such as `172.18.0.0/16`. */
  siteNetwork: string;
  /** The one address that the writer accepts for this site. */
  siteIpv4: string;
}

const NAME = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** One private Docker network, written with its own first address. */
function siteNetwork(value: unknown): string {
  assert(typeof value === "string", "writer_site_network_invalid");
  const [, address = "", bits = ""] = /^([0-9.]+)\/(1[6-9]|2[0-9])$/.exec(value) ?? [];
  assert(isIPv4(address), "writer_site_network_invalid");
  const number = address.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);
  assert(/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(address) && number % 2 ** (32 - Number(bits)) === 0,
    "writer_site_network_invalid");
  return value;
}

export function writerIngressFrom(value: unknown, p: PublicIngress): WriterIngress {
  const row = object(value);
  exact(row, ["writerHost", "gatewayHost", "siteNetwork", "siteIpv4"]);
  const { writerHost, gatewayHost, siteIpv4 } = row;
  const used = [new URL(p.origin).hostname, p.upstreamServerName, p.hnsRedirect?.hnsHostname];
  for (const name of [writerHost, gatewayHost])
    assert(typeof name === "string" && NAME.test(name) && !used.includes(name), "writer_name_invalid");
  assert(writerHost !== gatewayHost, "writer_name_invalid");
  assert(typeof siteIpv4 === "string" && isIPv4(siteIpv4), "writer_site_address_invalid");
  assert(new URL(p.upstream).port !== String(WRITER_PORT) && ![p.httpPort, p.httpsPort].includes(WRITER_PORT),
    "separate_ingress_ports_required");
  return { writerHost: writerHost as string, gatewayHost: gatewayHost as string, siteNetwork: siteNetwork(row.siteNetwork), siteIpv4 };
}

/** Two more sites. Caddy replaces any `X-Real-IP` that a caller sends, and the
 * proxy trusts only that header. The site's container calls the server by its
 * public name but arrives from its Docker address, so only that network, and
 * only on the writer's name, gets the site's address. The proxy still asks for
 * the token. Nothing here can stop the site: a missing writer is a 502. */
export function writerSites(p: PublicIngress, w: WriterIngress, tls: string): string {
  const site = (name: string, routes: string) => `https://${name}${p.httpsPort === 443 ? "" : ":" + p.httpsPort} {
${tls}  header -Server
${routes}}
`;
  const routes = writerRoutes(w);
  return site(w.writerHost, routes.writer) + site(w.gatewayHost, routes.gateway);
}

export function writerRoutes(w: WriterIngress) {
  const proxy = (address: string, indent: string) => `${indent}reverse_proxy 127.0.0.1:${WRITER_PORT} {
${indent}  header_up X-Real-IP ${address}
${indent}}
`;
  const writer = `  @site remote_ip ${w.siteNetwork}
  handle @site {
${proxy(w.siteIpv4, "    ")}  }
  handle {
${proxy("{remote_host}", "    ")}  }
`;
  return { writer, gateway: proxy("{remote_host}", "  ") };
}

/** What the writer's own watch wrote down, and how long that counts. */
export const WRITER_ROOM_FILE = "/run/pirate-writer/room.json";
const FRESH_MS = 20 * 60_000;

/** What the writer beside this site last said of itself: room for a Live, a disk
 * that is nearly full, or "unknown" without a sound and fresh report about this
 * site, or when the proxy or its record of paid storage fails the installer's check.
 * A watch from before those checks does not name them, and still counts. */
export async function writerRoom(hostname: string, file = WRITER_ROOM_FILE, now = Date.now()): Promise<"room" | "full" | "unknown"> {
  try {
    const handle = await open(file, "r");
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(1024), 0, 1024, 0);
      const row = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")) as Record<string, unknown>;
      if (row.schema !== "pirate.writer-room/1" || row.site !== hostname || typeof row.full !== "boolean" ||
        typeof row.at !== "number" || !(Math.abs(now - row.at) < FRESH_MS)) return "unknown";
      if (row.full) return "full";
      return (row.records === undefined || row.records === true) &&
        (row.proxy === undefined || row.proxy === true) ? "room" : "unknown";
    } finally {
      await handle.close();
    }
  } catch {
    return "unknown";
  }
}
