"""Offline integration with the pinned Setup, its on-disk journal and shutdown."""
from contextlib import contextmanager, redirect_stdout
import io
import json
import os
from types import SimpleNamespace
from pathlib import Path
import runpy
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
SETUP = HERE.parent / "web2-host-setup"
cli = runpy.run_path(str(HERE.parent / "web2-host-setup-cli.py"))
Setup, Stop, Host = (cli[name] for name in ("Setup", "Stop", "Host"))
local = runpy.run_path(str(SETUP / "local.py"))
start = runpy.run_path(str(SETUP / "start.py"))
advance, reopen = start["advance"], start["reopen"]

SITE, ORIGIN = "club-example", "https://club.example"
WEB, AGENT = f"pirate-web2-{SITE}.service", f"pirate-web2-agent-{SITE}.service"
ATTENDED = "pirate-web2-attended.service"
SHIP, HEAD, ART = "a"*64, "b"*40, "0x"+"c"*64
PUBLISHER, CONTROLLER, COMMUNITY = "0x"+"1"*40, "0x"+"2"*40, "0x"+"3"*64
INSTALLER = dict(uid=1234, installationId="d"*32, shipmentSha256=SHIP)
IDENTITY = dict(installationId=SITE, origin=ORIGIN, communityId=COMMUNITY,
                releaseSourceHead=HEAD, releaseArtifactDigest=ART)
GRANT = dict(validFrom=100, expiresAt=200)
DELIVERY = dict(zip(("commitment", "handbackDigest", "sealDigest", "recordDigest", "credentialDigest"),
                    ["0x"+digit*64 for digit in "45678"]))
ACCOUNT = dict(name="publisher", address=PUBLISHER, minimumWei="100")
ROW = dict(ACCOUNT, chainId=6343, funded=True, balanceWei="110")
OP = "web2-service-12345678-1234-4321-9123-123456789abc"


