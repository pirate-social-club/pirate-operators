"""Offline private setup through the durable host choices and first funding gate.

A typo, changed controller, older draft or different release must not select a
site. A lost reply on either side of the public view must not create a second
installation. The private page, journal, locks, signed records and launcher's
socket are real. Host privileges, public address observations and balance are
disposable facts. Run from the repository root with Python -IB and Node 24.
"""
import importlib.util
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import patch

BASE = runpy.run_path(str(Path(__file__).with_name("web2-host-setup-first-run.py")))
LINUX, SERVICE, DRAFT = (BASE[k] for k in ("LINUX", "SERVICE", "DRAFT"))
spec = importlib.util.spec_from_file_location("launcher", LINUX / BASE["CLI"])
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)
import web2_host_setup_first_run as first


# The offline issuer uses the existing sign-in text, login verifier and
# installed record format. No real account, DNS or provider is involved.
ISSUER = """
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { signRecord } from "./deploy/linux/installed-records.ts";
import { ordinarySignInMessage } from "./packages/community/ordinary-sign-in.ts";
import { verifyLoginOffline } from "./harness/login-verifier.ts";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
const input = JSON.parse(readFileSync(0));
if (!input.request) {
    const pair = generateKeyPairSync("ed25519");
    console.log(JSON.stringify({account:generatePrivateKey(),
        key:pair.privateKey.export({type:"pkcs8",format:"der"}).toString("base64"),
        trust:{keyId:"offline",spki:pair.publicKey.export({type:"spki",format:"der"}).toString("base64")}}));
} else {
    const {request,keys,change} = input;
    const wallet = privateKeyToAccount(keys.account);
    const message = ordinarySignInMessage(request.origin, wallet.address, request.nonce, Date.now());
    const proof = await wallet.signMessage({message});
    if (!await verifyLoginOffline(wallet.address,message,proof)) throw Error("sign in failed");
    const issuedAt = Math.floor(Date.now()/1000);
    const body = {schema:"pirate.web2-site-evidence/1", request, issuedAt, expiresAt:issuedAt+120,
        controller:wallet.address.toLowerCase(), nameControlled:true, reachable:true, ...change};
    console.log(JSON.stringify(signRecord(body, keys.trust, Buffer.from(keys.key,"base64"))));
}
"""


def issue(**fields):
    return json.loads(subprocess.check_output(["node", "--input-type=module", "-e", ISSUER],
                                             input=json.dumps(fields).encode(), timeout=30))


class Machine(cli.Host):
    def check(self):
        pass

    def identity(self):
        return {}

    def resident(self):
        return "pirate"

    def root(self, *args, **kwargs):
        raise AssertionError("unexpected host effect")


