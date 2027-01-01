"""Offline verification of deploy/linux/web2-host-setup/readiness.py against actual producer contracts.

Runs real local TLS/HTTPS servers on 127.0.0.1 with disposable OpenSSL certificates,
the actual startPairedOperator proxy from deploy/linux/bootstrap-local-target.ts on
Node 24 (with and without ownerLink enabled), real production-schema local host
records (no fake input files), and start.reconcile() end-to-end.
No external calls, servers, credentials, or mutations.
Run from the repository root with Node 24 on PATH:
    /usr/bin/python3 -IB test/web2-host-setup-readiness.py -v
"""
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import types
import unittest

ROOT = Path(__file__).resolve().parent.parent
LINUX = ROOT / "deploy/linux"
CLI_PATH = LINUX / "web2-host-setup-cli.py"
READINESS_PATH = LINUX / "web2-host-setup/readiness.py"
OPEN_SOURCE = LINUX / "web2-upgrade-host/open.py"

cli_spec = importlib.util.spec_from_file_location("web2_host_setup_cli_readiness_test", CLI_PATH)
cli = importlib.util.module_from_spec(cli_spec)
cli_spec.loader.exec_module(cli)

if "web2_host_setup_readiness" not in sys.modules:
    data = READINESS_PATH.read_bytes()
    if "readiness" in cli.PARTS:
        assert hashlib.sha256(data).hexdigest() == cli.PARTS["readiness"], "readiness pin mismatch"
    mod = sys.modules["web2_host_setup_readiness"] = types.ModuleType("web2_host_setup_readiness")
    mod.__file__ = str(READINESS_PATH)
    exec(compile(data, mod.__file__, "exec"), mod.__dict__)

import web2_host_setup_readiness as readiness  # noqa: E402
import web2_host_setup_start as start  # noqa: E402
from web2_host_setup_base import Stop  # noqa: E402