class Fixture(Host):
    def __init__(self, folder):
        super().__init__()
        self.setup = folder
        self.state = folder / "state"
        self.state.mkdir()
        self.owner = self.state / "installation-owner.json"
        self.owner.write_text(json.dumps(dict(schema="pirate.web2-state-owner/1", installationId=SITE)))
        self.owner.chmod(0o600)
        self.c = dict(hostname="club.example", serverIpv4="192.0.2.1", features=["dance"], drawingSender=False,
                      serviceUser="operator", shipment=dict(sha256=SHIP), ports=dict(front=8789, inner=8790),
                      shared=dict(controller=CONTROLLER, discussion=False))
        s = self.record()
        s.root.mkdir()
        s.root.chmod(0o755)
        (s.root / "lock").touch(mode=0o600)
        try:
            s.confirm_site(None)
        except Stop as proposal:
            s.confirm_site(proposal.report["confirmation"])
        s.recorded(adopt=False)
        self.review = dict(IDENTITY, controller=CONTROLLER, publisher=PUBLISHER, funding=[ACCOUNT],
                           consent="a"*64, commitment="b"*64, installer=INSTALLER.copy(), dropSha256="5"*64)
        self.out = s.root / "attended/session-test"
        self.out.parent.mkdir()
        self.out.touch()
        s.done = dict(choices=s.fixed, clear=True, folders=dict(stateOwner=self.owner.name),
                      verify=dict(action="verify", shipmentSha256=SHIP, plans=str(self.state / "plans"), release="/release"),
                      identities=dict(identities=dict(communityId=COMMUNITY, addresses=dict(publisher=PUBLISHER))),
                      review="b"*64, consent="a"*64, prepare=dict(commitment="b"*64, host="/host"),
                      signed=True, units=True, ready=True, attended=dict(output=str(self.out)),
                      provisioned=dict(unitName=WEB, unitSha256="f"*64, installation="/config"),
                      agent_unit=dict(unitName=AGENT, unitSha256="e"*64))
        s.save("shipment", SHIP)
        self.receipt = dict(IDENTITY, controller=CONTROLLER, publisher=PUBLISHER, chainId=6343,
                            revision=2, grant=GRANT, delivery=DELIVERY.copy(), planDigest="c"*64,
                            activationDigest="d"*64, practiceDigest="e"*64, commitment="b"*64)
        self.activation_state = "confirmed"
        self.receipt["attached"] = self.receipt["healthy"] = dict(
            activationDigest="d"*64, sealDigest=DELIVERY["sealDigest"], handbackDigest=DELIVERY["handbackDigest"])
        self.readback = DELIVERY.copy()
        self.health = dict(IDENTITY, infrastructure="provisioned", signIn="available",
                           signedOut=True, ownerAccess=True, revision=2)
        self.effects, self.links, self.reads = [], [], []
        self.job = False
        self.web, self.attended, self.agent = "inactive", "active", "active"
        self.fault = self.override = self.change = None
        self.rows = [ROW.copy()]
        self.now = 150

    def record(self):
        return Setup(self, self.c)

    def identity(self):
        return {"user": os.getuid()}  # The fixture owns the temporary marker.

    def snapshot(self, s):
        pid = 51 if self.attended == "active" else 61
        running = self.attended == "active" or self.web == "active"
        prefix = ["/release/toolchain/node", "--import", "/release/toolchain/node_modules/tsx/dist/loader.mjs"]
        linux = "/release/source/deploy/linux/"
        info = dict(job=self.job, web=self.web, attended=self.attended, agent=self.agent, user="operator", uid=1000, gid=1000,
                    dropSha256="5"*64, webSha256="f"*64, agentSha256="e"*64, unit=ATTENDED if self.attended == "active" else WEB,
                    argv=prefix+[linux+"web2-service-boot.ts", "/config"],
                    agentArgv=prefix+[linux+"web2-host-agent-cli.ts", "--action", "serve", "--config", "/host/agent.json"],
                    pids=[pid, pid+1] if running else [],
                    sockets=[(8789, "127.0.0.1", 91, [pid]), (443, "::", 92, [pid+1]),
                             (80, "0.0.0.0", 93, [pid+1])] if running else [])
        if self.override:
            self.override(info)
        return info

    def inspect(self):
        holder = dict(hostPid=51 if self.attended == "active" else 61, uid=1000, lifetime="alive")
        live = self.web == "active" or self.attended == "active"
        op = dict(holder=holder, installationIdMatch=True, operationId=OP if self.web != "active" else OP[:-1]+"d")
        report = dict(schema="pirate.web2-host-inspect/1", readOnly=True,
                      publisher=dict(address=PUBLISHER), policy=dict(activeAtInspection=True, admission=dict(activeAtInspection=True)),
                      application=dict(status="no_open_stop" if live else "not_running", failure=None),
                      journals=dict(upgradeJournal=dict(present=False), restoreJournal=dict(present=False),
                                    wizardOriginal=dict(present=True, initializedMarkerPresent=True, markerValid=True,
                                                        phase="running", registrationState="consumed", hasReselection=False)),
                      installation=dict(IDENTITY, generation=1, configurationRevision=dict(planRevision=1, activeRevision=2,
                                        source="web2-private-practice-activation.json")),
                      leases=dict(controlLock=dict(op, present=True, ownerKind="web2-service") if live else dict(present=False),
                                  maintenanceGuard=dict(present=False), operationLeases=[op] if live else []),
                      ownerWindow=dict(activationGrant=dict(GRANT, status="active", present=True, managedProfileGeneration=1)))
        if self.change:
            self.change(report)
        return report

    def run(self, argv, *, user=False, **options):
        if user:
            if argv[-2].endswith("/web2-host-inspect-cli.ts") and argv[-1] == "/config":
                return 0, json.dumps(self.inspect())
            if argv[-4:] == ["--action", "funding", "--request", "/host/funding.json"]:
                self.reads.append(self.web)
                return 0, json.dumps(self.rows)
            if "read-attended" in argv:
                return 0, json.dumps(self.readback)
        if argv == ["/usr/bin/systemctl", "show", "--property=ActiveState", ATTENDED]:
            return 0, "ActiveState="+self.attended
        if argv == ["/usr/bin/systemctl", "is-active", WEB]:
            return 0, self.web
        if argv == ["/usr/bin/systemctl", "kill", "--kill-whom=main", "--signal=SIGTERM", ATTENDED]:
            self.effect("stop")
        elif argv == ["/usr/bin/systemctl", "start", WEB]:
            self.effect("start")
        else:
            raise AssertionError("unexpected host command")
        return 0, ""

    def effect(self, action):
        if self.fault == "before-"+action:
            raise InterruptedError()
        self.effects.append(action)
        if action == "stop":
            self.attended = "inactive"
        else:
            self.web = "active"
        if self.fault == "after-"+action:
            raise InterruptedError()

    def port_free(self, port):
        return self.fault != "leftover"

    def verified(self, s):
        return self.review

    def activation(self, s):
        return self.activation_state, self.receipt, ("/receiver", "/packet")

    def public(self, s, operation):
        return None if self.health is None else dict(self.health, operationId=operation)

    def clock(self):
        return self.now

    @contextmanager
    def owner_request(self, request):
        self.links.append(request)
        yield dict(codeSha256=request["codeSha256"], localhost=True, expiresAt=160000)


