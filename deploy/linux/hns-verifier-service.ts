// One unselected registrar process. The tunnel connector alone may reach
// these loopback listeners. Never accept a bind address from configuration.
import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { dirname } from "node:path";
import type { Duplex } from "node:stream";
import { connect } from "node:tls";
import { pathToFileURL } from "node:url";
import { privateDirectory } from "./backend-state.ts";
import { readPrivateJSON } from "./installed-records.ts";
import { createHnsVerifier } from "./hns-verifier.ts";
import { writeHnsVerifierSettings } from "./hns-verifier-settings.ts";

type Site = Parameters<typeof createHnsVerifier>[0]["site"];
type Configuration = {
  schema: "pirate.hns-verifier/1";
  cert: string;
  key: string;
  sites: {
    port: number;
    clientCa: string;
    requestKey: string;
    answerKey: string;
    site: Omit<Site, "connectTls">;
  }[];
};

function fields(row: object, required: string[], optional: string[] = []) {
  assert(row && typeof row === "object" && !Array.isArray(row));
  assert(required.every(key => Object.hasOwn(row, key)));
  assert(Object.keys(row).every(key => required.includes(key) || optional.includes(key)));
}

function unique<T>(values: Set<T>, value: T) {
  assert(!values.has(value));
  values.add(value);
}

function certificate(pem: string) {
  assert(typeof pem === "string" && /^-----BEGIN CERTIFICATE-----[a-zA-Z0-9+/=\r\n]+-----END CERTIFICATE-----$/.test(pem.trim()));
  const cert = new X509Certificate(pem);
  assert(cert.validFromDate.getTime() <= Date.now() && Date.now() < cert.validToDate.getTime());
  return cert;
}

async function listeners(file: string, connectTls: NonNullable<Site["connectTls"]>) {
  await privateDirectory(dirname(file));
  const config = await readPrivateJSON<Configuration>(file);
  fields(config, ["schema", "cert", "key", "sites"]);
  assert(config.schema === "pirate.hns-verifier/1");
  assert(Array.isArray(config.sites) && config.sites.length > 0 && config.sites.length <= 8);
  assert(typeof config.cert === "string" && typeof config.key === "string");
  const origin = new X509Certificate(config.cert);
  assert(origin.validFromDate.getTime() <= Date.now() && Date.now() < origin.validToDate.getTime());
  const cert = Buffer.from(config.cert), key = Buffer.from(config.key);
  const ports = new Set<number>(), hosts = new Set<string>(), secrets = new Set<string>(), clients = new Set<string>();
  const machine = { active: 0 };
  return config.sites.map(row => {
    fields(row, ["port", "clientCa", "requestKey", "answerKey", "site"]);
    const { port, clientCa, requestKey, answerKey, site } = row;
    assert(Number.isInteger(port) && port >= 1024 && port <= 65535);
    unique(ports, port);
    const trust = certificate(clientCa);
    assert(trust.fingerprint256 !== origin.fingerprint256);
    unique(clients, trust.fingerprint256);
    unique(secrets, requestKey);
    unique(secrets, answerKey);
    fields(site, ["hostname", "ipv4", "spkiSha256", "authorities", "primary", "secondary"],
      ["ipv6", "candidateLeafPem", "maxHeaderAgeSeconds"]);
    unique(hosts, site.hostname);
    assert(typeof site.spkiSha256 === "string");
    if (site.candidateLeafPem !== undefined) certificate(site.candidateLeafPem);
    assert(Array.isArray(site.authorities) && site.authorities.length > 0 && site.authorities.length <= 8);
    for (const authority of site.authorities) {
      fields(authority, ["ns", "host", "port"]);
      assert(Number.isInteger(authority.port) && authority.port > 0 && authority.port <= 65535);
    }
    for (const source of [site.primary, site.secondary]) fields(source, ["nodeUrl", "credential"]);
    const server = createHnsVerifier({
      cert, key, requestKey, answerKey, service: { clientCa, machine }, site: { ...site, connectTls },
    });
    return { port, server };
  });
}

export async function startHnsVerifierService(file: string, connectTls: NonNullable<Site["connectTls"]> = connect) {
  const sites = await listeners(file, connectTls).catch(() => { throw new Error("hns_service_config_invalid"); });
  const sockets = new Set<Duplex>();
  async function close() {
    const timer = setTimeout(() => {
      for (const socket of sockets) socket.destroy();
    }, 11_000);
    try {
      await Promise.all(sites.map(({ server }) => new Promise<void>(resolve => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
      })));
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    for (const { server, port } of sites) {
      server.on("connection", socket => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
      });
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
    }
    return { close };
  } catch {
    await close();
    throw new Error("hns_service_bind_failed");
  }
}

const main = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (main && process.argv[2] === "--settings") {
  try {
    assert(process.argv.length === 4, "hns_settings_refused arguments");
    console.log(JSON.stringify(await writeHnsVerifierSettings(process.argv[3]!, file => listeners(file, connect))));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
} else if (main) {
  try {
    assert(process.argv.length === 3);
    const service = await startHnsVerifierService(process.argv[2]!);
    let closing = false;
    const stop = () => {
      if (closing) return;
      closing = true;
      void service.close().catch(() => { process.exitCode = 1; });
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch {
    console.error("hns_service_start_failed");
    process.exitCode = 1;
  }
}
