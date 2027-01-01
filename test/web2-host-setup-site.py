"""Offline private setup through the durable host choices and first funding gate.

A typo, changed controller, older draft or different release must not select a
site. A lost reply on either side of the public view must not create a second
installation. The private page, journal, locks, signed records and launcher's
socket are real. Host privileges, public address observations and balance are
disposable facts. Run from the repository root with Python -IB and Node 24.
"""
import importlib.util
import io
import json
import os
from pathlib import Path
import runpy
import socket
import subprocess
import sys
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


def map_front(setup, home, front, other=None):
    # Use stock port checks only on the fixture's ephemeral ports.
    setup.release, setup.state = home / "release", home / "state"
    setup.done["verify"] = dict(plans=str(setup.state / "plans"))
    setup.writers = lambda: None
    setup.c["ports"] = dict(setup.c["ports"], front=front)
    setup.h.port_free = lambda port: port not in (front, other) or cli.Host.port_free(setup.h, port)


class Joined(BASE["PrivateSetup"]):
    def test_site(self):
        machine = Machine()
        machine.setup = self.home / "host"
        machine.library = self.home / "lib"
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
        refused("awaiting_site_login")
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
        self.assertFalse(proposal["choices"]["shared"]["discussion"])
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
        with patch.object(machine, "setup_manager", None):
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
        for other in (dict(comments=True), dict(serverIpv4="203.0.113.10"),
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
        self.check_turnover(setup, bind)
        setup = bind(resume=True)
        setup.active = lambda unit: False
        self.check_wizard(setup, bind)

    def check_turnover(self, setup, bind):
        import web2_host_setup_start as start

        host, identity = setup.h, setup.installer["installationId"]
        journal = setup.root / "steps.json"
        before = journal.read_bytes()
        map_front(setup, self.home, self.port, self.public.getsockname()[1])
        ports = setup.c["ports"]
        home = self.home / ".pirate-private-setup"
        pair = home / "pair.json"
        link = json.loads(pair.read_bytes())

        def check_session():
            result = self.request("/session", {}, Authorization="Bearer " + self.token)
            self.assertEqual(result["stage"], "pending")
            self.assertTrue(result["readOnly"])

        self.assertFalse(host.port_free(self.port))
        with setup.site_lock():
            # A stale pairing or a different installer must leave the listener alone.
            for stale in (dict(inode=link["inode"] + 1), dict(installationId="0"*32),
                          dict(pid=os.getpid()), dict(pid=float(link["pid"]))):
                first.write(pair, dict(link, **stale))
                with self.assertRaises(cli.Stop):
                    setup.clear()
                check_session()
            first.write(pair, link)
            # The stock check must still reject a different loopback listener.
            with patch.dict(ports, front=self.public.getsockname()[1]):
                with self.assertRaisesRegex(cli.Stop, "port_in_use"):
                    setup.clear()
                self.assertFalse(host.port_free(ports["front"]))
                # Even a matching inode in the user's file is insufficient.
                first.write(pair, dict(link, inode=os.fstat(self.public.fileno()).st_ino))
                with self.assertRaisesRegex(cli.Stop, first.UNSAFE):
                    setup.clear()
                self.assertFalse(host.port_free(ports["front"]))
                first.write(pair, link)
            check_session()
            with patch.object(setup, "writers", side_effect=InterruptedError):
                with self.assertRaises(InterruptedError):
                    setup.clear()
            check_session()
            self.assertTrue(setup.clear())
            check_session()
        self.assertEqual(journal.read_bytes(), before)
        self.invoke("--resume", identity)
        self.assertFalse(self.pair()["inspectOnly"])

        # Simulate the completed signing steps, then lose the host process
        # between the durable review and arming the watcher.
        host.system = self.home / "units"
        drop = host.system / (setup.units["web"] + ".d/site.conf")
        drop.parent.mkdir(parents=True)
        drop.touch()
        setup.saved = dict(review=dict(sourceHead="a"*40, artifactDigest="0x"+"9"*64, funding=[]))
        setup.done.update(review="b"*64, consent="c"*64, signed=True, ready=True,
                          identities=dict(identities=dict(communityId="0x"+"4"*64,
                                                          addresses=dict(publisher="0x"+"2"*40))))
        with self.assertRaises(InterruptedError), setup.site_lock():
            setup.record_review(start)
            self.assertTrue(host.port_free(self.port))
            self.invoke("--resume", identity, fail=True)
            raise InterruptedError
        self.assertEqual(self.invoke(status=True)["installationId"], identity)
        self.invoke("--resume", "0"*32, fail=True)
        self.assertTrue(host.port_free(self.port))
        self.invoke("--inspect", identity)
        self.assertTrue(self.pair()["inspectOnly"])
        self.save(DRAFT, 403)
        with setup.site_lock():
            draft = home / "draft.json"
            state = json.loads(draft.read_bytes())
            first.write(draft, dict(state, installationId="0"*32))
            with self.assertRaisesRegex(cli.Stop, first.UNSAFE):
                setup.record_review(start)
            first.write(draft, state)
            check_session()
            setup.record_review(start)
            with socket.socket() as wizard:
                wizard.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                wizard.bind(("127.0.0.1", self.port))
                wizard.listen()
                self.assertFalse(host.port_free(self.port))
        self.assertEqual(journal.read_bytes(), before)
        self.assertEqual(bind(resume=True).fixed, setup.fixed)
        self.invoke("--resume", identity)
        self.assertFalse(self.pair()["inspectOnly"])
        check_session()

    def check_wizard(self, setup, bind):
        import web2_host_setup_machine as machine
        from web2_host_setup_start import digest
        from web2_host_setup_supervisor import exclusive

        # Simulate the already registered, pinned host and its service manager.
        # The browser is a separate process and can only stat the registration.
        host, owner = setup.h, setup.installer
        host.system = self.home / "system"
        host.system.mkdir()
        setup.saved = {"private": "never-publish"}
        review = dict(installer=owner, installationId=setup.id, origin="https://" + DRAFT["hostname"],
                      releaseSourceHead="a"*40, signedReviewSha256=digest(setup.saved))
        record = dict(schema="pirate.setup-watcher/1", choices=setup.fixed, review=review,
                      saved=setup.saved, journal="a"*64)
        watcher = host.setup / "watcher.json"
        setup.write(setup.root / "review.json", json.dumps(review))
        manager = host.setup_manager
        view = setup.root / "private-setup.json"
        output = setup.root / "attended/session-current"
        output.parent.mkdir(mode=0o700)
        setup.write(output, "")
        setup.save("attended", {"output": str(output)})
        setup.attended = lambda: "live"
        code = "Z"*43
        front = self.home / "wizard-port"
        inode = os.fstat(self.public.fileno()).st_ino
        snapshot = dict(attended="active", web="inactive", job=False, unit=first.ATTENDED,
                        sockets=[(8789, "127.0.0.1", inode, [51])])

        def reload(stage):
            reply = self.request("/session", {}, Authorization="Bearer " + self.token)
            self.assertEqual(reply["stage"], stage)
            self.assertTrue(reply["readOnly"])
            self.assertNotIn("token", reply)
            for secret in (code, "never-publish", str(output)):
                self.assertNotIn(secret, json.dumps(reply) + view.read_text())

        def denied():
            self.request("/session", {}, 403, Authorization="Bearer " + self.token)

        # Registration can lose its reply. Reload before the manager has
        # even installed the unit, while the supervisor owns both locks.
        with setup.site_lock(), exclusive(host.setup):
            setup.write(watcher, json.dumps(record))
            reload("pending")
            self.invoke("--resume", owner["installationId"], fail=True)
        setup.write(manager.unit_path(), manager.render_unit(digest(record)), 0o644)
        with setup.site_lock(), patch.object(machine, "snapshot", return_value=snapshot), \
                patch("web2_host_setup_attended.START_SECONDS", 0):
            with self.assertRaisesRegex(cli.Stop, "attended_wizard_starting"):
                setup.attend()
            reload("pending")
            self.assertEqual(self.invoke(status=True)["installationId"], owner["installationId"])
            self.invoke("--resume", owner["installationId"], fail=True)
            extra = host.setup / "extra"
            extra.touch()
            denied()
            extra.unlink()
            self.request("/session", {}, 403, Authorization="Bearer wrong")
            output.write_text("Private pairing code: " + code + "\n")
            snapshot["attended"] = "deactivating"
            with self.assertRaises(cli.Stop):
                setup.attend()
            reload("pending")
            snapshot["attended"] = "active"
            front.write_text(str(self.public.getsockname()[1]))
            setup.attend()
        reload("wizard")
        reload("wizard")
        self.assertEqual(bind(resume=True).fixed, setup.fixed)
        self.assertEqual(watcher.stat().st_mode & 0o777, 0o600)
        self.save(DRAFT, 403)
        # A stale projection cannot outlive its front listener or boot.
        front.unlink()
        denied()
        front.write_text(str(self.public.getsockname()[1]))
        with patch.object(host, "boot_id", return_value="f"*32), setup.site_lock(), \
                patch.object(machine, "snapshot", return_value=snapshot):
            setup.attend()
        denied()
        with setup.site_lock(), patch.object(machine, "snapshot", return_value=snapshot):
            setup.attend()
        reload("wizard")
        with setup.site_lock(), patch.object(setup, "attended", side_effect=["live", "failed"]):
            with self.assertRaisesRegex(cli.Stop, "attended_service_stopped"):
                setup.attend()
        reload("pending")
        other = self.home / "other"
        watcher.rename(other)
        watcher.symlink_to(other)
        denied()
        watcher.unlink()
        watcher.hardlink_to(other)
        denied()
        watcher.unlink()
        for change in (dict(shipment="0"*64), dict(installer=dict(owner, uid=owner["uid"] + 1))):
            foreign = dict(record, choices=dict(setup.fixed, **change))
            first.write(watcher, foreign)
            setup.write(manager.unit_path(), manager.render_unit(digest(foreign)), 0o644)
            denied()
            with self.assertRaises(cli.Stop):
                bind(resume=True)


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

        # Generate a disposable offline CA + leaf certificate for real TLS 1.3 HTTPS challenge verification.
        cert_dir = self.home / "certs"
        cert_dir.mkdir(mode=0o700)
        ca_key, ca_cert = cert_dir / "ca.key", cert_dir / "ca.pem"
        leaf_key, leaf_csr, leaf_cert = cert_dir / "leaf.key", cert_dir / "leaf.csr", cert_dir / "leaf.pem"
        ext_file = cert_dir / "ext.cnf"
        ext_file.write_text("subjectAltName=DNS:community.example\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\n", encoding="utf-8")
        subprocess.run(["/usr/bin/openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
                        "-nodes", "-keyout", str(ca_key), "-out", str(ca_cert), "-days", "2", "-subj", "/CN=Test CA"],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(["/usr/bin/openssl", "req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
                        "-nodes", "-keyout", str(leaf_key), "-out", str(leaf_csr), "-subj", "/CN=community.example"],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(["/usr/bin/openssl", "x509", "-req", "-in", str(leaf_csr), "-CA", str(ca_cert),
                        "-CAkey", str(ca_key), "-CAcreateserial", "-out", str(leaf_cert), "-days", "2",
                        "-extfile", str(ext_file)],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        # Build a stand-in pinned Caddy binary that serves BOTH HTTP and delayed TLS 1.3 HTTPS
        # challenge responses, reusing persistent XDG_DATA_HOME state across retries.
        sim_caddy = self.home / "sim-caddy"
        sim_caddy.write_text(
            "#!/usr/bin/python3\n"
            "import http.server, os, pathlib, re, signal, ssl, sys, threading, time\n"
            "cfg = pathlib.Path(sys.argv[sys.argv.index('--config') + 1]).read_text()\n"
            "http_port = int(re.search(r'http_port (\\d+)', cfg)[1])\n"
            "https_port = int(re.search(r'https_port (\\d+)', cfg)[1])\n"
            "http_val, https_val = re.findall(r'respond \"([0-9a-f]{64})\" 200', cfg)\n"
            "data_dir = pathlib.Path(os.environ['XDG_DATA_HOME'])\n"
            "marker = data_dir / 'acme-account.txt'\n"
            "marker.write_text(marker.read_text() + '+reused' if marker.exists() else 'account-1')\n"
            "def make_handler(val):\n"
            "    class H(http.server.BaseHTTPRequestHandler):\n"
            "        def log_message(self, *a): pass\n"
            "        def do_GET(self):\n"
            "            if self.path == '/.well-known/pirate-site-challenge':\n"
            "                body = val.encode()\n"
            "                self.send_response(200)\n"
            "                self.send_header('Cache-Control', 'no-store')\n"
            "                self.send_header('Content-Type', 'text/plain; charset=utf-8')\n"
            "                self.send_header('Content-Length', str(len(body)))\n"
            "                self.end_headers()\n"
            "                self.wfile.write(body)\n"
            "            else:\n"
            "                self.send_response(404); self.end_headers()\n"
            "    return H\n"
            "class ReuseHTTP(http.server.HTTPServer):\n"
            "    allow_reuse_address = True\n"
            "srv_http = ReuseHTTP(('127.0.0.1', http_port), make_handler(http_val))\n"
            "def start_https():\n"
            "    time.sleep(0.35)\n"
            "    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)\n"
            "    ctx.minimum_version = ssl.TLSVersion.TLSv1_3\n"
            f"    ctx.load_cert_chain({str(leaf_cert)!r}, {str(leaf_key)!r})\n"
            "    srv_https = ReuseHTTP(('127.0.0.1', https_port), make_handler(https_val))\n"
            "    srv_https.socket = ctx.wrap_socket(srv_https.socket, server_side=True)\n"
            "    srv_https.serve_forever()\n"
            "threading.Thread(target=start_https, daemon=True).start()\n"
            "signal.signal(signal.SIGTERM, lambda *_: os._exit(0))\n"
            "srv_http.serve_forever()\n",
            encoding="utf-8",
        )
        sim_caddy.chmod(0o755)
        sim_sha = hashlib.sha256(sim_caddy.read_bytes()).hexdigest()

        # Build a tarball for fresh-server Setup.caddy() staging before setup.root exists!
        import tarfile
        caddy_tar = self.home / "caddy.tar.gz"
        with tarfile.open(caddy_tar, "w:gz") as tar:
            tar.add(sim_caddy, arcname="caddy")
        caddy_tar_bytes = caddy_tar.read_bytes()
        caddy_tar_sha = hashlib.sha256(caddy_tar_bytes).hexdigest()

        # Excessive hostname (> 54 chars -> socket path >= 104 bytes) is rejected BEFORE draft save!
        long_host = "a" * 47 + ".example"  # 55 chars
        self.assertEqual(len(long_host), 55)
        self.request("/draft", {**DRAFT, "hostname": long_host}, 400, Authorization="Bearer " + self.token)
        with self.assertRaisesRegex(cli.Stop, "choices_hostname_too_long"):
            sys.modules["web2_host_setup_choices"].parse_choices({
                "schema": "pirate.web2-host-setup/1", "hostname": long_host,
                "serverIpv4": "203.0.113.9", "features": [],
                "shipment": {"directory": str(self.inbox), "sha256": self.pin},
            })

        # Private page provides the exact trusted terminal handoff command once draft is saved.
        sess_init = self.request("/session", {}, Authorization="Bearer " + self.token)
        self.assertIn("--private-site", sess_init["handoffCommand"])
        self.assertIn(install_id, sess_init["handoffCommand"])
        self.assertIn(self.pin, sess_init["handoffCommand"])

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

        # No manually attached host.site_evidence or host.site_login! Exercise the
        # REAL production CLI entrypoint cli.main(["--private-site", ...], machine)
        # coupled with the real detached first_run.py private page (/pair, /draft,
        # /session, /login, /logout) and Host.site_evidence_post.
        self.assertFalse(hasattr(machine, "site_evidence"))
        self.assertFalse(hasattr(machine, "site_login"))
        self.assertIn(b"Sign in with MOSS", self.request())

        # Launcher fails closed via real CLI when SHARED_SERVICE is None.
        with patch.object(cli, "SHARED_SERVICE", None):
            buf_err = io.StringIO()
            with patch("sys.stderr", buf_err):
                rc = cli.main(["--private-site", str(draft_dir), str(os.getuid()), install_id,
                               str(self.inbox), self.pin, SERVICE], machine)
            self.assertEqual(rc, 1)
            self.assertEqual(json.loads(buf_err.getvalue())["error"], "shared_service_unavailable")

        dns_edits = []
        dns_txt_zone = {}
        active_login = {}
        seen_signatures = []
        seen_nonces = []
        now_box = [int(time.time()) - 30]

        def run_cli(*extra_args):
            out, err = io.StringIO(), io.StringIO()
            with patch("sys.stdout", out), patch("sys.stderr", err):
                rc = cli.main(["--private-site", str(draft_dir), str(os.getuid()), install_id,
                               str(self.inbox), self.pin, SERVICE, *extra_args], machine)
            text = out.getvalue().strip() or err.getvalue().strip()
            return rc, json.loads(text) if text else None

        def fake_post_json(origin, path, payload):
            self.assertEqual(origin, "https://service.example")
            if path == "/v1/site-evidence/login":
                req = payload["request"]
                seen_nonces.append(req["nonce"])
                out = run_issuer(
                    action="login", request=req, keys=keys,
                    issuedAt=payload["issuedAt"], expiresAt=payload["expiresAt"],
                    loginSig=payload["signature"],
                )
                active_login.clear()
                active_login.update(
                    issuedAt=payload["issuedAt"], expiresAt=payload["expiresAt"],
                    signature=payload["signature"],
                    httpBody=out["challenges"]["http"]["value"],
                    httpsBody=out["challenges"]["https"]["value"],
                )
                return out["challenges"]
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
                httpBody=active_login["httpBody"],
                httpsBody=active_login["httpsBody"],
                loginSig=active_login["signature"],
            )
            return res.get("signed")

        # Exercise REAL fresh Caddy staging (NO caddy_path override, setup.root does NOT exist yet!)
        # AND REAL HTTP + TLS 1.3 HTTPS wait_for_challenge_ready (NO wait_ready override!).
        release_mod = sys.modules["web2_host_setup_release"]
        def fake_download(url, target, expected_sha, limit=None):
            self.assertEqual(expected_sha, caddy_tar_sha)
            Path(target).write_bytes(caddy_tar_bytes)
        self.enterContext(patch.object(release_mod, "CADDY", sim_sha))
        self.enterContext(patch.object(release_mod, "CADDY_TAR", caddy_tar_sha))
        self.enterContext(patch.object(release_mod, "download", fake_download))
        self.enterContext(patch.object(site_mod, "CADDY", sim_sha))

        machine.site_challenge_options = dict(
            expected_caddy_sha256=sim_sha,
            acme_ca="https://acme.example/dir",
            acme_ca_root=ca_cert,
            http_port=http_port,
            https_port=https_port,
            bind_address="127.0.0.1",
            ready_timeout=10.0,
            poll_interval=0.05,
            evidence_attempts=2,
            evidence_retry_interval=0.05,
            now=lambda: now_box[0],
        )

        # Confirm setup.root does not exist before fresh Caddy staging & consent!
        expected_site_root = machine.setup / "community-example"
        self.assertFalse(expected_site_root.exists())

        # Step 1: First CLI call publishes pending request and asks owner to sign in on the private page.
        with patch.object(site_mod, "post_json", side_effect=fake_post_json):
            rc, report = run_cli()
            self.assertEqual(rc, 3)
            self.assertEqual(report["status"], "awaiting_site_login")
            self.assertFalse(report["expired"])

            # Step 2: Paired private page reads the root-published challenge, wallet signs
            # attempt 1 (short login that expires while DNS/ACME settles) and posts /login.
            sess1 = self.request("/session", {}, Authorization="Bearer " + self.token)
            self.assertEqual(sess1["challenge"]["requestSha256"], report["requestSha256"])
            self.assertFalse(sess1["loginSubmitted"])
            iat1, exp1 = now_box[0], now_box[0] + 10
            signed1 = run_issuer(action="login", request=sess1["challenge"]["request"], keys=keys,
                                 issuedAt=iat1, expiresAt=exp1)
            seen_signatures.append(signed1["signature"])
            login_res1 = self.request("/login", {
                "requestSha256": sess1["challenge"]["requestSha256"],
                "controller": signed1["challenges"]["controller"],
                "issuedAt": iat1,
                "expiresAt": exp1,
                "signature": signed1["signature"],
            }, Authorization="Bearer " + self.token)
            self.assertTrue(login_res1["loginSubmitted"])

            # Step 3: CLI stages fresh Caddy BEFORE setup.root exists, waits for delayed TLS 1.3 HTTPS
            # response, and pauses with awaiting_site_verification before DNS is published.
            rc, ver = run_cli()
            self.assertEqual(rc, 3)
            self.assertEqual(ver["status"], "awaiting_site_verification")
            self.assertFalse(expected_site_root.exists())
            self.assertTrue((machine.library / "community-example" / "caddy").is_file())
            sess_dns = self.request("/session", {}, Authorization="Bearer " + self.token)
            dns_shown = sess_dns["challenge"]["dns"]
            self.assertEqual(dns_shown["ipv4"], DRAFT["serverIpv4"])
            self.assertEqual(dns_shown["name"], "_pirate-site.community.example")
            # Owner publishes DNS TXT ONCE from the private page instructions.
            dns_txt_zone[dns_shown["name"]] = dns_shown["value"]
            dns_edits.append(dns_shown["value"])

            # Step 4: Login expires while DNS/ACME propagates! CLI refuses expired login,
            # preserves the pending request & DNS record, and prompts for fresh sign-in.
            now_box[0] += 15
            rc, exp_report = run_cli()
            self.assertEqual(rc, 3)
            self.assertEqual(exp_report["status"], "awaiting_site_login")
            self.assertTrue(exp_report["expired"])
            sess_exp = self.request("/session", {}, Authorization="Bearer " + self.token)
            self.assertTrue(sess_exp["challenge"]["expired"])
            self.assertEqual(sess_exp["challenge"]["dns"]["value"], dns_edits[0])

            # Step 5: Owner signs a FRESH login on the SAME pending request via /login!
            iat2, exp2 = now_box[0], now_box[0] + 120
            signed2 = run_issuer(action="login", request=sess_exp["challenge"]["request"], keys=keys,
                                 issuedAt=iat2, expiresAt=exp2)
            seen_signatures.append(signed2["signature"])
            self.assertEqual(signed2["challenges"]["dns"]["value"], dns_edits[0])
            self.request("/login", {
                "requestSha256": sess_exp["challenge"]["requestSha256"],
                "controller": signed2["challenges"]["controller"],
                "issuedAt": iat2,
                "expiresAt": exp2,
                "signature": signed2["signature"],
            }, Authorization="Bearer " + self.token)

            # Step 6: CLI succeeds with the SAME DNS record (zero second DNS edit!),
            # keeps pending-request.json intact through proposal, and prompts for terminal consent.
            rc, consent_report = run_cli()
            self.assertEqual(rc, 3)
            self.assertEqual(consent_report["status"], "awaiting_site_consent")
            confirmation = consent_report["confirmation"]
            state_dir = site_mod.challenge_state_dir(machine, "community.example")
            self.assertTrue((state_dir / "pending-request.json").exists())
            self.assertFalse(expected_site_root.exists())

            # Step 7: Operator confirms site in terminal via real CLI; confirming run reuses
            # the SAME pending request & DNS TXT (still ONE DNS edit!), durably persists choices,
            # keeps pending-request.json alive for slow setup before signing, and enters Setup.main!
            continued = []
            captured_setup = []
            def capture_main(s, *a, **kw):
                continued.append(s.fixed["shared"]["controller"])
                captured_setup.append(s)
            with patch.object(cli.Setup, "main", capture_main):
                rc, done_report = run_cli("--confirm-site", confirmation)
            self.assertEqual(rc, 0)
            self.assertEqual(continued, [signed2["challenges"]["controller"]])
            self.assertEqual(len(seen_nonces), 2)
            self.assertTrue((state_dir / "pending-request.json").exists())

            # Exercise renewal with the same paired session after the real port check.
            pending, = captured_setup
            map_front(pending, self.home, self.port)
            with pending.site_lock():
                self.assertTrue(pending.clear())

            # Step 8 (EVIDENCE-LIFETIME.md): Simulate slow Docker/image-import delay (>60s DNS TTL
            # and past login expiry!) across a restart/resume BEFORE signing:
            # - shared_settings initially gets site_not_approved from the service;
            # - refresh_site_evidence preserves the EXACT SAME pending request nonce & DNS TXT;
            # - private page accepts fresh /login during stage == "pending" (while /draft stays 403!);
            # - resuming with fresh login refreshes site evidence, enforces same controller,
            #   fetches stable settings, and signing clears pending-request.json!
            now_box[0] += 180
            resumed = cli.private_site(
                machine, draft_dir, os.getuid(), install_id,
                machine.library / "shipments" / self.pin if (machine.library / "shipments" / self.pin).exists() else self.inbox,
                self.pin, SERVICE, resume=True,
            )
            resumed.done["identities"] = {
                "identities": {
                    "communityId": "0x" + "4" * 64, "communityKey": "0x" + "5" * 64,
                    "addresses": {"publisher": "0x" + "2" * 40}, "rewardsProgramId": "0x" + "6" * 64,
                }
            }
            resumed.done["issuer"] = {"issuerDigest": "8" * 64}
            resumed.inbox.mkdir(parents=True, exist_ok=True)
            (resumed.inbox / "bootstrap-body.json").write_text(json.dumps({"files": {"service-interface.json": "9" * 64}}))

            stable_settings = '{"ok":true}'
            def fake_settings_node(self_s, script, *a, **kw):
                self.assertEqual(script, "web2-host-compose-cli.ts")
                if len(seen_nonces) < 3:
                    raise cli.Stop("command_failed", command=script, exit=1, reason="site_not_approved")
                return {"services": stable_settings, "recognition": {"ok": True}, "expiresAt": now_box[0] + 60}

            with patch.object(cli.Setup, "node", fake_settings_node):
                with self.assertRaises(cli.Stop) as slow_login:
                    resumed.shared_settings(service)
                self.assertEqual(str(slow_login.exception), "awaiting_site_login")
                self.assertTrue(slow_login.exception.report["expired"])
                self.assertEqual(slow_login.exception.report["dns"]["value"], dns_edits[0])

                # During stage == "pending", /draft stays strictly 403 while /login accepts fresh sign-in!
                self.save(DRAFT, 403)
                sess_slow = self.request("/session", {}, Authorization="Bearer " + self.token)
                self.assertEqual(sess_slow["stage"], "pending")
                self.assertTrue(sess_slow["challenge"]["expired"])
                self.assertEqual(sess_slow["challenge"]["dns"]["value"], dns_edits[0])
                self.assertEqual(sess_slow["loginExpiresAt"], exp2)
                self.assertLessEqual(sess_slow["loginExpiresAt"], now_box[0])
                iat3, exp3 = now_box[0], now_box[0] + 120
                signed3 = run_issuer(action="login", request=sess_slow["challenge"]["request"], keys=keys,
                                     issuedAt=iat3, expiresAt=exp3)
                self.assertEqual(signed3["challenges"]["dns"]["value"], dns_edits[0])
                renew_reply = self.request("/login", {
                    "requestSha256": sess_slow["challenge"]["requestSha256"],
                    "controller": signed3["challenges"]["controller"],
                    "issuedAt": iat3, "expiresAt": exp3, "signature": signed3["signature"],
                }, Authorization="Bearer " + self.token)
                self.assertTrue(renew_reply["loginSubmitted"])
                self.assertEqual(renew_reply["loginExpiresAt"], exp3)
                self.assertGreater(renew_reply["loginExpiresAt"], now_box[0])

                # Resumed shared_settings refreshes site evidence with the SAME DNS TXT and succeeds!
                resumed.shared_settings(service)
                self.assertEqual((resumed.root / "shared-services.json").read_text(), stable_settings)
                # Signing clears pending-request.json and public-challenge.json!
                site_mod.clear_pending_request(machine, "community.example")

        # Verify stage is pending on the private page and writes are closed once challenge is cleared.
        sess_after = self.request("/session", {}, Authorization="Bearer " + self.token)
        self.assertEqual(sess_after["stage"], "pending")
        self.assertTrue(sess_after["readOnly"])
        self.request("/login", {
            "requestSha256": "0" * 64, "controller": signed2["challenges"]["controller"],
            "issuedAt": iat2, "expiresAt": exp2, "signature": signed2["signature"],
        }, 403, Authorization="Bearer " + self.token)

        # 1. Expired login, terminal confirmation, AND slow-setup resume ALL kept the exact same
        #    pending request nonce, so DNS was edited ONLY ONCE!
        self.assertEqual(len(seen_nonces), 3)
        self.assertEqual(len(set(seen_nonces)), 1)
        self.assertNotEqual(seen_signatures[0], seen_signatures[1])
        self.assertEqual(len(dns_edits), 1)

        # 2. Replaying the expired login signature is refused by the real issuer.
        replayed = run_issuer(
            action="issue",
            request=sess_exp["challenge"]["request"],
            keys=keys,
            issuedAt=iat1,
            expiresAt=exp1,
            now=now_box[0],
            dnsTxt=dns_edits[0],
            httpBody=active_login["httpBody"],
            httpsBody=active_login["httpsBody"],
            loginSig=seen_signatures[0],
        )
        self.assertEqual(replayed.get("refused"), "login_expired")

        # 3. Persistent ACME state was reused across all 4 runs, ephemeral files cleared, ports released.
        self.assertEqual((state_dir / "ingress-data" / "acme-account.txt").read_text(), "account-1+reused+reused+reused")
        self.assertFalse((state_dir / "challenge.pid").exists())
        self.assertFalse((state_dir / "Caddyfile").exists())
        self.assertFalse((state_dir / "pending-request.json").exists())
        self.assertFalse(site_mod.challenge_view_path(machine, "community.example").exists())
        with socket.socket() as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("127.0.0.1", http_port))
        with socket.socket() as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("127.0.0.1", https_port))

        # 4. Invalidation on changed draft, sign-out, or changed controller forces a brand-new nonce & TXT.
        saved_state = json.loads((draft_dir / "draft.json").read_bytes())
        req1, _ = site_mod.pending_site_request(machine, service, saved_state)
        req1_same, _ = site_mod.pending_site_request(machine, service, saved_state)
        self.assertEqual(req1["nonce"], req1_same["nonce"])
        changed_state = dict(saved_state, draft=dict(saved_state["draft"], features=[]))
        req_changed, _ = site_mod.pending_site_request(machine, service, changed_state)
        self.assertNotEqual(req_changed["nonce"], req1["nonce"])
        with patch.object(site_mod, "post_json", side_effect=fake_post_json):
            site_mod.sign_out_site_evidence(machine, service, changed_state, {"schema": "pirate.web2-site-logout/1"})
        req_after_logout, _ = site_mod.pending_site_request(machine, service, changed_state)
        self.assertNotEqual(req_after_logout["nonce"], req_changed["nonce"])
        first_ctrl = run_issuer(action="login", request=req_after_logout, keys=keys,
                                issuedAt=now_box[0], expiresAt=now_box[0] + 120)["challenges"]
        second_ctrl = run_issuer(action="login", request=req_after_logout, keys=other_keys,
                                 issuedAt=now_box[0], expiresAt=now_box[0] + 120)["challenges"]
        self.assertNotEqual(first_ctrl["dns"]["value"], second_ctrl["dns"]["value"])

        # 5. Protected root shipment copy: when inbox belongs to an unprivileged UID,
        #    stage_protected_shipment verifies every digest and copies into host.library/shipments/<pin>.
        real_euid = os.geteuid()
        fake_src_uid = real_euid + 1000
        orig_path_lstat = Path.lstat
        def lstat_inbox_as_user(p):
            st = orig_path_lstat(p)
            if p == self.inbox or p.parent == self.inbox:
                return os.stat_result((st.st_mode, st.st_ino, st.st_dev, st.st_nlink,
                                       fake_src_uid, st.st_gid, st.st_size, st.st_atime, st.st_mtime, st.st_ctime))
            return st
        with patch.object(Path, "lstat", lstat_inbox_as_user):
            copied = site_mod.stage_protected_shipment(
                machine, self.inbox, fake_src_uid, self.pin, SERVICE,
                cli.Setup(machine, DRAFT).program(),
            )
        self.assertEqual(copied, machine.library / "shipments" / self.pin)
        self.assertTrue((copied / "shipment.json").is_file())
        self.assertTrue((copied / "bootstrap-body.json").is_file())
        self.assertEqual(copied.stat().st_mode & 0o777, 0o700)
        self.assertEqual((copied / "shipment.json").stat().st_mode & 0o777, 0o600)

        # 6. MOSS operator signing preflight (INTERFACE.md): verifies manifest, closureSha256,
        #    site-login purpose, and HTML digest; refuses missing purpose or tampered closure/HTML.
        signing_origin = "https://signing.central.example"
        html_bytes = b"<!doctype html><html><body>operator-signing</body></html>"
        html_sha = "0x" + hashlib.sha256(html_bytes).hexdigest()
        purposes = sorted(site_mod.OPERATOR_SIGNING_PURPOSES)
        files = [{"path": "/operator-signing", "sha256": html_sha, "contentType": "text/html"}]
        closure_sha = "0x" + site_mod.digest({
            "schema": "pirate.operator-signing-closure/1",
            "origin": signing_origin,
            "contentSecurityPolicy": site_mod.OPERATOR_SIGNING_CSP,
            "supportedPurposes": purposes,
            "files": files,
        }).hex()
        manifest_bytes = json.dumps({
            "schema": "pirate.operator-signing-manifest/1",
            "origin": signing_origin,
            "closureSha256": closure_sha,
            "supportedPurposes": purposes,
            "files": files,
        }).encode("utf-8")

        def ok_fetch(url, *, limit):
            if url.endswith("/operator-signing/manifest.json"):
                return manifest_bytes
            self.assertIn("/operator-signing?openerOrigin=", url)
            return html_bytes

        checked = site_mod.verify_signing_helper_preflight(signing_origin, closure_sha, fetch_bytes=ok_fetch)
        self.assertEqual(checked["origin"], signing_origin)
        self.assertEqual(checked["closureSha256"], closure_sha)

        # All-zero closure pin is rejected
        with self.assertRaises(cli.Stop) as zero_pin:
            site_mod.verify_signing_helper_preflight(signing_origin, "0x" + "0" * 64, fetch_bytes=ok_fetch)
        self.assertEqual(str(zero_pin.exception), "operator_signing_closure_pin_invalid")

        # Missing site-login purpose is refused
        no_site_login_purposes = [p for p in purposes if p != "site-login"]
        no_site_closure = "0x" + site_mod.digest({
            "schema": "pirate.operator-signing-closure/1",
            "origin": signing_origin,
            "contentSecurityPolicy": site_mod.OPERATOR_SIGNING_CSP,
            "supportedPurposes": no_site_login_purposes,
            "files": files,
        }).hex()
        no_site_manifest = json.dumps({
            "schema": "pirate.operator-signing-manifest/1",
            "origin": signing_origin,
            "closureSha256": no_site_closure,
            "supportedPurposes": no_site_login_purposes,
            "files": files,
        }).encode("utf-8")
        with self.assertRaises(cli.Stop) as missing_purpose:
            site_mod.verify_signing_helper_preflight(
                signing_origin, no_site_closure,
                fetch_bytes=lambda url, *, limit: no_site_manifest if url.endswith("manifest.json") else html_bytes,
            )
        self.assertEqual(str(missing_purpose.exception), "operator_signing_purpose_unsupported")

        # Tampered closure pin and tampered HTML are refused
        with self.assertRaises(cli.Stop) as bad_pin:
            site_mod.verify_signing_helper_preflight(signing_origin, "0x" + "f" * 64, fetch_bytes=ok_fetch)
        self.assertEqual(str(bad_pin.exception), "operator_signing_closure_mismatch")
        with self.assertRaises(cli.Stop) as bad_html:
            site_mod.verify_signing_helper_preflight(
                signing_origin, closure_sha,
                fetch_bytes=lambda url, *, limit: manifest_bytes if url.endswith("manifest.json") else b"tampered",
            )
        self.assertEqual(str(bad_html.exception), "operator_signing_html_digest_mismatch")

        # 7. Bounded signatures (65..16,384 bytes, including 1,921-byte ERC-8010 MOSS signature)
        #    and refusal of unsigned logout, short <65B, and oversized >16,384B signatures.
        big_moss_sig = "0x" + "ab" * 1921
        first_mod = site_mod.first
        first_mod.validate_login({
            "requestSha256": "a" * 64,
            "controller": "0x" + "1" * 40,
            "issuedAt": 1767300000,
            "expiresAt": 1767300300,
            "signature": big_moss_sig,
        })
        first_mod.validate_logout({
            "requestSha256": "a" * 64,
            "controller": "0x" + "1" * 40,
            "issuedAt": 1767300000,
            "signature": big_moss_sig,
        })
        for bad_sig in ("0x" + "ab" * 64, "0x" + "ab" * 16385):
            with self.assertRaises(cli.Stop):
                first_mod.validate_login({
                    "requestSha256": "a" * 64,
                    "controller": "0x" + "1" * 40,
                    "issuedAt": 1767300000,
                    "expiresAt": 1767300300,
                    "signature": bad_sig,
                })
        with self.assertRaises(cli.Stop):
            first_mod.validate_logout({"requestSha256": "a" * 64})
        # Rendered first_run page uses MOSS popup protocol with zero window.ethereum, zero inline SIWE formatter,
        # explicit [hidden]{display:none!important} rule, and fresh-login check on expired challenges
        page_text = first_mod.PAGE.decode("utf-8")
        self.assertNotIn("window.ethereum", page_text)
        self.assertNotIn("personal_sign", page_text)
        self.assertNotIn("wants you to sign in", page_text)
        self.assertIn("[hidden]{display:none!important}", page_text)
        self.assertIn("pirate.web2-moss-window/1", page_text)
        self.assertIn("pirate.web2-site-login-request/1", page_text)


def interrupted(write):
    def save(setup, path, *args, **kwargs):
        if path.name == "private-setup.json":
            raise OSError("lost reply")
        return write(setup, path, *args, **kwargs)
    return save


if __name__ == "__main__":
    unittest.main()