class Start(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.h = Fixture(Path(folder.name))

    def tick(self):
        return advance(self.h.record(), self.h)

    def open(self, mode="--resume", **changes):
        return reopen(self.h.record(), self.h, dict(INSTALLER, **changes), mode)

    def test_live_is_rechecked(self):
        self.assertEqual(self.tick(), "permanent_ready")
        self.assertFalse(self.h.out.exists())
        self.assertEqual(self.h.effects, ["stop", "start"])
        self.assertGreaterEqual(len(self.h.reads), 2)
        self.h.health["communityId"] = "0x"+"0"*64
        with self.assertRaises(Stop):
            self.tick()
        self.assertEqual(self.h.effects, ["stop", "start"])

    def test_songs_only(self):
        self.h.c["features"] = ["live"]
        s = self.h.record()
        s.done = json.loads((s.root / "steps.json").read_text())
        s.save("choices", dict(s.done["choices"], features=["live"]))
        self.h.receipt.update(revision=1, practiceDigest=None)
        self.h.health.update(revision=1)
        self.h.change = lambda r: r["installation"]["configurationRevision"].update(
            activeRevision=1, source="web2-original.json")
        self.assertEqual(self.tick(), "permanent_ready")

    def test_crashes(self):
        for fault in ("before-stop", "after-stop", "before-start", "after-start"):
            with self.subTest(fault=fault):
                self.setUp()
                self.h.fault = fault
                with self.assertRaises(InterruptedError):
                    self.tick()
                self.h.fault = None
                self.assertEqual(self.tick(), "permanent_ready")
                self.assertEqual(self.h.effects, ["stop", "start"])

    def test_waits_are_distinct(self):
        for status in ("confirmation_required", "activation_pending"):
            self.h.activation_state = status
            self.assertEqual(self.tick(), status)
        self.h.activation_state = "unknown"
        with self.assertRaises(Stop):
            self.tick()
        self.assertFalse(self.h.effects)

    def test_unreleased(self):
        self.h.fault = "leftover"
        with self.assertRaisesRegex(Stop, "attended_not_released"):
            self.tick()
        self.h.fault = None
        self.h.rows[0]["balanceWei"] = "99"
        with self.assertRaises(Stop):
            self.tick()
        self.assertEqual(self.h.effects, ["stop"])

    def test_reject_changed_evidence(self):
        for change in (lambda r: r["leases"]["controlLock"]["holder"].update(hostPid=49),
                       lambda r: r["leases"]["operationLeases"].append(r["leases"]["operationLeases"][0]),
                       lambda r: r["leases"]["maintenanceGuard"].update(present=True),
                       lambda r: r["ownerWindow"]["activationGrant"].update(expiresAt=151),
                       lambda r: r["installation"].update(releaseArtifactDigest="0x"+"4"*64),
                       lambda r: r["installation"]["configurationRevision"].update(activeRevision=1),
                       lambda r: r["application"].update(status="activation_unfinished")):
            self.h.change = change
            with self.assertRaises(Stop):
                self.tick()
        self.h.change = None
        for attr, key, value in (("review", "consent", "c"*64), ("receipt", "controller", PUBLISHER),
                                 ("receipt", "practiceDigest", None), ("readback", "sealDigest", "0x"+"7"*64)):
            obj = getattr(self.h, attr)
            prior, obj[key] = obj[key], value
            with self.assertRaises(Stop):
                self.tick()
            obj[key] = prior
        for row in ([], [dict(ROW, chainId=1)], [dict(ROW, minimumWei="1")], [dict(ROW, balanceWei="99")]):
            self.h.rows = row
            with self.assertRaises(Stop):
                self.tick()
        self.h.rows, self.h.now = [ROW], 200
        with self.assertRaises(Stop):
            self.tick()
        self.assertFalse(self.h.effects)

    def test_cannot_adopt_other_site(self):
        for change in (lambda v: v.update(user="other"), lambda v: v.update(argv=["/other"]),
                       lambda v: v.update(dropSha256="6"*64), lambda v: v.update(agent="failed"), lambda v: v.update(web="active"),
                       lambda v: v["sockets"].append((443, "::", 94, [99])),
                       lambda v: v["sockets"].append((8789, "::", 95, [51]))):
            self.h.override = change
            with self.assertRaises(Stop):
                self.tick()
            with self.assertRaises(Stop):
                self.open()
        self.h.override = None
        self.h.owner.unlink()
        with self.assertRaises(Stop):
            self.tick()
        self.assertFalse(self.h.effects or self.h.links)

    def test_starting_and_public_wait(self):
        self.h.fault = "after-start"
        with self.assertRaises(InterruptedError):
            self.tick()
        self.h.web = "activating"
        self.assertEqual(self.tick(), "starting")
        self.h.web = "active"
        self.h.health = None
        self.assertEqual(self.tick(), "starting")
        self.h.health = {"status": 200}
        with self.assertRaises(Stop):
            self.tick()
        self.assertEqual(self.h.effects, ["stop", "start"])

    def test_no_intent_no_start(self):
        self.h.attended = "inactive"
        with self.assertRaises(Stop):
            self.tick()
        self.h.web = "active"
        with self.assertRaises(Stop):
            self.tick()
        self.assertFalse(self.h.effects)

    def test_changed_after_stop(self):
        self.h.fault = "after-stop"
        with self.assertRaises(InterruptedError):
            self.tick()
        self.h.receipt["planDigest"] = "a"*64
        with self.assertRaises(Stop):
            self.tick()
        self.assertEqual(self.h.effects, ["stop"])

    def test_start_job_pending(self):
        self.h.fault = "before-start"
        with self.assertRaises(InterruptedError):
            self.tick()
        self.h.job = True
        self.assertEqual(self.tick(), "starting")
        self.assertEqual(self.h.effects, ["stop"])

    def test_draft_status_and_resume_are_local(self):
        draft = dict(INSTALLER, service="offline", draft=None)
        calls = []

        @contextmanager
        def locked(*args):
            yield draft, [], "draft"

        launcher = SimpleNamespace(locked=locked, serve=lambda *args: calls.append(args))
        context = ("home", self.h, SHIP, "offline")
        result = local["draft"](launcher, context, INSTALLER["uid"], None, None)
        self.assertEqual(result, dict(INSTALLER, state="resume", listeners=[]))
        with self.assertRaises(Stop):
            local["draft"](launcher, context, 1234, "--resume", "0"*32)
        self.assertFalse(calls)
        local["draft"](launcher, context, 1234, "--inspect", INSTALLER["installationId"])
        self.assertEqual(calls, [(context, draft, True, False)])

    def test_owner_request_is_removed_even_on_failure(self):
        folder = self.h.setup / "open"
        folder.mkdir()
        (folder / SITE).mkdir()
        path = folder / SITE / "request.json"

        def send(port):
            self.assertEqual(port, 8789)
            self.assertEqual(json.loads(path.read_text())["installationId"], SITE)
            raise InterruptedError()

        program = SimpleNamespace(RUN=folder, own=lambda p: None, write=lambda p, value, *args: p.write_text(value))
        with self.assertRaises(InterruptedError):
            with local["owner_request"](program, dict(installationId=SITE, codeSha256=SHIP,
                                                       schema="pirate.web2-owner-link/1"), send):
                self.fail()
        self.assertFalse(path.exists())

    def test_requires_attached_and_healthy(self):
        self.h.receipt["healthy"] = None
        with self.assertRaises(Stop):
            self.tick()
        self.assertFalse(self.h.effects)

    def test_reopen(self):
        for field, value in (("uid", 1000), ("shipmentSha256", "e"*64), ("installationId", "b"*32)):
            with self.assertRaises(Stop):
                self.open(**{field: value})
        with self.assertRaises(Stop):
            self.open("--inspect")
        self.assertEqual(self.open("--private-setup-status"), dict(INSTALLER, state="resume", listeners=[
            dict(port=80, inode=93), dict(port=443, inode=92)]))
        self.assertFalse(self.h.links)
        with redirect_stdout(io.StringIO()) as output:
            first, second = self.open(), self.open()
        self.assertEqual(output.getvalue(), "")
        self.assertNotEqual(first, second)
        self.assertFalse(self.h.effects or self.h.reads)
        self.assertEqual(self.tick(), "permanent_ready")
        self.assertRegex(self.open(), r"^http://localhost:8789/#[A-Za-z0-9_-]{43}$")
        for request in self.h.links:
            self.assertEqual(request, dict(schema="pirate.web2-owner-link/1", installationId=SITE,
                                           codeSha256=request["codeSha256"]))


if __name__ == "__main__":
    unittest.main()
