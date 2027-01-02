"""Offline supervisor integration. The only live transport is a local Unix socket."""
from contextlib import contextmanager
from queue import Queue
import fcntl
import hashlib
import json
import os
from pathlib import Path
import runpy
import socket
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest

from test_start import (AGENT, ATTENDED, HERE, INSTALLER, SHIP, SITE, WEB, Fixture, Setup, Stop,
                        advance, local, reopen, start)

sys.modules["web2_host_setup_start"] = SimpleNamespace(**start)
SETUP = HERE.parent / "web2-host-setup"
machine = runpy.run_path(str(SETUP / "machine.py"))
module = runpy.run_path(str(SETUP / "supervisor.py"))
Watcher = module["Watcher"]


class Machine(Fixture, module["Supervisor"]):
    def __init__(self, folder):
        super().__init__(folder)
        self.local = SimpleNamespace(**local)
        self.commands = folder / "commands"
        self.commands.mkdir()
        (self.commands / "community-open").write_bytes((HERE.parent / "web2-upgrade-host/open.py").read_bytes())
        (self.commands / "community-open").chmod(0o755)
        self.out.parent.chmod(0o700)
        self.local.owner_request = self.deliver
        self.local.CHANNEL = str(folder / "run/reopen.sock")
        self.review["installer"]["uid"] = os.getuid()
        self.boot = "1"*32
        self.registration, self.calls, self.reconcile_calls, self.lost = None, 0, 0, False
        self.enabled = "disabled"
        self.setup_manager = self
        self.system, self.proc, self.groups = (folder / name for name in ("system", "proc", "groups"))
        self.system.mkdir()
        self.proc.mkdir()
        (self.proc / "net").mkdir()
        s = self.record()
        s.recorded(adopt=False)
        for unit, step in ((WEB, "provisioned"), (AGENT, "agent_unit")):
            (self.system / unit).write_text(unit)
            s.done[step]["unitSha256"] = hashlib.sha256(unit.encode()).hexdigest()
        drop = self.system / (WEB+".d/site.conf")
        drop.parent.mkdir()
        drop.write_text("environment")
        self.review["dropSha256"] = hashlib.sha256(drop.read_bytes()).hexdigest()
        self.service_uid = 1000
        services = s.root / "shared-services.json"
        services.write_text("{}")
        pin = hashlib.sha256(services.read_bytes()).hexdigest()
        s.done.update(issuer=dict(issuerDigest="7"*64), engine=dict(gid=1001), credential={},
                      recognition=dict(servicesSha256=pin, checkedSha256="6"*64))
        review = dict(installationId=SITE, origin=self.review["origin"], communityId=self.review["communityId"],
                      sourceHead=self.review["releaseSourceHead"], artifactDigest=self.review["releaseArtifactDigest"],
                      addresses=s.done["identities"]["identities"]["addresses"], features=s.c["features"],
                      issuerDigest="7"*64, servicesSha256=pin, provisionSha256="6"*64,
                      funding=self.review["funding"], serverIpv4=s.c["serverIpv4"], signingOrigin=self.review["origin"])
        self.saved = dict(review=review, files={"provision.json": "6"*64})
        self.review["signedReviewSha256"] = start["digest"](self.saved)
        s.shared_proof = s.done["recognition"]
        s.saved = self.saved
        s.shared_settings(None)
        try:
            s.shared_consent(s.done["review"])
        except Stop as error:
            assert str(error) == "awaiting_setup_consent"
        self.review["consent"] = s.done["consent"]
        self.current = dict(controller=self.review["controller"], publisher=self.review["publisher"],
                            communityId=self.review["communityId"], installationId=SITE, planDigest=self.receipt["planDigest"],
                            custodyBindingDigest="8"*64, registrationDigest="9"*64, pending=False)
        self.receipt["authority"] = self.current.copy()
        self.units_info = {}
        self.refresh()

    def deliver(self, program, request):
        program.RUN = self.setup / "open"
        program.own = lambda path: path.mkdir(exist_ok=True)
        program.write = lambda path, text, *args: path.write_text(text)

        def send(port):
            assert port == 8789
            row = json.loads((program.RUN / SITE / "request.json").read_bytes())
            self.links.append(row)
            return dict(codeSha256=row["codeSha256"], localhost=True, expiresAt=160000)

        return local["owner_request"](program, request, send)

    def interactive(self):
        return False

    def boot_id(self):
        return self.boot

    def authority(self, s):
        return self.current

    def registered(self):
        return self.registration

    def register(self, binding):
        self.calls += 1
        self.registration = binding
        if self.lost:
            raise InterruptedError()

    def reconcile(self, binding):
        self.reconcile_calls += 1
        assert self.registration == binding

    def handlers(self):
        return advance, reopen, self.observe, self.local

    def arm(self, locked=True):
        s = self.record()
        with (s.root / "lock").open() as lock:
            if locked:
                fcntl.flock(lock, fcntl.LOCK_EX)
            s.recorded(adopt=False)
            self.arm_setup_start(s, self.saved, *self.handlers())

    def watcher(self):
        return Watcher(self, Setup, *self.handlers())

    def observe(self, s):
        return machine["snapshot"](s, self.proc, self.groups, lambda user: (self.service_uid, 1000))

    def refresh(self):
        spec = self.snapshot(None)
        for name, state, pid, argv in ((AGENT, self.agent, 41, spec["agentArgv"]),
                                       (ATTENDED, self.attended, 51, spec["argv"]), (WEB, self.web, 61, spec["argv"])):
            live = state == "active"
            self.units_info[name] = dict(Id=name, ActiveState=state, LoadState="loaded", User="operator",
                                         MainPID=str(pid if live else 0), Job="", NeedDaemonReload="no",
                                         ExecStart="{ path="+argv[0]+" ; argv[]="+" ".join(argv)+" ; ignore_errors=no ; }",
                                         ControlGroup="/system.slice/"+name if live else "",
                                         FragmentPath=str(self.system / name),
                                         DropInPaths=str(self.system / (WEB+".d/site.conf")) if name == WEB else "")
            group = self.groups / name
            group.mkdir(parents=True, exist_ok=True)
            (group / "cgroup.procs").write_text(str(pid) if live else "")
            process = self.proc / str(pid)
            descriptors = process / "fd"
            descriptors.mkdir(parents=True, exist_ok=True)
            for link in descriptors.iterdir():
                link.unlink()
            if not live:
                continue
            (process / "exe").unlink(missing_ok=True)
            (process / "exe").symlink_to(argv[0])
            (process / "cmdline").write_bytes(("\0".join(argv)+"\0").encode())
            (process / "status").write_text("Uid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\n")
            if name != AGENT:
                for inode in (91, 92, 93):
                    (descriptors / str(inode)).symlink_to(f"socket:[{inode}]")
        rows = "header\n"
        if spec["sockets"]:
            rows += "0: 0100007F:2255 peer 0A - - - 1000 - 91\n1: 00000000:01BB peer 0A - - - 1000 - 92\n"
            rows += "2: 00000000:0050 peer 0A - - - 1000 - 93\n"
        (self.proc / "net/tcp").write_text(rows)

    def effect(self, action):
        try:
            super().effect(action)
        finally:
            self.refresh()

    def run(self, argv, **options):
        if argv == ["/usr/bin/systemctl", "is-enabled", WEB]:
            return 1, self.enabled
        if argv[:3] == ["/usr/bin/systemctl", "show", "--all"]:
            return 0, "\n".join(k+"="+v for k, v in self.units_info[argv[-1]].items())
        if argv == ["/usr/bin/systemctl", "is-active", AGENT]:
            return 0, self.agent
        if argv[0] == "/usr/bin/systemd-run":
            output = next(arg.split("file:")[1] for arg in argv if arg.startswith("--property=StandardOutput=file:"))
            Path(output).write_text("Private pairing code: "+"x"*43+"\n")
            self.effects.append("attend")
            self.attended = "active"
            self.refresh()
            return 0, ""
        return super().run(argv, **options)

    def low_ports_restricted(self):
        return True

    def own(self, name):
        pass