class Joined(BASE["PrivateSetup"]):
    def test_site(self):
        machine = Machine()
        machine.setup = self.home / "host"
        draft = self.home / ".pirate-private-setup"
        keys = issue()
        args = [machine, draft, os.getuid(), None, self.inbox, None, SERVICE]
        # The host compares every part to its actual release inventory.
        files = cli.Setup(machine, DRAFT).program()
        files["service-interface.json"] = BASE["digest"](
            runpy.run_path(str(LINUX.parents[1] / "installer/fixture.py"))["SERVICE"])
        body = json.dumps(dict(sourceHead="a"*40, files=files)).encode()
        (self.inbox / "bootstrap-body.json").write_bytes(body)
        index = json.loads((self.inbox / "shipment.json").read_bytes())
        index["files"]["bootstrap-body.json"] = dict(size=len(body), sha256=BASE["digest"](body))
        for name in index["files"]:
            (self.inbox / name).touch()
        data = json.dumps(index).encode()
        (self.inbox / "shipment.json").write_bytes(data)
        for file in self.inbox.iterdir():
            file.chmod(0o600)
        self.pin = args[5] = BASE["digest"](data)
        self.invoke()
        self.pair()
        self.save(dict(DRAFT, controller="0x"+"1"*40), 400)
        self.save(dict(DRAFT, hostname="typo.example", comments=False))
        args[3] = self.invoke(status=True)["installationId"]
        self.enterContext(patch.object(first, "ROOT_UID", os.getuid()))
        self.enterContext(patch.object(first, "listeners", lambda: []))

        def bind(**options):
            return cli.private_site(*args, **options)

        def refused(code, **options):
            with self.assertRaises(cli.Stop) as failure:
                bind(**options)
            self.assertEqual(str(failure.exception), code)
            return failure.exception.report

        refused("shared_service_unavailable")
        self.enterContext(patch.object(cli, "SHARED_SERVICE", dict(origin="https://service.example", trust=keys["trust"])))
        refused("site_evidence_unavailable")
        with patch.object(first, "listeners", lambda: [(443, 7)]):
            refused("pending_operation_conflict")
        archive = self.inbox / "release-primary.tar"
        archive.write_bytes(b"changed")
        refused("shipment_size_mismatch")
        archive.write_bytes(b"")
        archive.chmod(0o666)
        refused("shipment_file_unsafe")
        archive.chmod(0o600)
        original = args[3]
        args[3] = "0" * 32
        refused(first.UNSAFE)
        args[3] = original
        change = {}
        def observe(request):
            self.assertEqual(request["chainId"], 6343)
            return issue(request=request, keys=keys, change=change)
        machine.site_evidence = observe
        typo = refused("awaiting_site_consent")
        self.assertEqual(typo["choices"]["hostname"], "typo.example")
        self.save(DRAFT)
        for override in (dict(nameControlled=False), dict(reachable=False), dict(expiresAt=0),
                         dict(controller="0x"+"0"*40), dict(request={})):
            change = override
            refused("site_evidence_invalid")
        change = {}
        with patch.object(machine, "site_evidence", lambda req: dict(observe(req), signature="A"*86)):
            refused("site_evidence_invalid")
        refused("site_consent_mismatch", confirmation=typo["confirmation"])
        proposal = refused("awaiting_site_consent")
        self.assertTrue(proposal["choices"]["shared"]["discussion"])
        self.assertFalse(machine.setup.exists())
        approved = proposal["confirmation"]
        change = dict(controller="0x"+"1"*40)
        refused("site_consent_mismatch", confirmation=approved)
        change = {}
        self.assertFalse(machine.setup.exists())
        with patch.object(cli.Setup, "write", autospec=True, side_effect=interrupted(cli.Setup.write)):
            with self.assertRaisesRegex(OSError, "lost reply"):
                bind(confirmation=approved)
        site = machine.setup / "community-example"
        self.assertEqual(list(machine.setup.iterdir()), [site])
        before = (site / "steps.json").read_bytes()
        self.invoke(status=True, fail=True)
        self.save(DRAFT, 403)
        # Local recovery needs neither another sign-in nor a fresh service reply.
        del machine.site_evidence
        setup = bind(resume=True)
        self.assertEqual(setup.fixed["shared"], proposal["choices"]["shared"])
        self.assertEqual(setup.fixed["shipment"], self.pin)
        self.assertEqual(setup.fixed["installer"], dict(uid=os.getuid(), installationId=original,
                                                       shipmentSha256=self.pin))
        with self.assertRaisesRegex(cli.Stop, "host_join_unavailable"):
            setup.main()
        with patch.object(machine, "arm_setup_start", create=True):
            (site / "steps.json").write_text(json.dumps(dict(json.loads(before), permanentStart={"phase": "starting"})))
            with self.assertRaisesRegex(cli.Stop, "pending_operation_conflict"):
                bind(resume=True).main()
            (site / "steps.json").write_bytes(before)
        view = json.loads((site / "private-setup.json").read_bytes())
        self.assertEqual(view, dict(json.loads((draft / "draft.json").read_bytes()),
                                    unit="pirate-web2-attended.service", stage="pending"))
        self.assertEqual(self.invoke(status=True)["installationId"], args[3])
        self.invoke("--inspect", args[3])
        self.assertEqual(self.pair()["stage"], "pending")
        self.save(dict(DRAFT, comments=False), 403)
        self.assertEqual(bind(resume=True).fixed, setup.fixed)
        self.assertEqual((site / "steps.json").read_bytes(), before)
        saved = json.loads((draft / "draft.json").read_bytes())
        first.write(draft / "draft.json", dict(saved, installationId="0"*32))
        args[3] = "0"*32
        refused("installer_mismatch", resume=True)
        args[3] = original
        first.write(draft / "draft.json", saved)
        for other in (dict(comments=False), dict(serverIpv4="203.0.113.10"),
                      dict(hostname="other.example"), dict(features=[])):
            first.write(draft / "draft.json", dict(json.loads((draft / "draft.json").read_bytes()),
                                                  draft=dict(DRAFT, **other)))
            self.invoke(status=True, fail=True)
            with self.assertRaises(cli.Stop):
                bind(resume=True)
        self.assertEqual(list(machine.setup.iterdir()), [site])
        self.assertEqual((site / "steps.json").read_bytes(), before)

        first.write(draft / "draft.json", saved)
        setup = bind(resume=True)
        # A site choice by itself is insufficient to open registration.
        setup.active = lambda unit: False
        setup.attended = lambda: "inactive"
        setup.balances = lambda: [dict(name="publisher", balanceWei="0", funded=False, chainId=6343)]
        with self.assertRaisesRegex(cli.Stop, "registration_not_ready"):
            setup.attend()
        self.assertNotIn("attended", setup.done)


