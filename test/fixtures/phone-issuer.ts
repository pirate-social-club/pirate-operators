import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, get } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

// The isolated ACME double understands one IP order at a time. It checks the
// profile and fetches the real HTTP-01 answer. It does not validate JWS.
export async function phoneIssuer(root: string, ip: string) {
  const openssl = (args: string[], input?: Buffer) =>
    execFileSync("/usr/bin/openssl", args, { cwd: root, input, timeout: 5000, stdio: "pipe" });
  openssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
    "-subj", "/CN=fixture.invalid", "-days", "2", "-keyout", "ca.key", "-out", "ca.pem",
    "-addext", "basicConstraints=critical,CA:TRUE"]);
  writeFileSync(join(root, "index"), "");
  writeFileSync(join(root, "serial"), "1000\n");
  writeFileSync(join(root, "issuer.cnf"), [
    "[ca]", "default_ca = test", "[test]", "database = index", "new_certs_dir = .", "serial = serial",
    "certificate = ca.pem", "private_key = ca.key", "default_md = sha256", "policy = policy",
    "unique_subject = no", "x509_extensions = leaf", "[policy]", "commonName = optional",
    "[leaf]", "basicConstraints = critical,CA:FALSE", "extendedKeyUsage = serverAuth", "subjectAltName = IP:" + ip,
  ].join("\n") + "\n");
  const state = { failing: true, failures: 0, challenges: 0, issued: 0 };
  let base = "", token = "", valid = false, pem: Buffer | undefined;
  const identifier = { type: "ip", value: ip };
  const server = createServer(async (req, res) => {
    const path = req.url;
    res.setHeader("Replay-Nonce", randomBytes(24).toString("base64url"));
    res.setHeader("Content-Type", "application/json");
    const send = (value: unknown, status = 200) => res.writeHead(status).end(JSON.stringify(value));
    let body = "";
    for await (const data of req) body += data;
    const payload = body && JSON.parse(body).payload;
    const data = payload && JSON.parse(Buffer.from(payload, "base64url").toString());
    const challenge = () => ({ type: "http-01", url: base + "/challenge", token, status: valid ? "valid" : "pending" });
    const order = () => ({ status: pem ? "valid" : valid ? "ready" : "pending", identifiers: [identifier],
      authorizations: [base + "/auth"], finalize: base + "/finalize", ...(pem && { certificate: base + "/cert" }) });
    switch (path) {
      case "/directory":
        return send({ newNonce: base + "/nonce", newAccount: base + "/account", newOrder: base + "/new",
          revokeCert: base + "/revoke", keyChange: base + "/key", meta: { profiles: { shortlived: "fixture" } } });
      case "/nonce": return res.writeHead(200).end();
      case "/account":
        res.setHeader("Location", base + "/account/1");
        return send({ status: "valid", orders: base + "/orders" }, 201);
      case "/account/1": return send({ status: "valid", orders: base + "/orders" });
      case "/new":
        assert.equal(data.profile, "shortlived");
        assert.deepEqual(data.identifiers, [identifier]);
        if (state.failing) {
          state.failures++;
          res.setHeader("Content-Type", "application/problem+json");
          return send({ type: "urn:ietf:params:acme:error:rejectedIdentifier", detail: "fixture refusal", status: 400 }, 400);
        }
        token = randomBytes(24).toString("base64url");
        valid = false;
        pem = undefined;
        res.setHeader("Location", base + "/order");
        return send(order(), 201);
      case "/order": return send(order());
      case "/auth":
        return send({ identifier, status: valid ? "valid" : "pending", challenges: [challenge()] });
      case "/challenge": {
        const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) =>
          get({ host: "127.0.0.1", headers: { Host: ip }, path: "/.well-known/acme-challenge/" + token,
            signal: AbortSignal.timeout(3000) }, resolve).once("error", reject));
        assert.equal(response.statusCode, 200);
        let answer = "";
        for await (const chunk of response) answer += chunk;
        assert(answer.startsWith(token + ".") && answer.length === token.length + 44);
        state.challenges++;
        valid = true;
        return send(challenge());
      }
      case "/finalize": {
        assert(valid);
        const csr = openssl(["req", "-inform", "DER", "-outform", "PEM"], Buffer.from(data.csr, "base64url"));
        // First leaf is already past halfway. Only the maintenance interval is
        // accelerated. The next leaf must be reused by a fresh process.
        const date = (hours: number) => new Date(Date.now() + hours * 3600000).toISOString().replace(/\D/g, "").slice(0, 14) + "Z";
        writeFileSync(join(root, "request.pem"), csr);
        pem = openssl(["ca", "-batch", "-notext", "-config", "issuer.cnf", "-startdate", date(state.issued ? -1 : -8),
          "-enddate", date(state.issued ? 20 : 2), "-in", "request.pem"]);
        state.issued++;
        return send(order());
      }
      case "/cert":
        assert(pem);
        res.setHeader("Content-Type", "application/pem-certificate-chain");
        return res.end(pem);
      default: throw Error("unexpected fixture route " + path);
    }
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  return { directory: base + "/directory", ca: readFileSync(join(root, "ca.pem")), state,
    close() { server.close(); server.closeAllConnections(); } };
}