class Supervision(unittest.TestCase):
    def setUp(self):
        self.assertNotEqual(os.getuid(), 0)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.h = Machine(Path(folder.name))

    def test_registration_reconciles_lost_reply(self):
        h = self.h
        h.lost = True
        with self.assertRaises(InterruptedError):
            h.arm()
        h.arm()
        self.assertEqual(h.calls, 1)
        self.assertEqual(h.reconcile_calls, 1)
        self.assertEqual(h.watcher().tick(), "permanent_ready")
        self.assertEqual(h.watcher().tick(), "permanent_ready")
        self.assertEqual(h.effects, ["stop", "start"])

    def test_registration_refuses_unlocked_unsigned_unbound_and_auto_enabled(self):
        h = self.h
        with self.assertRaises(Stop):
            h.arm(locked=False)
        h.enabled = "enabled"
        with self.assertRaises(Stop):
            h.arm()
        h.enabled = "disabled"
        h.saved["review"]["sourceHead"] = "1"*40
        with self.assertRaises(Stop):
            h.arm()
        h.saved["review"]["sourceHead"] = h.review["releaseSourceHead"]
        s = h.record()
        s.recorded(adopt=False)
        s.save("signed", False)
        with self.assertRaises(Stop):
            h.arm()
        self.assertFalse(h.calls or h.effects)

    def test_pending_and_replaced_authority(self):
        h = self.h
        h.arm()
        h.activation_state = "activation_pending"
        self.assertEqual(h.watcher().tick(), "activation_pending")
        h.activation_state = "confirmed"
        for key, value in (("pending", True), ("controller", h.review["publisher"]), ("custodyBindingDigest", "1"*64)):
            old, h.current[key] = h.current[key], value
            with self.assertRaises(Stop):
                h.watcher().tick()
            h.current[key] = old
        h.service_uid = 1001
        with self.assertRaises(Stop):
            h.watcher().tick()
        h.service_uid = 1000
        h.rows[0]["balanceWei"] = "0"
        with self.assertRaises(Stop):
            h.watcher().tick()
        self.assertFalse(h.effects)

    def test_interrupted_effect_and_boot(self):
        h = self.h
        h.arm()
        h.fault = "after-stop"
        with self.assertRaises(InterruptedError):
            h.watcher().tick()
        h.fault = None
        h.units_info[WEB]["Job"] = "17"
        with self.assertRaises(Stop):
            h.watcher().tick()
        self.assertEqual(h.effects, ["stop"])
        h.refresh()
        self.assertEqual(h.watcher().tick(), "permanent_ready")
        h.web = "inactive"
        h.refresh()
        with self.assertRaises(Stop):
            h.watcher().tick()
        h.boot = "2"*32
        h.c = {}  # No original invocation or draft needed to restart.
        self.assertEqual(h.watcher().tick(), "permanent_ready")
        self.assertEqual(h.watcher().tick(), "permanent_ready")
        self.assertEqual(h.effects, ["stop", "start", "start"])

    def exchange(self, watcher, listener, mode="--resume", pin=SHIP, draft=INSTALLER["installationId"]):
        with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as peer:
            peer.settimeout(2)
            peer.connect(self.h.local.CHANNEL)
            peer.sendall(json.dumps([mode, pin, draft]).encode())
            watcher.dispatch(listener)
            result = peer.recv(4096)
            return json.loads(result) if result else None

    def test_listener_pairing_and_restart(self):
        h = self.h
        h.arm()
        first = h.watcher()
        with first.listener() as sock:
            with self.assertRaises(Stop):
                with h.watcher().listener():
                    self.fail()
            self.assertIsNone(self.exchange(first, sock, "/bin/false"))
            self.assertIsNone(self.exchange(first, sock, draft="0"*32))
            self.assertIsNone(self.exchange(first, sock, pin="0"*64))
            self.assertEqual(self.exchange(first, sock, local["STATUS"])["uid"], os.getuid())
            self.assertFalse(h.links or h.effects)
            link = self.exchange(first, sock)
        self.assertRegex(link, r"^http://localhost:8789/#[A-Za-z0-9_-]{43}$")
        second = h.watcher()
        with second.listener() as sock:
            self.assertEqual(second.tick(), "permanent_ready")
            self.assertNotEqual(link, self.exchange(second, sock))
            h.review["releaseArtifactDigest"] = "0x"+"0"*64
            self.assertIsNone(self.exchange(second, sock))
        self.assertEqual(len(h.links), 2)

    def test_wrong_peer_and_foreign_path(self):
        h = self.h
        h.review["installer"]["uid"] += 1
        h.arm()
        watcher = h.watcher()
        with watcher.listener() as sock:
            self.assertIsNone(self.exchange(watcher, sock))
        path = Path(h.local.CHANNEL)
        path.write_text("other")
        with self.assertRaises(Stop):
            with watcher.listener():
                self.fail()
        self.assertEqual(path.read_text(), "other")
        self.assertFalse(h.links or h.effects)

    def test_wake_and_pair_after_attended_restart(self):
        h = self.h
        h.agent = h.attended = "inactive"
        h.activation_state = "confirmation_required"
        h.refresh()
        s = h.record()
        s.recorded(adopt=False)
        s.done.pop("attended")
        s.save("ready", True)
        h.arm()
        rebuilt = h.watcher().setup()
        self.assertEqual(rebuilt.saved, h.saved)
        h.boot = "2"*32
        h.agent = "active"
        h.refresh()
        reader, writer = os.pipe()
        results = Queue()

        def run():
            try:
                h.watcher().serve(reader, results.put)
            except Exception as failure:
                results.put(failure)

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        try:
            self.assertEqual(results.get(timeout=10), "confirmation_required")
            self.assertEqual(h.effects, ["attend"])
            with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as peer:
                peer.settimeout(3)
                peer.connect(h.local.CHANNEL)
                peer.sendall(json.dumps(["--resume", SHIP, INSTALLER["installationId"]]).encode())
                self.assertRegex(json.loads(peer.recv(4096)), r"^http://localhost:8789/#[A-Za-z0-9_-]{43}$")
            for status, expected in (("activation_pending", "activation_pending"), ("confirmed", "permanent_ready")):
                h.activation_state = status
                os.write(writer, b"x")
                self.assertEqual(results.get(timeout=10), expected)
            self.assertEqual(h.effects, ["attend", "stop", "start"])
        finally:
            os.close(writer)
            thread.join(timeout=10)
            os.close(reader)
        self.assertFalse(thread.is_alive())
        self.assertFalse(os.path.lexists(h.local.CHANNEL))

    def test_registration_and_active_installation_are_rechecked(self):
        h = self.h
        h.arm()
        known = h.registration
        h.registration = "0"*64
        with self.assertRaises(Stop):
            h.watcher().tick()
        h.registration = known
        for change in (lambda r: r["installation"].update(installationId="other"),
                       lambda r: r["journals"]["wizardOriginal"].update(registrationState="dispatched"),
                       lambda r: r["journals"]["wizardOriginal"].update(phase="unknown"),
                       lambda r: r["journals"]["restoreJournal"].update(present=True)):
            h.change = change
            with self.assertRaises(Stop):
                h.watcher().tick()
        h.change = None
        h.readback["recordDigest"] = "0x"+"1"*64
        with self.assertRaises(Stop):
            h.watcher().tick()
        self.assertFalse(h.effects)

    def test_stop_pending_blocks_link_and_unrequested_web_start(self):
        h = self.h
        h.arm()
        h.fault = "before-stop"
        with self.assertRaises(InterruptedError):
            h.watcher().tick()
        h.fault = None
        watcher = h.watcher()
        with watcher.listener() as sock:
            self.assertIsNone(self.exchange(watcher, sock))
        h.attended, h.web = "inactive", "active"
        h.refresh()
        with self.assertRaises(Stop):
            watcher.tick()
        self.assertFalse(h.links or h.effects)

    def test_listener_waits_for_setup_lock_release_without_weakening_exclusion(self):
        h = self.h
        h.arm()
        watcher = h.watcher()
        # Bounded timeout still fails closed when setup lock is held past wait_seconds.
        with module["exclusive"](h.setup):
            with self.assertRaises(Stop) as err:
                with watcher.listener(wait_seconds=0.1):
                    self.fail()
            self.assertEqual(str(err.exception), "setup_already_running")
            # Wake EOF while waiting for setup lock exits serve() cleanly without binding.
            r_eof, w_eof = os.pipe()
            done_eof = threading.Event()
            eof_errors = []
            def run_eof():
                try:
                    watcher.serve(r_eof, lambda s: None)
                except Exception as exc:
                    eof_errors.append(exc)
                finally:
                    done_eof.set()
            t_eof = threading.Thread(target=run_eof, daemon=True)
            t_eof.start()
            os.close(w_eof)
            self.assertTrue(done_eof.wait(timeout=3))
            os.close(r_eof)
            self.assertEqual(eof_errors, [])
            self.assertFalse(os.path.lexists(h.local.CHANNEL))

        # Controlled concurrent interleaving with a real kernel flock on h.setup:
        # child enters serve()->listener() while parent holds exclusive(h.setup), waits
        # without exiting or bypassing the lock, then binds and serves once released!
        reader, writer = os.pipe()
        results = Queue()
        contended = threading.Event()
        g = Watcher._listener_uid.__globals__
        orig_exclusive = g["exclusive"]

        @contextmanager
        def tracking_exclusive(folder):
            try:
                with orig_exclusive(folder) as fd:
                    yield fd
            except Stop as stop:
                if folder == h.setup and str(stop) == "setup_already_running":
                    contended.set()
                raise

        thread = None
        try:
            with orig_exclusive(h.setup):
                g["exclusive"] = tracking_exclusive
                def run():
                    try:
                        watcher.serve(reader, results.put)
                    except Exception as failure:
                        results.put(failure)
                thread = threading.Thread(target=run, daemon=True)
                thread.start()
                self.assertTrue(contended.wait(timeout=3), "child must contend on real setup lock")
                self.assertFalse(os.path.lexists(h.local.CHANNEL), "child must not bind while lock is held")
            # Parent released exclusive(h.setup): child acquires it, binds, and serves reconnect!
            self.assertEqual(results.get(timeout=5), "permanent_ready")
            self.assertTrue(os.path.lexists(h.local.CHANNEL))
            with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as peer:
                peer.settimeout(3)
                peer.connect(h.local.CHANNEL)
                peer.sendall(json.dumps(["--resume", SHIP, INSTALLER["installationId"]]).encode())
                self.assertRegex(json.loads(peer.recv(4096)), r"^http://localhost:8789/#[A-Za-z0-9_-]{43}$")
            # Second watcher still fails closed immediately on listener directory lock!
            with self.assertRaises(Stop) as dup:
                with h.watcher().listener():
                    self.fail()
            self.assertEqual(str(dup.exception), "setup_already_running")
        finally:
            g["exclusive"] = orig_exclusive
            os.close(writer)
            if thread is not None:
                thread.join(timeout=5)
            os.close(reader)
        self.assertFalse(os.path.lexists(h.local.CHANNEL))