class Permanent(unittest.TestCase):
    def test_zero_publisher_blocks_cutover(self):
        # Even a confirmed activation and matching signed receipt cannot cut over.
        fixture = runpy.run_path(str(LINUX / "setup-start/test_start.py"))
        import web2_host_setup_start as start
        with tempfile.TemporaryDirectory() as folder:
            host = fixture["Fixture"](Path(folder))
            host.rows = [dict(fixture["ROW"], funded=False, balanceWei="0")]
            with self.assertRaisesRegex(fixture["Stop"], "balance_unconfirmed"):
                start.advance(host.record(), host)
            self.assertEqual(host.effects, [])
            self.assertTrue(host.out.exists())


class ChallengeCaddy(BASE["PrivateSetup"]):
    def test_challenge_only_caddy_reuses_acme_state_resumes_expired_login_and_releases_ports(self):
        import hashlib
        import http.client
        import socket
        import time
        import web2_host_setup_site as site_mod

        def free_port():
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                return sock.getsockname()[1]

        # Real Node issuer computing canonicalDigest({ purpose, requestSha256, controller })
        # and verifying ordinarySignInMessage + fresh login expiry (no constant TXT values).
        real_issuer_js = """
import { readFileSync } from "node:fs";
import { getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { canonicalDigest, signRecord } from "./deploy/linux/installed-records.ts";
import { ordinarySignInMessage } from "./packages/community/ordinary-sign-in.ts";
import { verifyLoginOffline } from "./harness/login-verifier.ts";

const input = JSON.parse(readFileSync(0, "utf8"));
const { action, request, keys, issuedAt, expiresAt, now, dnsTxt, httpBody, httpsBody, loginSig } = input;
const wallet = privateKeyToAccount(keys.account);
const controller = wallet.address.toLowerCase();
const requestSha256 = canonicalDigest(request);
const challenge = (purpose) => canonicalDigest({ purpose, requestSha256, controller });

if (action === "login") {
  const message = ordinarySignInMessage(request.origin, getAddress(controller), request.nonce, issuedAt * 1000);
  const signature = loginSig ?? await wallet.signMessage({ message });
  if (!await verifyLoginOffline(getAddress(controller), message, signature)) throw Error("login_invalid");
  console.log(JSON.stringify({
    signature,
    challenges: {
      schema: "pirate.web2-site-challenges/1",
      requestSha256,
      controller,
      issuedAt,
      expiresAt,
      dns: { recordType: "TXT", name: "_pirate-site." + request.draft.hostname, value: challenge("pirate.web2-site-dns/1") },
      http: { url: "http://" + request.draft.hostname + "/.well-known/pirate-site-challenge", value: challenge("pirate.web2-site-http/1") },
      https: { url: "https://" + request.draft.hostname + "/.well-known/pirate-site-challenge", value: challenge("pirate.web2-site-https/1") },
    },
  }));
} else if (action === "issue") {
  const message = ordinarySignInMessage(request.origin, getAddress(controller), request.nonce, issuedAt * 1000);
  const ok = await verifyLoginOffline(getAddress(controller), message, loginSig);
  if (!ok || !(issuedAt <= now && now < expiresAt && expiresAt <= issuedAt + 300)) {
    console.log(JSON.stringify({ refused: "login_expired" }));
    process.exit(0);
  }
  if (dnsTxt !== challenge("pirate.web2-site-dns/1")
      || httpBody !== challenge("pirate.web2-site-http/1")
      || httpsBody !== challenge("pirate.web2-site-https/1")) {
    console.log(JSON.stringify({ refused: "challenge_mismatch" }));
    process.exit(0);
  }
  const body = {
    schema: "pirate.web2-site-evidence/1",
    request,
    issuedAt: now,
    expiresAt: Math.min(expiresAt, now + 120),
    controller,
    nameControlled: true,
    reachable: true,
  };
  console.log(JSON.stringify({ signed: signRecord(body, keys.trust, Buffer.from(keys.key, "base64")) }));
}
"""

        def run_issuer(**fields):
            return json.loads(subprocess.check_output(
                ["node", "--input-type=module", "-e", real_issuer_js],
                input=json.dumps(fields).encode(), timeout=30,
            ))

        machine = Machine()
        machine.library = self.home / "lib"
        machine.setup = self.home / "host"
        machine.library.mkdir(mode=0o755)
        draft_dir = self.home / ".pirate-private-setup"
        # Prepare verified release shipment for the real cli.private_site (bind) driver.
        files = cli.Setup(machine, DRAFT).program()
        files["service-interface.json"] = BASE["digest"](
            runpy.run_path(str(LINUX.parents[1] / "installer/fixture.py"))["SERVICE"])
        body_bytes = json.dumps(dict(sourceHead="a" * 40, files=files)).encode()
        (self.inbox / "bootstrap-body.json").write_bytes(body_bytes)
        index = json.loads((self.inbox / "shipment.json").read_bytes())
        index["files"]["bootstrap-body.json"] = dict(size=len(body_bytes), sha256=BASE["digest"](body_bytes))
        for name in index["files"]:
            (self.inbox / name).touch()
        shipment_bytes = json.dumps(index).encode()
        (self.inbox / "shipment.json").write_bytes(shipment_bytes)
        for file in self.inbox.iterdir():
            file.chmod(0o600)
        self.pin = BASE["digest"](shipment_bytes)
        self.invoke()
        self.pair()
        self.save(DRAFT)
        install_id = self.invoke(status=True)["installationId"]
        self.enterContext(patch.object(first, "ROOT_UID", os.getuid()))
        self.enterContext(patch.object(first, "listeners", lambda: []))

        # Simulated pinned Caddy executable: parses the challenge-only Caddyfile,
        # persists ACME account state under XDG_DATA_HOME, and serves only
        # /.well-known/pirate-site-challenge on the configured loopback HTTP port.
        sim_caddy = machine.library / "caddy"
        sim_caddy.write_text(
            "#!/usr/bin/python3\n"
            "import http.server, os, pathlib, re, signal, sys\n"
            "cfg = pathlib.Path(sys.argv[sys.argv.index('--config') + 1]).read_text()\n"
            "port = int(re.search(r'http_port (\\d+)', cfg)[1])\n"
            "value = re.search(r'respond \"([0-9a-f]{64})\" 200', cfg)[1]\n"
            "data = pathlib.Path(os.environ['XDG_DATA_HOME'])\n"
            "acct = data / 'acme-account.txt'\n"
            "if not acct.exists(): acct.write_text('account-1')\n"
            "else: acct.write_text(acct.read_text() + '+reused')\n"
            "class H(http.server.BaseHTTPRequestHandler):\n"
            "    def log_message(self, *a): pass\n"
            "    def do_GET(self):\n"
            "        if self.path == '/.well-known/pirate-site-challenge':\n"
            "            body = value.encode()\n"
            "            self.send_response(200)\n"
            "            self.send_header('Cache-Control', 'no-store')\n"
            "            self.send_header('Content-Type', 'text/plain; charset=utf-8')\n"
            "            self.send_header('Content-Length', str(len(body)))\n"
            "            self.end_headers()\n"
            "            self.wfile.write(body)\n"
            "        else:\n"
            "            self.send_response(404); self.end_headers()\n"
            "srv = http.server.HTTPServer(('127.0.0.1', port), H)\n"
            "signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))\n"
            "srv.serve_forever()\n",
            encoding="utf-8",
        )
        sim_caddy.chmod(0o755)
        sim_sha = hashlib.sha256(sim_caddy.read_bytes()).hexdigest()

        # Default pin check refuses any unpinned binary.
        with self.assertRaisesRegex(cli.Stop, "caddy_digest_mismatch"):
            site_mod.verify_pinned_caddy(sim_caddy)

        # Rendered Caddyfile stays strictly challenge-only with TLS 1.3 and ACME.
        rendered = site_mod.render_challenge_caddyfile(
            hostname="community.example",
            http_value="a" * 64,
            https_value="b" * 64,
            data_directory=self.home / "data",
            acme_ca="https://acme.example/dir",
            acme_ca_root=self.home / "ca.pem",
            http_port=8080,
            https_port=8443,
            bind_address="127.0.0.1",
        )
        self.assertIn("protocols tls1.3", rendered)
        self.assertIn("strict_sni_host on", rendered)
        self.assertIn("auto_https disable_redirects", rendered)
        self.assertIn('acme_ca "https://acme.example/dir"', rendered)
        self.assertIn("header Cache-Control no-store", rendered)
        self.assertNotIn("tls internal", rendered)
        self.assertNotIn("reverse_proxy", rendered)

        http_port = free_port()
        https_port = free_port()
        keys = issue()
        other_keys = issue()
        service = dict(origin="https://service.example", trust=keys["trust"])
        self.enterContext(patch.object(cli, "SHARED_SERVICE", service))

        # No manually attached host.site_evidence! Exercise the real bind() ->
        # controller() -> observe_with_challenge_caddy() -> Host.site_evidence_post path.
        self.assertFalse(hasattr(machine, "site_evidence"))

        dns_edits = []
        dns_txt_zone = {}
        active_login = {}
        seen_signatures = []
        seen_nonces = []
        observed_http = []
        now_box = [int(time.time())]

        def wait_http(proc, _data_dir, _caddyfile):
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                self.assertIsNone(proc.poll())
                try:
                    conn = http.client.HTTPConnection("127.0.0.1", http_port, timeout=1)
                    conn.request("GET", "/.well-known/pirate-site-challenge")
                    res = conn.getresponse()
                    body = res.read().decode()
                    conn.close()
                    if res.status == 200 and res.getheader("Cache-Control") == "no-store":
                        observed_http.append(body)
                        return
                except OSError:
                    time.sleep(0.05)
            raise AssertionError("challenge caddy did not become ready")

        def site_login(req):
            seen_nonces.append(req["nonce"])
            attempt = len(seen_nonces)
            # Attempt 1 simulates a short login that expires while DNS/ACME settles.
            # Attempt 2 signs a fresh login at a newer timestamp on the SAME pending request.
            issued_at = now_box[0] - 20 if attempt == 1 else now_box[0]
            expires_at = issued_at + 10 if attempt == 1 else issued_at + 120
            out = run_issuer(
                action="login", request=req, keys=keys,
                issuedAt=issued_at, expiresAt=expires_at,
            )
            seen_signatures.append(out["signature"])
            active_login.clear()
            active_login.update(
                issuedAt=issued_at, expiresAt=expires_at, signature=out["signature"],
                httpsBody=out["challenges"]["https"]["value"],
            )
            return out["challenges"]

        def prepare_dns(challenges):
            # Owner edits DNS ONLY if the TXT record does not already match.
            name = challenges["dns"]["name"]
            val = challenges["dns"]["value"]
            if dns_txt_zone.get(name) != val:
                dns_txt_zone[name] = val
                dns_edits.append(val)

        def fake_post_json(origin, path, payload):
            self.assertEqual(origin, "https://service.example")
            if path == "/v1/site-evidence/logout":
                active_login.clear()
                return {"ok": True}
            self.assertEqual(path, "/v1/site-evidence")
            res = run_issuer(
                action="issue",
                request=payload,
                keys=keys,
                issuedAt=active_login["issuedAt"],
                expiresAt=active_login["expiresAt"],
                now=now_box[0],
                dnsTxt=dns_txt_zone.get("_pirate-site." + payload["draft"]["hostname"]),
                httpBody=observed_http[-1],
                httpsBody=active_login["httpsBody"],
                loginSig=active_login["signature"],
            )
            return res.get("signed")

        machine.site_login = site_login
        machine.site_challenge_options = dict(
            caddy_path=sim_caddy,
            expected_caddy_sha256=sim_sha,
            prepare_dns=prepare_dns,
            acme_ca="https://acme.example/dir",
            http_port=http_port,
            https_port=https_port,
            bind_address="127.0.0.1",
            wait_ready=wait_http,
            now=lambda: now_box[0],
        )
        # Patch only the network transport inside Host.site_evidence_post (post_json).
        with patch.object(site_mod, "post_json", side_effect=fake_post_json):
            with self.assertRaises(cli.Stop) as consent:
                cli.private_site(machine, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE)
            self.assertEqual(str(consent.exception), "awaiting_site_consent")

        # 1. Expired login forced a fresh signature on the SAME pending request nonce,
        #    so the real issuer returned the identical DNS TXT digest and DNS was edited ONLY ONCE!
        self.assertEqual(len(seen_nonces), 2)
        self.assertEqual(seen_nonces[0], seen_nonces[1])
        self.assertNotEqual(seen_signatures[0], seen_signatures[1])
        self.assertEqual(len(dns_edits), 1)
        self.assertEqual(len(observed_http), 2)
        self.assertEqual(observed_http[0], observed_http[1])

        # 2. Replaying the expired login signature is refused by the real issuer.
        replayed = run_issuer(
            action="issue",
            request=site_mod.site_request(service, json.loads((draft_dir / "draft.json").read_bytes())),
            keys=keys,
            issuedAt=now_box[0] - 20,
            expiresAt=now_box[0] - 10,
            now=now_box[0],
            dnsTxt=dns_edits[0],
            httpBody=observed_http[0],
            httpsBody=active_login["httpsBody"],
            loginSig=seen_signatures[0],
        )
        self.assertEqual(replayed.get("refused"), "login_expired")

        # 3. Persistent ACME state was reused, ephemeral files cleared, ports released.
        state_dir = site_mod.challenge_state_dir(machine, "community.example")
        self.assertEqual((state_dir / "ingress-data" / "acme-account.txt").read_text(), "account-1+reused")
        self.assertFalse((state_dir / "challenge.pid").exists())
        self.assertFalse((state_dir / "Caddyfile").exists())
        self.assertFalse((state_dir / "pending-request.json").exists())
        self.assertFalse(machine.setup.exists())
        with socket.socket() as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("127.0.0.1", http_port))

        # 4. Invalidation on changed draft, sign-out, or changed controller forces a brand-new nonce & TXT.
        saved_state = json.loads((draft_dir / "draft.json").read_bytes())
        req1, _ = site_mod.pending_site_request(machine, service, saved_state)
        req1_same, _ = site_mod.pending_site_request(machine, service, saved_state)
        self.assertEqual(req1["nonce"], req1_same["nonce"])
        # Changed draft (e.g. comments flipped) rotates nonce immediately.
        changed_state = dict(saved_state, draft=dict(saved_state["draft"], comments=False))
        req_changed, _ = site_mod.pending_site_request(machine, service, changed_state)
        self.assertNotEqual(req_changed["nonce"], req1["nonce"])
        # Sign-out clears pending request and forces a new nonce.
        with patch.object(site_mod, "post_json", side_effect=fake_post_json):
            site_mod.sign_out_site_evidence(machine, service, changed_state, {"schema": "pirate.web2-site-logout/1"})
        req_after_logout, _ = site_mod.pending_site_request(machine, service, changed_state)
        self.assertNotEqual(req_after_logout["nonce"], req_changed["nonce"])
        # Changed controller cannot reuse prior challenge and rotates nonce.
        first_ctrl = run_issuer(action="login", request=req_after_logout, keys=keys,
                                issuedAt=now_box[0], expiresAt=now_box[0] + 120)["challenges"]
        second_ctrl = run_issuer(action="login", request=req_after_logout, keys=other_keys,
                                 issuedAt=now_box[0], expiresAt=now_box[0] + 120)["challenges"]
        self.assertNotEqual(first_ctrl["dns"]["value"], second_ctrl["dns"]["value"])


def interrupted(write):
    def save(setup, path, *args, **kwargs):
        if path.name == "private-setup.json":
            raise OSError("lost reply")
        return write(setup, path, *args, **kwargs)
    return save


if __name__ == "__main__":
    unittest.main()