HOSTNAME = "community.example"
SITE = "community-example"
ORIGIN = f"https://{HOSTNAME}"
COMMUNITY = "0x" + "4" * 64
ONCHAIN_INSTALL = "0x" + "9" * 64
OTHER_ONCHAIN_INSTALL = "0x" + "8" * 64
PLAN_ID = "web2-" + "1" * 64
OTHER_PLAN_ID = "web2-" + "9" * 64
PROFILE_HASH = "0x" + "b" * 64
OTHER_PROFILE_HASH = "0x" + "7" * 64
PUBLISHER = "0x" + "2" * 40
CONTROLLER = "0x" + "1" * 40
DIRECTORY = "0x" + "3" * 40
POSTS = "0x" + "5" * 40
PAYMENTS = "0x" + "6" * 40
LEARNING = "0x" + "7" * 40
MOD_SIGNER = "0x" + "8" * 40
ADMISSION_SHA = "0x" + "a" * 64
SOURCE_HEAD = "c" * 40
SOURCE_DIGEST = "0x" + "c" * 64
ARTIFACT = "0x" + "d" * 64
HOST_FINGERPRINT = "0x" + "f" * 64
DURABLE_SCOPE = "scope-1"
COMMITMENT = "e" * 64
CONSENT = "f" * 64
PLAN_DIGEST = "1" * 64
ACTIVATION_DIGEST = "2" * 64
RECEIPT_HEX = "0x" + "e" * 64
SHIPMENT = "a" * 64
DROP_SHA = "b" * 64
AGENT_SHA = "c" * 64
WEB_SHA = "d" * 64
BOOT_ID = "0" * 32
ATTENDED_OP = "web2-service-" + "a" * 36
PERMANENT_OP = "web2-service-" + "b" * 36
NOW = 1_800_000_000


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def make_tls_material(directory: Path, cn: str):
    """Generate a disposable CA and leaf cert for `cn` using /usr/bin/openssl."""
    ca_key = directory / f"ca-{cn}.key"
    ca_crt = directory / f"ca-{cn}.crt"
    srv_key = directory / f"srv-{cn}.key"
    srv_csr = directory / f"srv-{cn}.csr"
    srv_crt = directory / f"srv-{cn}.crt"
    ext = directory / f"ext-{cn}.cnf"
    ext.write_text(f"subjectAltName=DNS:{cn}\nextendedKeyUsage=serverAuth\n")
    subprocess.run(
        ["/usr/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
         "-keyout", str(ca_key), "-out", str(ca_crt), "-days", "2",
         "-subj", f"/CN=Test CA {cn}"],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    subprocess.run(
        ["/usr/bin/openssl", "req", "-newkey", "rsa:2048", "-nodes",
         "-keyout", str(srv_key), "-out", str(srv_csr),
         "-subj", f"/CN={cn}"],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    subprocess.run(
        ["/usr/bin/openssl", "x509", "-req", "-in", str(srv_csr),
         "-CA", str(ca_crt), "-CAkey", str(ca_key), "-CAcreateserial",
         "-out", str(srv_crt), "-days", "2", "-extfile", str(ext)],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    return ca_crt, srv_crt, srv_key


def community_config(revision=1, **overrides):
    cfg = {
        "schema": "pirate.community-config/4",
        "chainId": 6343,
        "directory": DIRECTORY,
        "communityId": COMMUNITY,
        "communityKey": "0x" + "1" * 64,
        "installationId": ONCHAIN_INSTALL,
        "configurationRevision": revision,
        "postsContract": POSTS,
        "controller": CONTROLLER,
        "publisher": PUBLISHER,
        "operatorPayments": PAYMENTS,
        "learningRecords": LEARNING,
        "app": {"label": "Community", "origin": ORIGIN},
        "feed": {"endpoint": f"{ORIGIN}/api/feed", "signingKeyId": "key-1"},
        "policies": {
            "admission": {"version": "1", "sha256": ADMISSION_SHA},
            "moderationSigner": MOD_SIGNER,
        },
        "publisherRevocations": [],
    }
    cfg.update(overrides)
    return cfg


def health_response(**overrides):
    row = {
        "schema": "pirate.community-application/1",
        "planId": PLAN_ID,
        "profileHash": PROFILE_HASH,
        "infrastructure": "provisioned",
        "firstSong": "not_ready",
        "firstSongRefreshing": False,
        "firstSongCheck": "unchecked",
        "signIn": "available",
        "creatorConnection": "unavailable",
    }
    row.update(overrides)
    return row


def public_community_response(**overrides):
    row = {
        "communityId": COMMUNITY,
        "name": "Community",
        "description": "Songs released by this community.",
        "lang": "en",
        "dir": "ltr",
        "revision": 1,
        "posts": [],
    }
    row.update(overrides)
    return row


def feed_response(**overrides):
    row = {
        "schema": "pirate.community-feed/1",
        "communityId": COMMUNITY,
        "posts": [],
    }
    row.update(overrides)
    return row


def inspect_report(operation=PERMANENT_OP, revision=1, **overrides):
    holder = {"lifetime": "alive", "uid": 1000, "hostPid": 61}
    report = {
        "schema": "pirate.web2-host-inspect/1",
        "inspectedAt": NOW * 1000,
        "readOnly": True,
        "chainReadEnabled": False,
        "installation": {
            "installationId": SITE,
            "generation": 1,
            "origin": ORIGIN,
            "communityId": COMMUNITY,
            "durableScope": DURABLE_SCOPE,
            "releaseSourceHead": SOURCE_HEAD,
            "releaseArtifactDigest": ARTIFACT,
            "configurationRevision": {
                "planRevision": 1,
                "activeRevision": revision,
                "source": "web2-private-practice-activation.json" if revision == 2 else "web2-original.json",
            },
        },
        "policy": {"activeAtInspection": True, "admission": {"activeAtInspection": True}},
        "publisher": {"address": PUBLISHER},
        "journals": {
            "upgradeJournal": {"present": False},
            "restoreJournal": {"present": False},
            "wizardOriginal": {
                "present": True,
                "initializedMarkerPresent": True,
                "markerValid": True,
                "phase": "running",
                "registrationState": "consumed",
                "hasReselection": False,
            },
        },
        "leases": {
            "controlLock": {
                "present": True,
                "ownerKind": "web2-service",
                "installationIdMatch": True,
                "operationId": operation,
                "holder": holder,
            },
            "operationLeases": [
                {
                    "installationIdMatch": True,
                    "operationId": operation,
                    "holder": holder,
                }
            ],
            "maintenanceGuard": {"present": False},
        },
        "ownerWindow": {
            "activationGrant": {
                "present": True,
                "status": "active",
                "managedProfileGeneration": 1,
                "validFrom": NOW - 60,
                "expiresAt": NOW + 3600,
            }
        },
        "application": {"status": "no_open_stop", "failure": None},
    }
    report.update(overrides)
    return report


def _write_private(path: Path, doc: dict, mode=0o600):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(doc))
    path.chmod(mode)


def write_installed_host_files(
    root: Path,
    *,
    site=SITE,
    origin=ORIGIN,
    community_id=COMMUNITY,
    chain_installation_id=ONCHAIN_INSTALL,
    plan_id=PLAN_ID,
    profile_hash=PROFILE_HASH,
    source_head=SOURCE_HEAD,
    source_digest=SOURCE_DIGEST,
    artifact_digest=ARTIFACT,
    revision=1,
    include_open_cmd=True,
):
    """Write the real production-schema installed files (no fake sidecar inputs)."""
    state = root / "state"
    service_dir = state / "service"
    secrets_dir = service_dir / "service-secrets"
    plans_dir = state / "plans"
    admission_dir = state / "admission"
    commands_dir = root / "commands"
    for d in (service_dir, secrets_dir, plans_dir, admission_dir, commands_dir):
        d.mkdir(parents=True, exist_ok=True)

    trust = {"keyId": "host-1", "spki": "test-spki"}
    release_rec = {
        "schema": "pirate.local-signed-record/1",
        "keyId": "host-1",
        "body": {
            "schema": "pirate.web2-bootstrap-release/1",
            "root": str(root / "release"),
            "sourceHead": source_head,
            "sourceDigest": source_digest,
            "artifactDigest": artifact_digest,
        },
        "signature": "00",
    }
    runtime_file = service_dir / "web2-runtime-profile.json"
    _write_private(runtime_file, {
        "schema": "pirate.linux-web2-runtime/1",
        "installationId": site,
        "frontPort": 8789,
        "innerPort": 8790,
    })
    install_file = service_dir / "web2-local-installation.json"
    _write_private(install_file, {
        "schema": "pirate.web2-local-installation/1",
        "release": release_rec,
        "trust": trust,
        "runtimeProfileFile": str(runtime_file),
    })

    admission_file = admission_dir / "web2-host-admission.json"
    binding_policy = {
        "schema": "pirate.local-signed-record/1",
        "keyId": "host-1",
        "body": {
            "schema": "pirate.web2-runtime-binding-policy/1",
            "installationId": site,
            "hostFingerprint": HOST_FINGERPRINT,
            "bootstrapArtifactDigest": artifact_digest,
            "bootstrapSourceDigest": source_digest,
            "bindingDirectory": str(plans_dir),
            "currentAdmissionFile": str(admission_file),
            "graph": {
                "installationId": site,
                "durableScope": DURABLE_SCOPE,
                "stateRoots": {"configuration": str(plans_dir)},
                "applicationBindings": [
                    {"name": "APPLICATION_PROFILE_HASH", "text": profile_hash},
                ],
            },
        },
        "signature": "00",
    }
    _write_private(secrets_dir / "backend.json", {
        "schema": "pirate.production-web2-bootstrap/1",
        "installationId": site,
        "controlDirectory": str(state / "control"),
        "wizardDirectory": str(state / "wizard"),
        "bootstrap": release_rec,
        "trust": trust,
        "bindingPolicy": binding_policy,
    })

    cfg = community_config(
        revision=1,
        communityId=community_id,
        installationId=chain_installation_id,
        app={"label": "Community", "origin": origin},
    )
    _write_private(plans_dir / "web2-original.json", {
        "schema": "pirate.local-signed-record/1",
        "keyId": "host-1",
        "body": {
            "schema": "pirate.linux-web2-install-plan/1",
            "installationId": site,
            "generation": 1,
            "planId": plan_id,
            "durableScope": DURABLE_SCOPE,
            "hostFingerprint": HOST_FINGERPRINT,
            "releaseArtifactDigest": artifact_digest,
            "draft": {
                "deployment": {"planId": plan_id},
                "enrollment": {
                    "communityId": community_id,
                    "installationId": chain_installation_id,
                },
                "configuration": cfg,
            },
        },
        "signature": "00",
    })
    _write_private(admission_file, {
        "schema": "pirate.local-signed-record/1",
        "keyId": "host-1",
        "body": {
            "schema": "pirate.linux-web2-host-admission/1",
            "installationId": site,
            "communityId": community_id,
            "directoryInstallationId": chain_installation_id,
        },
        "signature": "00",
    })
    if revision == 2:
        _write_private(admission_dir / "web2-private-practice-activation.json", {
            "schema": "pirate.local-signed-record/1",
            "keyId": "host-1",
            "body": {
                "schema": "pirate.web2-private-practice-activation/1",
                "installationId": site,
                "communityId": community_id,
                "planId": plan_id,
                "configurationRevision": 2,
            },
            "signature": "00",
        })

    if include_open_cmd:
        open_dst = commands_dir / "community-open"
        open_dst.write_bytes(OPEN_SOURCE.read_bytes())
        open_dst.chmod(0o755)

    return install_file, commands_dir


class ActualPairedProxy:
    """Runs the actual deploy/linux/bootstrap-local-target.ts startPairedOperator on Node 24."""

    RUNNER = """
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { startPairedOperator } from "./deploy/linux/bootstrap-local-target.ts";

const opts = JSON.parse(process.argv[1]);
let nowMs = 1_800_000_000_000;
const paired = await startPairedOperator({
  installationId: opts.installationId,
  frontPort: opts.frontPort,
  innerPort: opts.innerPort,
  setup: "linux-web2",
  siteRuns: true,
  pairingSecret: randomBytes(32),
  pairingNonceDirectory: opts.nonceDir,
  clock: { now: () => nowMs, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) },
  ...(opts.withOwnerLink ? { ownerLink: () => { throw new Error("owner_link_no_request"); } } : {}),
  assertHeld: async () => {},
  createRuntime: async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
    });
    return {
      server,
      listen: (port) => new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      }),
      close: () => new Promise((resolve) => server.close(() => resolve())),
    };
  },
});
if (opts.expired) {
  nowMs += 25 * 60 * 60 * 1000;
}
console.log(JSON.stringify({ ready: true, frontPort: opts.frontPort }));
process.stdin.resume();
process.stdin.on("end", async () => {
  await paired.close();
  process.exit(0);
});
"""

    def __init__(self, nonce_dir: Path, *, with_owner_link=True, expired=False):
        node = shutil.which("node")
        assert node is not None, "Node 24 must be on PATH to run actual startPairedOperator proxy"
        self.front_port = free_port()
        self.inner_port = free_port()
        while self.inner_port == self.front_port:
            self.inner_port = free_port()
        payload = json.dumps({
            "installationId": SITE,
            "frontPort": self.front_port,
            "innerPort": self.inner_port,
            "nonceDir": str(nonce_dir),
            "withOwnerLink": with_owner_link,
            "expired": expired,
        })
        self.proc = subprocess.Popen(
            [node, "--input-type=module", "-e", self.RUNNER, payload],
            cwd=str(ROOT),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        line = self.proc.stdout.readline()
        if not line:
            err = self.proc.stderr.read()
            raise RuntimeError(f"startPairedOperator failed to start: {err}")
        info = json.loads(line)
        assert info.get("ready") is True

    def close(self):
        if self.proc.poll() is None:
            try:
                self.proc.stdin.close()
            except OSError:
                pass
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()


class LocalHttpsServer:
    """Disposable local HTTPS server on 127.0.0.1 serving community-application routes."""

    def __init__(self, srv_crt: Path, srv_key: Path):
        self.requests = []
        self.routes = {
            "/.well-known/pirate-community.json": lambda: (200, "application/json", json.dumps(community_config()).encode()),
            "/health": lambda: (200, "application/json", json.dumps(health_response()).encode()),
            "/api/public/community": lambda: (200, "application/json", json.dumps(public_community_response()).encode()),
            "/api/feed": lambda: (200, "application/json", json.dumps(feed_response()).encode()),
        }
        parent = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                parent.requests.append((
                    "GET", self.path, self.headers.get("Host"),
                    self.headers.get("Cookie"), self.headers.get("Authorization"),
                ))
                fn = parent.routes.get(self.path)
                if fn is None:
                    self.send_response(404)
                    self.end_headers()
                    return
                res = fn()
                status, ctype, body = res[0], res[1], res[2]
                extra = res[3] if len(res) > 3 else {}
                self.send_response(status)
                if ctype:
                    self.send_header("Content-Type", ctype)
                for k, v in extra.items():
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(certfile=str(srv_crt), keyfile=str(srv_key))
        self.server.socket = ctx.wrap_socket(self.server.socket, server_side=True)
        self.port = self.server.server_address[1]
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self._thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self._thread.join(timeout=2)


class DummyHost:
    def __init__(self, ca_file, commands_dir):
        self.public_ca = ca_file
        self.commands = commands_dir


class DummySetup:
    def __init__(self, report_fn, install_file, *, hostname=HOSTNAME, features=None, extra_choices=None):
        self.id = hostname.replace(".", "-")
        self.c = {
            "hostname": hostname,
            "ports": {"front": 8789, "inner": 8790},
            "shared": {"controller": CONTROLLER},
            "features": list(features or []),
        }
        if extra_choices:
            self.c.update(extra_choices)
        self.done = {"provisioned": {"installation": str(install_file)}}
        self._report_fn = report_fn

    def node(self, script, *args, **kwargs):
        assert script == "web2-host-inspect-cli.ts"
        assert kwargs.get("installed") is True
        return self._report_fn()


class ReadinessTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmpdir = tempfile.TemporaryDirectory()
        base = Path(cls.tmpdir.name)
        cls.ca_crt, cls.srv_crt, cls.srv_key = make_tls_material(base, HOSTNAME)
        cls.other_ca, cls.other_crt, cls.other_key = make_tls_material(base, "other.example")
        cls.nonce_dir = base / "nonces"
        cls.nonce_dir.mkdir()
        cls.proxy_with_link = ActualPairedProxy(cls.nonce_dir, with_owner_link=True, expired=False)
        cls.proxy_with_link_expired = ActualPairedProxy(cls.nonce_dir, with_owner_link=True, expired=True)
        cls.proxy_without_link_expired = ActualPairedProxy(cls.nonce_dir, with_owner_link=False, expired=True)

    @classmethod
    def tearDownClass(cls):
        cls.proxy_with_link.close()
        cls.proxy_with_link_expired.close()
        cls.proxy_without_link_expired.close()
        cls.tmpdir.cleanup()

    def setUp(self):
        self.case_dir = tempfile.TemporaryDirectory()
        self.install_file, self.commands_dir = write_installed_host_files(Path(self.case_dir.name))
        self.https = LocalHttpsServer(self.srv_crt, self.srv_key)
        self.host = DummyHost(self.ca_crt, self.commands_dir)

    def tearDown(self):
        self.https.close()
        self.case_dir.cleanup()

    def probe(self, setup=None, operation=PERMANENT_OP, *, host=None, front_port=None):
        s = setup or DummySetup(lambda: inspect_report(operation=operation), self.install_file)
        return readiness.public(
            host or self.host, s, operation,
            https_port=self.https.port,
            front_port=self.proxy_with_link.front_port if front_port is None else front_port,
            timeout=5.0,
        )

    def test_happy_path_rev1_with_actual_proxy_and_read_only_invariants(self):
        result = self.probe()
        self.assertEqual(result, {
            "installationId": SITE,
            "origin": ORIGIN,
            "communityId": COMMUNITY,
            "releaseSourceHead": SOURCE_HEAD,
            "releaseArtifactDigest": ARTIFACT,
            "revision": 1,
            "operationId": PERMANENT_OP,
            "infrastructure": "provisioned",
            "signIn": "available",
            "signedOut": True,
            "ownerAccess": True,
        })
        self.assertEqual(
            [r[1] for r in self.https.requests],
            ["/.well-known/pirate-community.json", "/health", "/api/public/community", "/api/feed"],
        )
        for method, _path, host_hdr, cookie, auth in self.https.requests:
            self.assertEqual(method, "GET")
            self.assertEqual(host_hdr, HOSTNAME)
            self.assertIsNone(cookie)
            self.assertIsNone(auth)

    def test_happy_path_rev2_with_actual_expired_proxy_and_pinned_open_command(self):
        with tempfile.TemporaryDirectory() as d:
            install_rev2, cmds_rev2 = write_installed_host_files(Path(d), revision=2)
            self.https.routes["/.well-known/pirate-community.json"] = (
                lambda: (200, "application/json", json.dumps(community_config(revision=2)).encode())
            )
            s = DummySetup(lambda: inspect_report(operation=PERMANENT_OP, revision=2), install_rev2, features=["dance"])
            result = self.probe(
                s, host=DummyHost(self.ca_crt, cmds_rev2),
                front_port=self.proxy_with_link_expired.front_port,
            )
            self.assertEqual(result["revision"], 2)
            self.assertTrue(result["signedOut"])
            self.assertTrue(result["ownerAccess"])

    def test_different_well_formed_chain_installation_plan_and_profile_fail_closed(self):
        """Different well-formed bytes32 installationId, planId, and profileHash must fail closed."""
        # 1. Different well-formed bytes32 on-chain installationId in /.well-known/pirate-community.json
        self.https.routes["/.well-known/pirate-community.json"] = (
            lambda: (200, "application/json", json.dumps(community_config(installationId=OTHER_ONCHAIN_INSTALL)).encode())
        )
        with self.assertRaises(Stop) as err:
            self.probe()
        self.assertEqual(err.exception.report["error"], "public_readiness_unproved")

        # Restore well-known config.
        self.https.routes["/.well-known/pirate-community.json"] = (
            lambda: (200, "application/json", json.dumps(community_config()).encode())
        )

        # 2. Different well-formed planId in /health
        self.https.routes["/health"] = (
            lambda: (200, "application/json", json.dumps(health_response(planId=OTHER_PLAN_ID)).encode())
        )
        with self.assertRaises(Stop) as err:
            self.probe()
        self.assertEqual(err.exception.report["error"], "public_readiness_unproved")

        # 3. Different well-formed profileHash in /health
        self.https.routes["/health"] = (
            lambda: (200, "application/json", json.dumps(health_response(profileHash=OTHER_PROFILE_HASH)).encode())
        )
        with self.assertRaises(Stop) as err:
            self.probe()
        self.assertEqual(err.exception.report["error"], "public_readiness_unproved")

        # 4. Admission directoryInstallationId disagrees with web2-original.json
        self.https.routes["/health"] = (
            lambda: (200, "application/json", json.dumps(health_response()).encode())
        )
        adm_path = Path(self.case_dir.name) / "state/admission/web2-host-admission.json"
        adm = json.loads(adm_path.read_text())
        adm["body"]["directoryInstallationId"] = OTHER_ONCHAIN_INSTALL
        adm_path.write_text(json.dumps(adm))
        with self.assertRaises(Stop) as err:
            self.probe()
        self.assertEqual(err.exception.report["error"], "public_readiness_unproved")

    def test_actual_proxy_with_and_without_owner_link_and_independent_requirement(self):
        """Prove against actual startPairedOperator that 403 alone cannot distinguish ownerLink,
        so read-only owner readiness requires the independent pinned community-open command."""
        # Confirm both actual expired proxies (with and without ownerLink) return the identical
        # read-only GET / 403 operator_authorization_required response.
        responses = []
        for port in (self.proxy_with_link_expired.front_port, self.proxy_without_link_expired.front_port):
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                conn.request("GET", "/", headers={"Host": f"localhost:{port}"})
                resp = conn.getresponse()
                responses.append((
                    resp.status,
                    resp.getheader("Cache-Control"),
                    resp.getheader("Referrer-Policy"),
                    json.loads(resp.read()),
                ))
            finally:
                conn.close()
        self.assertEqual(responses[0], responses[1])
        self.assertEqual(responses[0][0], 403)
        self.assertEqual(responses[0][3], {"error": "operator_authorization_required"})

        # Independent requirement: without pinned community-open, even a live 200 or 403 proxy fails ownerAccess!
        with tempfile.TemporaryDirectory() as d:
            install_no_cmd, cmds_empty = write_installed_host_files(Path(d), include_open_cmd=False)
            s = DummySetup(lambda: inspect_report(), install_no_cmd)
            h_no_cmd = DummyHost(self.ca_crt, cmds_empty)
            self.assertFalse(self.probe(s, host=h_no_cmd, front_port=self.proxy_with_link.front_port)["ownerAccess"])
            self.assertFalse(self.probe(s, host=h_no_cmd, front_port=self.proxy_with_link_expired.front_port)["ownerAccess"])
            self.assertFalse(self.probe(s, host=h_no_cmd, front_port=self.proxy_without_link_expired.front_port)["ownerAccess"])

            # Tampered community-open (wrong SHA-256) also fails ownerAccess!
            (cmds_empty / "community-open").write_bytes(OPEN_SOURCE.read_bytes() + b"\n# tampered\n")
            (cmds_empty / "community-open").chmod(0o755)
            self.assertFalse(self.probe(s, host=h_no_cmd, front_port=self.proxy_with_link_expired.front_port)["ownerAccess"])

        # Closed port fails ownerAccess even when community-open is valid.
        self.assertFalse(self.probe(front_port=free_port())["ownerAccess"])

    def test_wrong_site_origin_community_publisher_controller_or_tls_cert_fails_closed(self):
        self.https.routes["/.well-known/pirate-community.json"] = (
            lambda: (200, "application/json", json.dumps(community_config(app={"label": "Other", "origin": "https://other.example"})).encode())
        )
        with self.assertRaises(Stop):
            self.probe()

        self.https.routes["/.well-known/pirate-community.json"] = (
            lambda: (200, "application/json", json.dumps(community_config(communityId="0x" + "f" * 64)).encode())
        )
        with self.assertRaises(Stop):
            self.probe()

        self.https.routes["/.well-known/pirate-community.json"] = (
            lambda: (200, "application/json", json.dumps(community_config(publisher="0x" + "f" * 40)).encode())
        )
        with self.assertRaises(Stop):
            self.probe()

        self.https.routes["/.well-known/pirate-community.json"] = (
            lambda: (200, "application/json", json.dumps(community_config(controller="0x" + "f" * 40)).encode())
        )
        with self.assertRaises(Stop):
            self.probe()

        # Wrong TLS server certificate hostname must fail closed, not return None.
        wrong_tls = LocalHttpsServer(self.other_crt, self.other_key)
        try:
            with self.assertRaises(Stop) as err:
                readiness.public(
                    DummyHost(self.other_ca, self.commands_dir),
                    DummySetup(lambda: inspect_report(), self.install_file),
                    PERMANENT_OP,
                    https_port=wrong_tls.port,
                    front_port=self.proxy_with_link.front_port,
                    timeout=5.0,
                )
            self.assertEqual(err.exception.report["error"], "public_readiness_unproved")
        finally:
            wrong_tls.close()

    def test_wrong_release_and_wrong_revision_fail_closed(self):
        # Release digest mismatch between inspect report and local web2-local-installation.json
        bad_rel = inspect_report()
        bad_rel["installation"]["releaseArtifactDigest"] = "0x" + "0" * 64
        with self.assertRaises(Stop):
            self.probe(DummySetup(lambda: bad_rel, self.install_file))

        # Mismatched configurationRevision (well-known says 1, local activeRevision says 2)
        with tempfile.TemporaryDirectory() as d:
            install_rev2, cmds_rev2 = write_installed_host_files(Path(d), revision=2)
            s_rev2 = DummySetup(lambda: inspect_report(revision=2), install_rev2, features=["dance"])
            with self.assertRaises(Stop):
                self.probe(s_rev2, host=DummyHost(self.ca_crt, cmds_rev2))

        # Boolean configurationRevision (True == 1 in Python) must be rejected.
        self.https.routes["/.well-known/pirate-community.json"] = (
            lambda: (200, "application/json", json.dumps(community_config(configurationRevision=True)).encode())
        )
        with self.assertRaises(Stop):
            self.probe()

    def test_wrong_lease_fails_closed(self):
        with self.assertRaises(Stop):
            self.probe(DummySetup(lambda: inspect_report(operation=ATTENDED_OP), self.install_file), operation=PERMANENT_OP)

        dead = inspect_report()
        dead["leases"]["controlLock"]["holder"]["lifetime"] = "dead"
        with self.assertRaises(Stop):
            self.probe(DummySetup(lambda: dead, self.install_file))

        wrong_kind = inspect_report()
        wrong_kind["leases"]["controlLock"]["ownerKind"] = "web2-upgrade-cli"
        with self.assertRaises(Stop):
            self.probe(DummySetup(lambda: wrong_kind, self.install_file))

        guarded = inspect_report()
        guarded["leases"]["maintenanceGuard"]["present"] = True
        with self.assertRaises(Stop):
            self.probe(DummySetup(lambda: guarded, self.install_file))

    def test_pending_health_returns_none_and_unhealthy_values_pass_through(self):
        self.https.routes["/health"] = (
            lambda: (503, "application/json", json.dumps({"error": "application_schema_unavailable"}).encode())
        )
        self.assertIsNone(self.probe())

        self.https.routes["/health"] = lambda: (502, "text/plain", b"Bad Gateway")
        self.assertIsNone(self.probe())

        restarting = inspect_report()
        restarting["application"]["status"] = "restarting"
        self.assertIsNone(self.probe(DummySetup(lambda: restarting, self.install_file)))

        self.https.routes["/health"] = (
            lambda: (200, "application/json", json.dumps(health_response(signIn="unavailable")).encode())
        )
        self.assertEqual(self.probe()["signIn"], "unavailable")

    def test_signed_out_failures_return_false_never_hardcoded_true(self):
        self.https.routes["/api/public/community"] = (
            lambda: (401, "application/json", json.dumps({"error": "unauthorized"}).encode())
        )
        self.assertFalse(self.probe()["signedOut"])

        self.https.routes["/api/public/community"] = (
            lambda: (200, "application/json", json.dumps(public_community_response(communityId="0x" + "0" * 64)).encode())
        )
        self.assertFalse(self.probe()["signedOut"])

        self.https.routes["/api/public/community"] = (
            lambda: (200, "application/json", json.dumps(public_community_response()).encode())
        )
        self.https.routes["/api/feed"] = (
            lambda: (200, "application/json", json.dumps(feed_response(schema="wrong/1")).encode())
        )
        self.assertFalse(self.probe()["signedOut"])

        self.https.routes["/api/feed"] = lambda: (302, "text/plain", b"", {"Location": "/login"})
        self.assertFalse(self.probe()["signedOut"])

    def test_scope_guards_and_bounded_config(self):
        with self.assertRaises(Stop):
            self.probe(DummySetup(lambda: inspect_report(), self.install_file, extra_choices={"hostnameMode": "hns-primary"}))
        with self.assertRaises(Stop):
            self.probe(DummySetup(lambda: inspect_report(), self.install_file, extra_choices={"returning": {"copySha256": "0" * 64}}))
        gen2 = inspect_report()
        gen2["installation"]["generation"] = 2
        with self.assertRaises(Stop):
            self.probe(DummySetup(lambda: gen2, self.install_file))
        self.https.routes["/.well-known/pirate-community.json"] = (
            lambda: (200, "application/json", b"{" + b" " * (readiness.MAX_CONFIG_BYTES + 10) + b"}")
        )
        with self.assertRaises(Stop):
            self.probe()

    def test_start_reconcile_end_to_end_contract(self):
        """Prove readiness.public() satisfies the exact real start.py reconcile() contract."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / SITE
            (root / "attended").mkdir(parents=True)
            (root / "lock").write_text("")
            (root / "steps.json").write_text("{}")

            release_dir = Path(tmp) / "release"
            host_dir = Path(tmp) / "host"
            for d in (release_dir, host_dir):
                d.mkdir(parents=True)
            install_file, commands_dir = write_installed_host_files(Path(tmp))
            state_dir = Path(tmp) / "state"

            choices = {
                "hostname": HOSTNAME,
                "serverIpv4": "203.0.113.9",
                "features": [],
                "drawingSender": False,
                "serviceUser": "pirate",
                "ports": {"front": 8789, "inner": 8790},
                "shipment": {"sha256": SHIPMENT},
                "shared": {"controller": CONTROLLER},
            }
            fixed = {
                "hostname": HOSTNAME,
                "serverIpv4": "203.0.113.9",
                "features": [],
                "drawingSender": False,
                "serviceUser": "pirate",
                "ports": {"front": 8789, "inner": 8790},
                "shipment": SHIPMENT,
                "communityKey": None,
                "shared": {"controller": CONTROLLER},
            }
            review = {
                "installer": {"uid": 1000, "installationId": "a" * 32, "shipmentSha256": SHIPMENT},
                "installationId": SITE,
                "origin": ORIGIN,
                "controller": CONTROLLER,
                "commitment": COMMITMENT,
                "consent": CONSENT,
                "communityId": COMMUNITY,
                "publisher": PUBLISHER,
                "releaseSourceHead": SOURCE_HEAD,
                "releaseArtifactDigest": ARTIFACT,
                "dropSha256": DROP_SHA,
                "funding": [{"name": "publisher", "address": PUBLISHER, "minimumWei": "1000"}],
            }
            delivery = {
                "commitment": RECEIPT_HEX,
                "handbackDigest": RECEIPT_HEX,
                "sealDigest": RECEIPT_HEX,
                "recordDigest": RECEIPT_HEX,
                "credentialDigest": RECEIPT_HEX,
            }
            attached = {
                "activationDigest": ACTIVATION_DIGEST,
                "handbackDigest": RECEIPT_HEX,
                "sealDigest": RECEIPT_HEX,
            }
            proof = {
                "installationId": SITE,
                "origin": ORIGIN,
                "communityId": COMMUNITY,
                "releaseSourceHead": SOURCE_HEAD,
                "releaseArtifactDigest": ARTIFACT,
                "publisher": PUBLISHER,
                "controller": CONTROLLER,
                "commitment": COMMITMENT,
                "chainId": 6343,
                "revision": 1,
                "planDigest": PLAN_DIGEST,
                "activationDigest": ACTIVATION_DIGEST,
                "practiceDigest": None,
                "grant": {"validFrom": NOW - 60, "expiresAt": NOW + 3600},
                "delivery": delivery,
                "attached": attached,
                "healthy": attached,
            }
            binding = start.digest([review, proof])
            done_base = {
                "choices": fixed,
                "clear": True,
                "ready": True,
                "signed": True,
                "units": True,
                "shipment": SHIPMENT,
                "verify": {"action": "verify", "shipmentSha256": SHIPMENT},
                "prepare": {"host": str(host_dir), "commitment": COMMITMENT},
                "review": COMMITMENT,
                "consent": CONSENT,
                "identities": {"identities": {"communityId": COMMUNITY, "addresses": {"publisher": PUBLISHER}}},
                "attended": {"output": str(root / "attended/session-1.txt")},
                "agent_unit": {"unitName": f"pirate-web2-agent-{SITE}.service", "unitSha256": AGENT_SHA},
                "provisioned": {
                    "unitName": f"pirate-web2-{SITE}.service",
                    "unitSha256": WEB_SHA,
                    "installation": str(install_file),
                },
                "permanentStart": {
                    "phase": "dispatched",
                    "binding": binding,
                    "attendedOperation": ATTENDED_OP,
                    "boot": BOOT_ID,
                },
            }

            owner_port_box = [self.proxy_with_link.front_port]

            class ReconcileHost:
                public_ca = self.ca_crt
                commands = commands_dir

                def boot_id(self_h):
                    return BOOT_ID

                def tools(self_h, rel):
                    return ["/usr/bin/node"], rel / "source/deploy/linux"

                def clock(self_h):
                    return NOW

                def verified(self_h, s):
                    return review

                def activation(self_h, s):
                    return "confirmed", proof, (str(state_dir / "r.json"), str(state_dir / "p.json"))

                def snapshot(self_h, s):
                    prefix, linux = self_h.tools(s.release)
                    return {
                        "agent": "active",
                        "web": "active",
                        "attended": "inactive",
                        "job": False,
                        "user": "pirate",
                        "uid": 1000,
                        "gid": 1000,
                        "dropSha256": DROP_SHA,
                        "agentSha256": AGENT_SHA,
                        "webSha256": WEB_SHA,
                        "unit": s.units["web"],
                        "agentArgv": [*prefix, str(linux / "web2-host-agent-cli.ts"), "--action", "serve",
                                      "--config", str(host_dir / "agent.json")],
                        "argv": [*prefix, str(linux / "web2-service-boot.ts"),
                                 done_base["provisioned"]["installation"]],
                        "pids": [61],
                        "sockets": [
                            (80, "0.0.0.0", 93, [61]),
                            (443, "0.0.0.0", 92, [61]),
                            (8789, "127.0.0.1", 91, [61]),
                        ],
                    }

                def public(self_h, s, operation):
                    return readiness.public(
                        self_h, s, operation,
                        https_port=self.https.port,
                        front_port=owner_port_box[0],
                        timeout=5.0,
                    )

            class ReconcileSetup:
                def __init__(self_s, h):
                    self_s.h = h
                    self_s.c = choices
                    self_s.fixed = fixed
                    self_s.id = SITE
                    self_s.root = root
                    self_s.release = release_dir
                    self_s.state = state_dir
                    self_s.units = {
                        "web": f"pirate-web2-{SITE}.service",
                        "agent": f"pirate-web2-agent-{SITE}.service",
                    }
                    self_s.done = {}

                def directory(self_s, path, private=False):
                    return path

                def recorded(self_s, adopt=False):
                    self_s.done = json.loads(json.dumps(done_base))

                def state_owner(self_s):
                    return SITE

                def balances(self_s):
                    return [{
                        "name": "publisher",
                        "address": PUBLISHER,
                        "minimumWei": "1000",
                        "balanceWei": "2000",
                        "funded": True,
                        "chainId": 6343,
                    }]

                def node(self_s, script, *args, **kwargs):
                    if script == "web2-host-inspect-cli.ts":
                        return inspect_report(operation=PERMANENT_OP)
                    if script == "web2-managed-delivery-cli.ts":
                        return delivery
                    raise AssertionError(f"unexpected node script: {script}")

                def save(self_s, name, value):
                    self_s.done[name] = value
                    done_base[name] = value

                def sync_steps(self_s):
                    pass

            rh = ReconcileHost()
            rs = ReconcileSetup(rh)

            # 1. Pending health -> start.reconcile returns "starting"
            self.https.routes["/health"] = lambda: (503, "application/json", b'{"error":"application_schema_unavailable"}')
            self.assertEqual(start.reconcile(rs, rh), "starting")
            self.assertEqual(done_base["permanentStart"]["phase"], "dispatched")

            # 2. Signed-out failure -> fails closed
            self.https.routes["/health"] = lambda: (200, "application/json", json.dumps(health_response()).encode())
            self.https.routes["/api/feed"] = lambda: (403, "application/json", b'{"error":"forbidden"}')
            with self.assertRaises(Stop) as err:
                start.reconcile(rs, rh)
            self.assertEqual(err.exception.report["error"], "public_readiness_unproved")

            # 3. Missing owner access -> fails closed
            self.https.routes["/api/feed"] = lambda: (200, "application/json", json.dumps(feed_response()).encode())
            owner_port_box[0] = free_port()
            with self.assertRaises(Stop) as err:
                start.reconcile(rs, rh)
            self.assertEqual(err.exception.report["error"], "public_readiness_unproved")

            # 4. All checks pass against actual startPairedOperator proxy -> permanent_ready
            owner_port_box[0] = self.proxy_with_link.front_port
            self.assertEqual(start.reconcile(rs, rh), "permanent_ready")
            self.assertEqual(done_base["permanentStart"]["phase"], "ready")


if __name__ == "__main__":
    unittest.main()
