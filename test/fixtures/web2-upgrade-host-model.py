"""An offline model of one server for test/web2-upgrade-host.test.ts. The real
command runs against it. The model starts no process and writes no file.

A cut stops the command before or after ANY effect. Then the server restarts or
does not, and either its own boot unit or the operator goes on.
"""
import importlib.util
import io
import json
import os
from pathlib import Path
import runpy
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

LINUX = Path(__file__).resolve().parents[2] / "deploy/linux"
sys.path.insert(0, str(LINUX / "web2-upgrade-host"))
import account  # noqa: E402
import base  # noqa: E402
import clean  # noqa: E402
import download  # noqa: E402
import host  # noqa: E402
import machine  # noqa: E402
import owner  # noqa: E402
import prepare  # noqa: E402
import switch  # noqa: E402
import updates  # noqa: E402

spec = importlib.util.spec_from_file_location("cli", LINUX / "web2-upgrade-host-cli.py")
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)
PLACE = tempfile.TemporaryDirectory()  # What the command writes on every server.
cli.LIBRARY, cli.OPEN, cli.RUN = (Path(PLACE.name, name) for name in ("library", "community-open", "run"))
cli.RUN.mkdir()
SYSTEM_ROOT = Path(PLACE.name, "system")  # Its lock and rules for updates are real files.
(SYSTEM_ROOT / "var/lib/apt").mkdir(parents=True)
FAILURES = cli.RUN / "community-upgrade-site.failures"

APPROVED = owner.Approved  # The other tests replace it.
WEB, AGENT = "pirate-web2-site.service", "pirate-web2-agent-site.service"
PLAN = {"web": WEB, "agent": AGENT, "old": {WEB: "web-1", AGENT: "agent-1"}, "new": {WEB: "web-2", AGENT: "agent-2"}}
BEFORE = ["prepared", "staged", "stopping", "stopped", "backing_up", "backed_up", "retiring_prior", "retired_prior",
          "committed", "creating", "created"]
ROTATED = ["starting_predecessor", *BEFORE]
WHOLE = ({WEB: "web-1", AGENT: "agent-1"}, {WEB: "web-2", AGENT: "agent-2"})


class Cut(BaseException):
    """The power fails, or something kills the command."""


class Server:
    updates = updates.Updates(SYSTEM_ROOT)
    hold_updates, id = host.Host.hold_updates, "site"

    def __init__(self, phases=BEFORE, fail_at=None, always=False, cut=None, after=False):
        self.files, self.loaded, self.running = dict(WHOLE[0]), dict(WHOLE[0]), dict(WHOLE[0])
        self.on, self.boot, self.journal, self.moving = {WEB, AGENT}, 1, None, None
        self.phases, self.fail_at, self.always, self.cut, self.after = phases, fail_at, always, cut, after
        self.count, self.trace, self.lock, self.armed = 0, [], "service", False
        self.locks, self.private, self.locked = [], [], 0
        self.broken, self.agent_lock, self.deactivating = set(), None, {}
        self.done, self.facts, self.home, self.state = {}, {"stateRoot": "/", "origin": "https://site", "nextGeneration": 2, "service": "/service.json"}, "/", Path("/")
        self.done["facts"] = self.facts
        self.done["candidate"] = {"restartDeadlineAt": 1234567890123}
        self.expired, self.refuse, self.lost_container, self.left = False, set(), False, []
        self.live, self.payment, self.until, self.drawing_warnings, self.why, self.said, self.copies, self.late = None, None, None, [], None, "", 0, None
        self.container_running, self.last_check_drawings, self.last_upgrade_flags = True, None, None

    def effect(self, name, change):
        self.count += 1
        self.trace.append(name)
        if self.count == self.cut and not self.after:
            raise Cut(name)
        change()
        web, agent = self.running.get(WEB), self.running.get(AGENT)
        if web:
            # Nothing may ever run from a stale or mismatched definition.
            assert (web, agent, self.boot) in (("web-1", "agent-1", 1), ("web-2", "agent-2", 2), ("web-1", None, 1)), (web, agent, self.boot)
            assert self.journal is None, "the site runs over an open journal"
        if self.count == self.cut:
            raise Cut(name)

    def restart(self):
        """systemd reads the files again. The web unit pulls in the agent."""
        self.agent_lock = self.agent_lock or self.running.get(AGENT)
        self.loaded, self.running = dict(self.files), {}
        self.deactivating.clear()
        started = set(self.on) | ({AGENT} if WEB in self.on else set())
        if WEB in started:
            assert self.files == WHOLE[self.boot - 1] and self.journal is None, ("the site would start wrongly", self.files, self.boot, self.journal)
        for unit in started:
            self.running[unit] = self.files[unit]
        if AGENT in started:
            self.agent_lock = None
        if WEB in started and self.lock != "tool":
            self.lock = "service"

    # What the command uses of Host.
    def open(self): self.locked = 1
    def unlock(self):
        self.updates.release()
        self.locked = 0

    def no_update(self, doing):
        assert self.updates.fd is not None, f"an update of the server could begin during {doing}"

    def clear_copies(self): pass
    def drop_stop_rule(self, unit): pass
    def repeat(self): return "the same command"
    def boot_unit(self): return "boot.service"
    def stage(self): return self.done.get("stage", "ready")
    def active(self, unit): return unit in self.running or unit in self.deactivating
    def settled_active(self, unit):
        if unit in self.deactivating:
            if self.deactivating[unit] is None:
                return None  # Did not settle before STOP_WAIT.
            self.deactivating.pop(unit)
            self.running.pop(unit, None)
            if unit == WEB and self.lock == "service":
                self.lock = None
            return False
        return unit in self.running
    def drawing_container_running(self): return self.container_running
    def enabled(self, unit): return unit in self.on
    def reload_needed(self, unit): return self.loaded[unit] != self.files[unit]
    def read_unit(self, unit): return self.files[unit]
    def leftovers(self): return self.left or (["control-lock"] if self.lock else [])
    def agent_leftovers(self): return [self.agent_lock] if self.agent_lock else []
    def approval_expired(self): return self.expired
    def owner_approved(self): return "owner" in self.done
    def verify_owner(self): pass
    def retire_superseded(self): pass
    def check_takeover_current(self): pass
    def completed_generation(self, binding=None): return self.boot if self.boot > 1 else None
    require_current_generation = machine.Machine.require_current_generation
    def site_up(self): return WEB in self.running and self.lock == "service"
    live_probe_override = None
    def live_probe(self):
        return self.live_probe_override if self.live_probe_override is not None else ("up" if self.site_up() else "down")
    check_rewards = host.Host.check_rewards
    check_live = host.Host.check_live
    site_down_live = host.Host.site_down_live
    drop = host.Host.drop
    attempt = host.Host.attempt
    give_up_live = None
    live_down_confirmed = False
    live_needed_down = False
    live_give_up = None
    live_noted = False
    live_detail = None
    live_waiting = None
    post_room = {"left": 100 * 1024 ** 3, "low": False}
    def helper(self, action, **kwargs):
        if action == "post-room":  # This one copies nothing.
            if isinstance(self.post_room, Exception):
                raise self.post_room
            return self.post_room
        self.copies += 1  # Each of these questions copies the database to /tmp.
        if action == "reward-payments":
            self.last_check_drawings = kwargs.get("checkDrawings", True)
            code = self.payment
            if code and code.startswith("web2_upgrade_reward_drawing_") and not self.last_check_drawings:
                code = None
            return {"code": code,
                    **({"until": self.until} if code and self.until else {}),
                    **({"warnings": list(self.drawing_warnings)} if self.drawing_warnings and self.last_check_drawings else {}),
                    **({"why": self.why} if self.why else {})}
        site_down_arg = kwargs.get("siteDown", False)
        give_up_arg = kwargs.get("giveUpLive")
        code = self.live
        if site_down_arg and code in ("web2_live_paid_purchase_outstanding", "web2_live_paid_quote_open"):
            waiting = self.live_waiting or ({"paid": 1, "quote": False} if code == "web2_live_paid_purchase_outstanding" else {"paid": 0, "quote": True})
            return {"code": None, "waitingOrders": waiting}
        if site_down_arg and code in host.DOWN_GIVABLE and self.live_detail:
            if give_up_arg and give_up_arg == self.live_detail.get("id"):
                return {"code": None, "abandoned": {**self.live_detail, "code": code},
                        **({"waitingOrders": self.live_waiting} if self.live_waiting else {})}
            return {"code": code, "blocking": self.live_detail, **({"until": self.until} if self.until else {})}
        return {"code": code, **({"until": self.until} if code and self.until else {}), **({"why": self.why} if self.why else {})}
    def check_docker(self): pass
    check_writer = host.Host.check_writer
    writer_noted = False
    writer_ok = True
    def writer_running(self): return self.writer_ok
    def check_space(self): pass
    real_check_space = host.Host.check_space
    tell_post_room = host.Host.tell_post_room
    warned = host.Host.warned
    def reachable(self): return False  # As behind some routers.
    def site_answers(self): return WEB in self.running and self.lock == "service"
    def sync_enablement(self): self.effect("sync", lambda: None)
    def arm(self): self.effect("arm", lambda: setattr(self, "armed", True))
    def disarm(self): self.effect("disarm", lambda: setattr(self, "armed", False))

    def verify_agent(self):
        assert AGENT in self.on and self.files[AGENT] == "agent-2"

    def save(self, name, value):
        self.effect(f"save {name}", lambda: self.done.__setitem__(name, value))

    def write_stop_record(self, updates=None, remove=()):
        updates = dict(updates or {})
        remove = tuple(k for k in remove if k not in updates)
        if not any(k in self.done for k in remove) and not any(k not in self.done or self.done[k] != v for k, v in updates.items()):
            return False
        def change():
            for k in remove:
                self.done.pop(k, None)
            self.done.update(updates)
        if "stopped" in updates:
            label = "save stopped"
        elif "stage" in updates:
            label = "save " + updates["stage"]
        else:
            parts = [*updates.keys(), *(f"-{k}" for k in remove if k in self.done)]
            label = "save " + "+".join(parts)
        self.effect(label, change)
        return True

    def save_stage(self, stage):
        if stage == "rolled_back":
            host.clear_live_exception(self, clear_prior_down=False, remove_stopped=True, drop_candidate=True, stage=stage)
        elif stage == "done":
            host.clear_live_exception(self, clear_prior_down=True, remove_stopped=True, stage=stage)
        else:
            self.write_stop_record({"stage": stage})

    def systemctl(self, action, unit=None):
        self.no_update(action)
        def change():
            if action == "disable":
                self.on.discard(unit)
            elif action == "enable":
                self.on.add(unit)
            elif action == "daemon-reload":
                self.loaded = dict(self.files)
            elif action == "start":
                assert self.loaded[unit] == self.files[unit], "started from a stale definition"
                assert unit not in self.deactivating, "started while deactivating"
                if self.files[unit] in self.broken:
                    raise base.Stop("command_failed", command="systemctl")
                if unit == WEB and AGENT not in self.running and self.files[AGENT] not in self.broken:
                    assert self.loaded[AGENT] == self.files[AGENT], "started from a stale definition"
                    self.agent_lock = None
                    self.running[AGENT] = self.loaded[AGENT]
                if unit == AGENT:
                    self.agent_lock = None  # Each version takes over the lock of a dead one.
                self.running[unit] = self.loaded[unit]
                if unit == WEB and self.lock != "tool":
                    self.lock = "service"  # It takes over only a lock of its own kind.
        self.effect(f"{action} {unit}", change)

    def terminate(self, unit):
        self.no_update("terminate")
        def change():
            if unit == WEB and self.late and self.running.get(WEB) == "web-1":
                self.live = self.late  # Someone went live after the last look and before the stop.
            self.deactivating.pop(unit, None)
            self.running.pop(unit, None)
            if unit == WEB and self.lock == "service":
                self.lock = None
        self.effect("terminate " + unit, change)

    def write_unit(self, unit, data):
        assert not self.on and unit not in self.running, "a unit file changed while a boot could start it"
        self.effect("write " + unit, lambda: self.files.__setitem__(unit, data))

    def status(self):
        state = self.moving or ("in_progress" if self.journal not in (None, "completed") else "completed" if self.boot == 2 else "idle")
        return {"state": state, "activeGeneration": self.boot, "journalPhase": self.journal,
                "forwardOnlyBoundaryCrossed": self.boot == 2 or self.journal == "starting"}

    def tool(self, action, *flags):
        """As web2-upgrade-cli.ts: a cut also leaves the lock of the tool."""
        if action == "release-control" and self.lock != "tool":
            return True
        self.no_update(action)
        assert self.lock != "service", "the upgrade needs the control lock"
        self.effect(action + " takes the lock", lambda: setattr(self, "lock", "tool"))
        done = action == "release-control" or self.work(action, flags)
        self.effect(action + " releases the lock", lambda: setattr(self, "lock", None))
        return done

    def work(self, action, flags):
        """What the tool refuses, and what a cut leaves behind."""
        if action in self.refuse:
            return False
        if action in ("rollback", "restore-backup"):
            moving = "rolling_back" if action == "rollback" else "restoring"
            if self.boot == 2 or self.moving not in (None, moving) or (self.journal == "starting") != (action == "restore-backup"):
                return False
            self.effect(action + " begins", lambda: setattr(self, "moving", moving))
            assert action == "rollback" or "--successor-never-opened" in flags, "a job of the new version keeps the site down"
            if self.lost_container and "--allow-absent-pre-swap-successor" not in flags:
                return False
            def finish():
                self.moving = self.journal = None
            self.effect(action + " ends", finish)
            return True
        assert self.boot == 2 or self.running.get(AGENT) == "agent-2", "only the new agent can sign"
        self.last_upgrade_flags = flags
        live_down = bool(self.done.get("priorLiveDown"))
        give_up = self.done.get("giveUpLive") if live_down else None
        give_up_nonce = self.done.get("giveUpLiveNonce") if give_up else None
        expected = ("--wait-for-chain-until", "1234567890123", "--start-stopped-predecessor",
                    *(("--allow-drawing-interruption",) if self.done.get("priorContainerRunning") is False else ()),
                    *(("--site-down-live",) if live_down else ()),
                    *(("--give-up-live", give_up, "--give-up-live-nonce", give_up_nonce) if give_up else ()))
        assert flags == expected, ("the site would stay closed past the signed moment", flags, expected)
        if self.moving:
            return False
        order = [*self.phases, "starting"]
        for phase in order[order.index(self.journal) if self.journal else 0:] if self.boot == 1 else []:
            self.effect("phase " + phase, lambda: setattr(self, "journal", phase))
            if phase == self.fail_at:
                self.fail_at = phase if self.always else None
                return False
        def complete():
            self.boot, self.journal = 2, "completed"
        if self.boot == 1:
            self.effect("phase completed", complete)
        if self.journal and self.fail_at == "completed":
            self.fail_at = "completed" if self.always else None
            return False
        if self.journal:
            self.effect("journal removed", lambda: setattr(self, "journal", None))
        return True


class Owner:
    """Prepares and signs at once."""
    def __init__(self, h, folder): self.h = h
    def all(self, ask=False, speech_units=None): assert self.h.active(WEB)
    def rest(self):
        candidate = dict(self.h.done.get("candidate") or {"restartDeadlineAt": 1234567890123})
        candidate.pop("giveUpLive", None)
        if getattr(self.h, "give_up_live", None):
            if getattr(self.h, "live_give_up", None) is None:
                self.h.check_live()
            payload = self.h.live_give_up
            candidate["giveUpLive"] = {**payload, "approvalNonce": "0" * 64}
        self.h.done.update(candidate=candidate, owner=True, plan=PLAN)


def command(server, *flags, give_up_live=None):
    out = io.StringIO()
    try:
        return command_into(out, server, *flags, give_up_live=give_up_live)
    finally:
        server.said = out.getvalue()


def command_into(out, server, *flags, give_up_live=None):
    with (mock.patch.object(host, "Host", lambda *_: server), mock.patch.object(owner, "Approved", Owner), mock.patch.object(cli.signal, "signal"),
          mock.patch.object(clean, "clean", lambda *_: True),
          mock.patch("sys.stdout", out), mock.patch("sys.stderr", out)):
        return cli.upgrade(Path("/srv/release"), "0" * 64, set(flags), "site", None, give_up_live)


def unit(server):
    """What the boot unit starts: the whole program, not only the upgrade."""
    digest, out = "0" * 64, io.StringIO()
    with (mock.patch.object(host, "Host", lambda *_: server), mock.patch.object(cli.signal, "signal"),
          mock.patch.object(cli, "armed", lambda _: server.armed), mock.patch("os.geteuid", lambda: 0),
          mock.patch("os.umask"), mock.patch.object(cli, "__file__", str(cli.LIBRARY.resolve() / digest / cli.NAME)),
          mock.patch.object(cli, "LIBRARY", cli.LIBRARY.resolve()), mock.patch("sys.stdout", out), mock.patch("sys.stderr", out)):
        code = cli.main(["/srv/release", digest, "--continue", "--site", "site"])
    server.said = out.getvalue()
    return code


def nobody(server):
    """The server restarts and no person comes. systemd repeats a failed boot unit."""
    server.restart()
    for _ in range(6):
        if server.armed and command(server, "--continue") in (0, 1, 4):
            break


class Upgrade(unittest.TestCase):
    def ends(self, s, generation):
        self.assertEqual((s.files, s.running, s.on, s.boot, s.journal, s.armed),
                         (WHOLE[generation - 1],) * 2 + ({WEB, AGENT}, generation, None, False))
        self.assertTrue(s.site_answers(), "the site runs but does not answer")

    def every_cut(self, go_on, **options):
        whole = Server(**options)
        expected = {0: 2, 4: 1}[command(whole)]
        self.ends(whole, expected)
        for number in range(1, whole.count + 1):
            for after in (False, True):
                with self.subTest(cut=whole.trace[number - 1], after=after, go_on=go_on.__name__, options=str(options)):
                    s = Server(cut=number, after=after, **options)
                    with self.assertRaises(Cut):
                        command(s)
                    s.cut = None
                    go_on(s)
                    self.ends(s, s.boot)
                    if options.get("always"):
                        self.assertEqual(s.boot, 1)

    def test_a_power_cut_at_any_moment_needs_nobody(self):
        for phases in (BEFORE, ROTATED):
            self.every_cut(nobody, phases=phases)
            for phase in [*phases, "starting", "completed"]:
                self.every_cut(nobody, phases=phases, fail_at=phase)
            self.every_cut(nobody, phases=phases, fail_at="starting", always=True)

    def test_the_operator_can_repeat_after_any_cut(self):
        def repeat(s):
            for _ in range(4):
                if command(s) in (0, 4):
                    return
        for phase in (None, "created", "starting", "completed"):
            self.every_cut(repeat, fail_at=phase)
        self.every_cut(repeat, fail_at="starting", always=True)

    def test_a_new_version_that_never_answers_gives_the_old_one_back(self):
        s = Server(fail_at="starting", always=True)
        self.assertEqual(command(s), 4)
        self.assertEqual(s.trace.count("phase starting"), 2)
        self.assertIn("restore-backup ends", s.trace)
        self.ends(s, 1)
        s.always = False
        s.fail_at = None
        self.assertEqual(command(s), 0)  # A repeat asks the owner again.
        self.ends(s, 2)

    def test_a_new_key_agent_that_cannot_start_gives_the_old_version_back(self):
        """Broken from the start, with a power cut at any moment and nobody there."""
        def broken():
            s = Server()
            s.broken.add("agent-2")
            return s
        whole = broken()
        self.assertEqual(command(whole), 4)
        self.ends(whole, 1)
        for number in range(1, whole.count + 1):
            for after in (False, True):
                with self.subTest(cut=whole.trace[number - 1], after=after):
                    s = broken()
                    s.cut, s.after = number, after
                    try:
                        command(s)  # A start that fails has no moment after it.
                        self.assertTrue(after and whole.trace[number - 1] == "start " + AGENT)
                    except Cut:
                        s.cut = None
                        nobody(s)
                    self.ends(s, 1)

    def test_a_key_agent_that_never_starts_again_after_a_power_cut_gives_the_old_version_back(self):
        """The new agent ran, and the cut leaves its lock."""
        for phases, fails in ((BEFORE, None), (ROTATED, None), (BEFORE, "created")):
            whole, locks = Server(phases, fails, bool(fails)), 0
            command(whole)
            for number in range(1, whole.count + 1):
                s = Server(phases, fails, bool(fails), cut=number, after=True)
                with self.assertRaises(Cut):
                    command(s)
                if s.boot == 2:
                    break  # Then only the new version may run, docs/deferred/upgrade-recovery.md.
                with self.subTest(cut=whole.trace[number - 1], phases=phases, fails=fails):
                    s.cut = None
                    s.broken.add("agent-2")
                    locks += s.running.get(AGENT) == "agent-2"
                    nobody(s)
                    self.ends(s, 1)
            self.assertGreater(locks, 5)

    def test_a_cut_after_completion_needs_no_key_agent_to_remove_the_journal(self):
        """The site still needs its agent. Once that starts, one repeat is enough."""
        whole = Server()
        command(whole)
        first = whole.trace.index("phase completed") + 1
        for number in range(first, whole.trace.index("save forward") + 2):
            with self.subTest(cut=whole.trace[number - 1]):
                s = Server(cut=number, after=True)
                with self.assertRaises(Cut):
                    command(s)
                s.cut = None
                s.broken.add("agent-2")
                s.restart()
                self.assertEqual((command(s), s.stage(), s.journal, s.armed), (5, "forward", None, True))
                s.broken.clear()
                self.assertEqual(command(s), 0)
                self.ends(s, 2)

    def test_a_completed_upgrade_with_its_journal_is_not_done(self):
        """The service refuses to start over the journal, and `done` ends every repeat."""
        s = Server(fail_at="completed", always=True)
        self.assertEqual(command(s), 5)
        self.assertEqual((s.stage(), s.running.get(WEB), s.on, s.armed), ("held", None, set(), True))
        s.always, s.fail_at = False, None
        nobody(s)
        self.ends(s, 2)

    def test_a_person_who_was_cut_while_completing_it_by_hand_can_repeat(self):
        s = Server(fail_at="created", always=True)
        s.refuse.add("rollback")
        self.assertEqual((command(s), s.stage()), (5, "undo"))
        s.boot, s.journal, s.moving = 2, "completed", None
        self.assertEqual((command(s), s.stage()), (5, "held"))
        self.assertEqual(command(s), 0)
        self.ends(s, 2)

    def test_a_restore_that_a_person_gave_up_ends_with_a_repeat(self):
        """Giving it up keeps the new version and the journal, which holds its work."""
        for still_refused, code, generation in ((False, 4, 1), (True, 0, 2)):
            with self.subTest(still_refused=still_refused):
                s = Server(fail_at="starting", always=True)
                s.refuse.add("restore-backup")
                self.assertEqual(command(s), 5)
                s.moving, s.always, s.fail_at = "restoring", False, None
                self.assertEqual((command(s), s.moving), (5, "restoring"))
                s.moving = None  # By hand: abort-restore-pre-swap.
                if not still_refused:
                    s.refuse.clear()
                while (last := command(s)) == 5:
                    pass
                self.assertEqual(last, code)
                self.ends(s, generation)

    def test_a_restore_that_lost_the_new_container_goes_on(self):
        s = Server(fail_at="starting", always=True)
        s.lost_container = True
        self.assertEqual(command(s), 4)
        self.ends(s, 1)

    def test_a_refused_way_back_keeps_both_services_stopped(self):
        for action, phase in (("rollback", "created"), ("restore-backup", "starting")):
            with self.subTest(action=action):
                s = Server(fail_at=phase, always=True)
                s.refuse.add(action)
                self.assertEqual(command(s), 5)
                s.restart()
                self.assertEqual((s.running, s.on, s.armed), ({}, set(), True))
                self.assertEqual(command(s, "--continue"), 5)
                s.refuse.clear()
                self.assertEqual(command(s, "--continue"), 4)
                self.ends(s, 1)

    def test_a_refusal_before_the_stop_leaves_the_site_alone(self):
        s = Server()
        s.expired = True
        self.assertEqual(command(s), 1)
        self.assertNotIn("terminate " + WEB, s.trace)
        self.ends(s, 1)

    def test_unfinished_live_work_costs_no_outage_and_no_approval(self):
        for code in ("web2_live_paid_capture_active", "web2_live_capture_active"):
            with self.subTest(code=code):
                s = Server()
                s.live = code
                self.assertEqual(command(s), 1)
                self.assertNotIn("terminate " + WEB, s.trace)
                self.assertTrue(s.owner_approved())
                self.ends(s, 1)
                s.live = None
                self.assertEqual(command(s), 0)
                self.ends(s, 2)

    def test_an_open_prize_payment_costs_no_outage_and_no_approval(self):
        s = Server()
        s.payment = "web2_upgrade_old_reward_payment_in_flight"
        self.assertEqual(command(s), 1)
        self.assertNotIn("terminate " + WEB, s.trace)
        self.assertTrue(s.owner_approved())
        self.ends(s, 1)
        s.payment = None
        self.assertEqual(command(s), 0)
        self.ends(s, 2)

    def test_an_active_prize_drawing_refuses_before_stop_with_wait_time(self):
        for code, phrase in (
            ("web2_upgrade_reward_drawing_opening", "being opened"),
            ("web2_upgrade_reward_drawing_closing_soon", "closes within 60 minutes"),
            ("web2_upgrade_reward_drawing_sealing", "closing or being sealed"),
            ("web2_upgrade_reward_drawing_awaiting_draw", "waiting to be drawn"),
            ("web2_upgrade_reward_drawing_overdue", "passed its deadline"),
        ):
            with self.subTest(code=code):
                s = Server()
                s.payment, s.until = code, "2026-12-26T02:30:00.000Z"
                self.assertEqual(command(s), 1)
                self.assertNotIn("terminate " + WEB, s.trace)
                self.assertTrue(s.owner_approved())
                self.assertIn(phrase, s.said)
                self.assertIn("Look again at 2026-12-26 02:30:00 UTC.", s.said)
                self.assertNotIn("Wait until", s.said)
                self.assertIn('"until": "2026-12-26T02:30:00.000Z"', s.said)
                self.ends(s, 1)
                s.payment = s.until = None
                self.assertEqual(command(s), 0)
                self.ends(s, 2)

        # Uncomputable drawing time warns without blocking.
        s_warn = Server()
        s_warn.drawing_warnings = ["reward_anchor_slots:manual_01"]
        self.assertEqual(command(s_warn), 0)
        self.assertIn('"warning": "reward_drawing_time_unknown"', s_warn.said)
        self.assertIn("reward_anchor_slots:manual_01", s_warn.said)
        self.ends(s_warn, 2)

        # Host.drawing_container_running reads container state from Docker and fails closed (True) if unreadable.
        h_ctr = host.Host("site", "0" * 64)
        self.assertIs(h_ctr.drawing_container_running(), True)  # No facts yet -> assume running.
        h_ctr.facts = {"containers": [{"name": "pirate-web2-site-gen-2"}]}
        for label, rc, stdout, expected in (
            ("running", 0, b'[{"State":{"Running":true}}]', True),
            ("stopped", 0, b'[{"State":{"Running":false}}]', False),
            ("missing_state", 0, b"[{}]", True),
            ("missing_running", 0, b'[{"State":{}}]', True),
            ("non_bool_running_zero", 0, b'[{"State":{"Running":0}}]', True),
            ("non_bool_running_str", 0, b'[{"State":{"Running":"false"}}]', True),
            ("non_object_row", 0, b"[null]", True),
            ("docker_error", 1, b"", True),
            ("bad_json", 0, b"not-json", True),
            ("missing_row", 0, b"[]", True),
        ):
            with self.subTest(container_inspect=label):
                h_ctr.docker = lambda *args, **kw: subprocess.CompletedProcess(args, rc, stdout, b"")
                self.assertIs(h_ctr.drawing_container_running(), expected)

        # Web unit stopped vs container stopped:
        # a stopped web unit does NOT stop the drawing container; only a stopped container bypasses drawings.
        class DownOwner(Owner):
            def all(self, ask=False, speech_units=None):
                self.h.check_rewards()
        def run_down(server):
            out = io.StringIO()
            with (mock.patch.object(host, "Host", lambda *_: server), mock.patch.object(owner, "Approved", DownOwner),
                  mock.patch.object(cli.signal, "signal"), mock.patch.object(clean, "clean", lambda *_: True),
                  mock.patch("sys.stdout", out), mock.patch("sys.stderr", out)):
                code = cli.upgrade(Path("/srv/release"), "0" * 64, set(), "site")
            server.said = out.getvalue()
            return code

        # 1. Web unit stopped + container STILL running + drawing in 30 minutes -> REFUSES!
        s_unit_down = Server()
        s_unit_down.running.pop(WEB, None)
        s_unit_down.lock = None
        s_unit_down.container_running = True
        s_unit_down.payment, s_unit_down.until = "web2_upgrade_reward_drawing_closing_soon", "2026-12-26T02:30:00.000Z"
        self.assertEqual(run_down(s_unit_down), 1)
        self.assertIs(s_unit_down.last_check_drawings, True)
        self.assertIn("web2_upgrade_reward_drawing_closing_soon", s_unit_down.said)
        # Once the drawing clears, upgrade proceeds WITHOUT --allow-drawing-interruption (priorContainerRunning=True).
        s_unit_down.payment = s_unit_down.until = None
        self.assertEqual(run_down(s_unit_down), 0)
        self.assertIs(s_unit_down.done.get("priorContainerRunning"), True)
        self.assertNotIn("--allow-drawing-interruption", s_unit_down.last_upgrade_flags)
        self.ends(s_unit_down, 2)

        # 2. Container stopped + drawing in 30 minutes -> LETS THROUGH with --allow-drawing-interruption.
        s_ctr_down = Server()
        s_ctr_down.running.pop(WEB, None)
        s_ctr_down.lock = None
        s_ctr_down.container_running = False
        s_ctr_down.payment, s_ctr_down.until = "web2_upgrade_reward_drawing_closing_soon", "2026-12-26T02:30:00.000Z"
        self.assertEqual(run_down(s_ctr_down), 0)
        self.assertIs(s_ctr_down.last_check_drawings, False)
        self.assertIs(s_ctr_down.done.get("priorContainerRunning"), False)
        self.assertIn("--allow-drawing-interruption", s_ctr_down.last_upgrade_flags)
        self.ends(s_ctr_down, 2)

        # 3. Old IN_FLIGHT payment STILL refuses both when web unit is stopped (container running) and when container is stopped.
        for ctr_up in (True, False):
            with self.subTest(in_flight_container_running=ctr_up):
                s_pay = Server()
                s_pay.running.pop(WEB, None)
                s_pay.lock = None
                s_pay.container_running = ctr_up
                s_pay.payment = "web2_upgrade_old_reward_payment_in_flight"
                self.assertEqual(run_down(s_pay), 1)
                self.assertIs(s_pay.last_check_drawings, ctr_up)
                self.assertIn("web2_upgrade_old_reward_payment_in_flight", s_pay.said)

        # 4. Cut after "stopped" saved with stopped container; on repeat the container runs again while web unit stays down:
        #    hold() must save priorContainerRunning=True before going on, and upgrade() must NOT pass --allow-drawing-interruption.
        probe = Server()
        probe.running.pop(WEB, None)
        probe.lock = None
        probe.container_running = False
        self.assertEqual(run_down(probe), 0)
        stop_idx = probe.trace.index("save stopped") + 1
        s_cut = Server(cut=stop_idx, after=True)
        s_cut.running.pop(WEB, None)
        s_cut.lock = None
        s_cut.container_running = False
        with self.assertRaises(Cut):
            run_down(s_cut)
        self.assertEqual((s_cut.done.get("stopped"), s_cut.done.get("priorContainerRunning"), s_cut.active(WEB)), (True, False, False))
        s_cut.cut = None
        s_cut.container_running = True  # Container runs again while web unit stays down.
        self.assertEqual(run_down(s_cut), 0)
        self.assertIs(s_cut.done.get("priorContainerRunning"), True)
        self.assertNotIn("--allow-drawing-interruption", s_cut.last_upgrade_flags)
        self.ends(s_cut, 2)

    def test_a_state_that_cannot_be_read_costs_no_outage_and_no_approval(self):
        for name, code in (("live", "web2_live_paid_state_unavailable"), ("live", "web2_live_state_unavailable"),
                           ("payment", "web2_upgrade_reward_payment_state_unavailable")):
            with self.subTest(code=code):
                s = Server()
                setattr(s, name, code)
                # The operator reads the true reason.
                for s.why, told in ((None, "may be damaged"), ("busy", "wrote to it during every try"), ("full", "no room")):
                    self.assertEqual(command(s), 1)
                    self.assertIn(told, s.said)
                self.assertNotIn("terminate " + WEB, s.trace)
                self.assertTrue(s.owner_approved())
                self.ends(s, 1)

    def test_every_disk_that_is_written_is_checked_before_the_stop(self):
        gib, tight, left = 1024 ** 3, None, 1024 ** 2
        size = {"/run/systemd/system": gib}  # A part of the memory.
        names = ["/state/database", "/state/maintenance", "/state", "/binding", "/srv/release", "/docker", "/var/lib/pirate-web2-upgrade",
                 "/var/lib/pirate-web2-setup", "/var/lib/pirate-web2-keys", "/etc/systemd/system", *size]
        def disk(path):
            if str(path) == tight:
                return names.index(str(path)), left
            return names.index(str(path)), size.get(str(path), 100 * gib)
        s = Server()
        s.facts.update(stateRoot="/state", databaseDirectory="/state/database", maintenanceDirectory="/state/maintenance", bindingDirectory="/binding",
                       databaseCopies={"maintenance": 3, "database": 2})
        s.done["place"] = {"root": "/srv/release"}
        s.as_service, s.docker_folders = lambda args: str(gib).encode(), lambda: ["/docker"]
        s.check_space = s.real_check_space
        with mock.patch.object(base, "disk", disk):
            for tight in names:
                with self.subTest(full=tight):
                    self.assertEqual(command(s), 1)
                    self.assertEqual(s.copies, 0)
                    self.assertNotIn("terminate " + WEB, s.trace)
                    self.assertTrue(s.owner_approved())
            # Room to go forward but not back: one byte less than 3 and 2 copies of 1 GiB.
            for tight, copies in (("/state/maintenance", 3), ("/state/database", 2)):
                left = (copies + 2) * gib + gib // 2 - 1
                with self.subTest(nearly=tight):
                    self.assertEqual(command(s), 1)
                    self.assertNotIn("terminate " + WEB, s.trace)
            left += 1
            self.assertEqual(command(s), 0)
        self.ends(s, 2)

    def test_a_disk_with_discard_is_named_once_and_refuses_nothing(self):
        gib, devices = 1024 ** 3, {"/state/maintenance": 7, "/docker": 8, "/binding": 10}
        row = "3{0} 1 0:{0} / {1} {2} shared:1 - ext4 /dev/vd{0} {3}"
        used, twice = row.format(7, "/state/maintenance", "rw", "rw,discard"), row.format(7, "/again", "rw", "rw,discard")
        others = [row.format(9, "/elsewhere", "rw", "rw,discard"), row.format(10, "/binding", "rw", "rw,nodiscard"), "a broken line"]
        for text, mounts in (("\n".join([used, twice, *others, row.format(8, "/docker", "rw,discard", "rw")]), ["/state/maintenance", "/docker"]),
                             ("\n".join(others), None), (None, None)):
            with self.subTest(mounts=mounts, text=text), tempfile.TemporaryDirectory() as folder:
                if text:
                    Path(folder, "mountinfo").write_text(text)
                s = Server()
                s.facts.update(stateRoot="/state", databaseDirectory="/state", maintenanceDirectory="/state/maintenance", bindingDirectory="/binding",
                               databaseCopies={"maintenance": 3, "database": 2})
                s.done["place"] = {"root": "/srv/release"}
                s.as_service, s.docker_folders = lambda args: str(gib).encode(), lambda: ["/docker"]
                s.check_space = s.real_check_space
                with (mock.patch.object(base, "disk", lambda path: (devices.get(str(path), 1), 100 * gib)),
                      mock.patch.object(base, "MOUNTS", Path(folder, "mountinfo"))):
                    self.assertEqual(command(s), 0)
                said = [json.loads(line) for line in s.said.splitlines()]
                self.assertEqual([line["mounts"] for line in said if line.get("warning") == "disk_mounted_with_discard"], [mounts] if mounts else [])
                self.ends(s, 2)

    def test_the_room_for_new_posts_is_told_before_the_stop_and_refuses_nothing(self):
        gib = 1024 ** 3
        for answer, warning, told in (
            ({"left": 100 * gib, "low": False}, None, None),
            ({"left": 3 * gib, "low": True}, "little_room_for_new_posts", "about 3.0 GiB are left"),
            ({"left": -2 * gib, "low": True}, "no_room_for_new_posts", "2.0 GiB more must be free"),
            (base.Stop("tool_failed"), "post_room_unknown", "takes no new posts"), ({}, "post_room_unknown", "takes no new posts"),
        ):
            with self.subTest(warning=warning, answer=answer):
                s = Server()
                s.facts.update(stateRoot="/state", databaseDirectory="/state", maintenanceDirectory="/state", bindingDirectory="/state",
                               databaseCopies={"maintenance": 3, "database": 2})
                s.done["place"], s.post_room = {"root": "/srv/release"}, answer
                s.as_service, s.docker_folders = lambda args: b"1", lambda: ["/docker"]
                s.check_space = s.real_check_space
                with mock.patch.object(base, "disk", lambda path: (1, 100 * gib)):
                    self.assertEqual(command(s), 0)
                rows = [json.loads(line) for line in s.said.splitlines()]
                found = [row for row in rows if "post" in row.get("warning", "")]
                self.assertEqual([row["warning"] for row in found], [warning] if warning else [])
                if told:
                    self.assertIn(told, found[0]["next"])
                self.ends(s, 2)

    def test_boot_mounts_that_can_keep_the_server_down_are_named(self):
        with tempfile.TemporaryDirectory() as folder:
            s = Server()
            s.facts.update(stateRoot="/state", databaseDirectory="/state", maintenanceDirectory="/state", bindingDirectory="/state",
                           databaseCopies={"maintenance": 3, "database": 2})
            s.done["place"] = {"root": "/srv/release"}
            s.as_service, s.docker_folders = lambda args: b"1", lambda: ["/docker"]
            s.check_space, s.updates = s.real_check_space, updates.Updates(folder)
            Path(folder, "etc").mkdir()
            Path(folder, "etc/fstab").write_text("LABEL=BOOT /boot ext4 defaults 0 2\n")
            (Path(folder) / "var/lib/apt").mkdir(parents=True)
            with (mock.patch.object(base, "disk", lambda path: (1, 100 * 1024 ** 3)), mock.patch.object(base, "MOUNTS", Path(folder, "none"))):
                self.assertEqual(command(s), 0)
            said = [json.loads(line) for line in s.said.splitlines()]
            self.assertEqual([line["mounts"] for line in said if line.get("warning") == "server_start_needs_boot_mounts"], [["/boot"]])

    def test_a_running_update_of_the_server_is_waited_for(self):
        """Before the stop the command gives up and the site runs on. With the site
        down it goes on. In both cases updates are free again afterwards."""
        with mock.patch.dict(host.UPDATE_WAIT, {False: 0, True: 0}):
            s = Server()
            other = updates.Updates(SYSTEM_ROOT)
            self.assertTrue(other.hold(0, lambda: None))
            try:
                self.assertEqual((command(s), s.trace), (1, []))
                self.assertIn("system_update_running", s.said)
                self.assertIn("waiting_for_system_update", s.said)
                # The boot unit must not take that for a decision.
                s.done.update(owner=True, plan=PLAN)
                self.assertEqual(command(s, "--continue"), 5)
                self.assertEqual(s.running, WHOLE[0])
                # Stopped by an earlier run: the site must not stay down for an update.
                s.no_update = lambda doing: None
                s.running, s.lock, s.on = {}, None, set()
                s.done["stage"] = "held"
                self.assertEqual(command(s, "--continue"), 0)
                self.assertIn("system_update_still_runs", s.said)
            finally:
                other.release()
            self.assertTrue(other.hold(0, lambda: None))
            other.release()

    def test_the_old_version_returns_with_the_reason(self):
        s = Server()
        s.refuse.add("upgrade")  # As when a live began in the last moment.
        s.done["refused"] = "web2_live_paid_capture_active"
        self.assertEqual(command(s), 4)
        self.ends(s, 1)
        self.assertIn('"reason": "web2_live_paid_capture_active"', s.said)
        self.assertIn("Repeat the command when it has ended", s.said)

    def test_a_failing_way_back_prints_the_first_refusal(self):
        s = Server(fail_at="created", always=True)
        s.refuse.add("rollback")
        s.done["refused"] = "web2_upgrade_activation_receipt_unsettled"
        self.assertEqual(command(s), 5)
        self.assertIn('"refused": "web2_upgrade_activation_receipt_unsettled"', s.said)
        # Host.tool keeps the first refusal reason across failed retries and clears it on success.
        h = host.Host("site", "a" * 64)
        h.done["operation"] = {"file": "/op.json", "sha256": "0" * 64}
        saved = []
        def fake_save(name, value):
            h.done[name] = value
            saved.append((name, value))
            return value
        h.save = fake_save
        replies = iter([
            subprocess.CompletedProcess([], 1, b"", b"Error: web2_upgrade_activation_receipt_unsettled\n"),
            subprocess.CompletedProcess([], 1, b"", b"plain crash without code\n"),
            subprocess.CompletedProcess([], 1, b"", b"Error: web2_upgrade_in_progress\n"),
            subprocess.CompletedProcess([], 0, b"", b""),
        ])
        h.release_tool = lambda *args, **kwargs: next(replies)
        self.assertFalse(h.tool("upgrade"))
        self.assertEqual(h.done["refused"], "web2_upgrade_activation_receipt_unsettled")
        self.assertFalse(h.tool("upgrade"))
        self.assertEqual(h.done["refused"], "web2_upgrade_activation_receipt_unsettled")
        self.assertFalse(h.tool("upgrade"))
        self.assertEqual(h.done["refused"], "web2_upgrade_activation_receipt_unsettled")
        self.assertTrue(h.tool("upgrade"))
        self.assertIsNone(h.done["refused"])
        self.assertEqual(saved, [("refused", "web2_upgrade_activation_receipt_unsettled"), ("refused", None)])
        # A new attempt after rolled_back clears the earlier refusal reason.
        s2 = Server()
        s2.refuse.add("upgrade")
        s2.done["refused"] = "web2_upgrade_activation_receipt_unsettled"
        self.assertEqual(command(s2), 4)
        self.assertIn('"reason": "web2_upgrade_activation_receipt_unsettled"', s2.said)
        s2.refuse.clear()
        s2.fail_at, s2.always = "staged", True
        self.assertEqual(command(s2), 4)
        self.assertNotIn("web2_upgrade_activation_receipt_unsettled", s2.said)

    def test_a_look_at_the_database_that_is_interrupted_leaves_no_copy(self):
        """A real program that Ctrl-C does not reach, because it has its own session."""
        h = host.Host("site", "a" * 64)
        with tempfile.TemporaryDirectory() as folder:
            program = ("import os, sys, time; os.mkdir(f'{sys.argv[1]}/pirate-web2-inspect-{os.getpid()}-abc123', 0o700); time.sleep(60)")
            h.release_tool = lambda *_, feed, **options: h.run([sys.executable, "-c", program, folder], feed=feed, **options)
            h.as_service = lambda args: account.files([args[0], folder])
            def press():
                for _ in range(1000):
                    if os.listdir(folder):
                        break
                    time.sleep(0.01)
                os.kill(os.getpid(), signal.SIGINT)
            before = signal.signal(signal.SIGINT, signal.default_int_handler)
            try:
                with mock.patch.object(account, "UID", os.getuid()):
                    threading.Thread(target=press).start()
                    with self.assertRaises(KeyboardInterrupt):
                        h.helper("live-work", service="/service.json")
            finally:
                signal.signal(signal.SIGINT, before)
            self.assertEqual(os.listdir(folder), [])

    def test_helper_timeout_ends_children_clears_copies_and_follows_existing_paths(self):
        """Every helper question has a finite time limit, kills its children on timeout,
        clears half-copied DB snapshots, and follows existing refusal/reopen paths."""
        # 1. Every helper action passes a positive finite timeout to release_tool.
        seen_timeouts = {}
        h_check = host.Host("site", "a" * 64)
        def record_tool(script, action, *, feed, seconds=None):
            seen_timeouts[action] = seconds
            return subprocess.CompletedProcess([], 0, b"{}", b"")
        h_check.release_tool = record_tool
        for action in ("facts", "private-playback", "ens-page", "primary-approval",
                       "live-work", "post-room", "reward-payments", "container-digests",
                       "agent-config", "web-unit"):
            h_check.helper(action, service="/service.json")
        self.assertEqual(seen_timeouts["live-work"], 3600)
        self.assertEqual(seen_timeouts["reward-payments"], 3600)
        self.assertEqual(seen_timeouts["private-playback"], 900)
        for action in ("facts", "ens-page", "primary-approval",
                       "post-room", "container-digests", "agent-config", "web-unit"):
            self.assertEqual(seen_timeouts[action], 300)

        # 2. A hanging helper that spawns a child and creates a snapshot dir is killed
        #    together with its child, and its snapshot copy is removed.
        h = host.Host("site", "a" * 64)
        with tempfile.TemporaryDirectory() as folder:
            pid_file = Path(folder) / "child.pid"
            program = (
                "import os, subprocess, sys, time; "
                "folder, pid_file = sys.argv[1], sys.argv[2]; "
                "os.mkdir(f'{folder}/pirate-web2-inspect-{os.getpid()}-dead01', 0o700); "
                "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']); "
                "open(pid_file, 'w').write(str(child.pid)); "
                "time.sleep(60)"
            )
            h.release_tool = lambda *_, feed, seconds=None, **options: h.run(
                [sys.executable, "-c", program, folder, str(pid_file)], feed=feed, seconds=seconds, **options)
            h.as_service = lambda args: account.files([args[0], folder])
            with mock.patch.object(account, "UID", os.getuid()), \
                 mock.patch.dict(machine.HELPER_WAIT, {"live-work": 0.4}):
                with self.assertRaises(base.Stop) as ctx:
                    h.helper("live-work", service="/service.json")
            self.assertEqual(ctx.exception.reason, "command_timed_out")
            self.assertEqual(ctx.exception.facts.get("seconds"), 0.4)
            # Half-copied snapshot directory was removed.
            self.assertEqual([n for n in os.listdir(folder) if n.startswith("pirate-web2-inspect-")], [])
            # Child process in the helper's process group was also killed.
            child_pid = int(pid_file.read_text().strip())
            deadline = time.monotonic() + 2.0
            alive = True
            while time.monotonic() < deadline:
                try:
                    os.kill(child_pid, 0)
                except ProcessLookupError:
                    alive = False
                    break
                time.sleep(0.05)
            self.assertFalse(alive, f"helper child pid {child_pid} survived timeout")

        # 3. Before the stop: live-work timeout refuses with exit 1 and nothing stopped.
        s_before = Server()
        s_before.helper = lambda action, **req: (_ for _ in ()).throw(
            base.Stop("command_timed_out", command="node", seconds=600)) if action == "live-work" else Server.helper(s_before, action, **req)
        self.assertEqual(command(s_before), 1)
        self.assertIn('"error": "command_timed_out"', s_before.said)
        self.assertTrue(s_before.active(WEB))
        self.assertFalse(s_before.done.get("stopped"))

        # 4. Right after the stop (in hold -> check_switch_live): live-work timeout
        #    reopens the old site and exits 1 with the old site running again.
        s_after = Server()
        calls = {"live-work": 0}
        orig_helper = s_after.helper
        def timeout_after_stop(action, **req):
            if action == "live-work":
                calls["live-work"] += 1
                if calls["live-work"] >= 2:
                    raise base.Stop("command_timed_out", command="node", seconds=600)
            return orig_helper(action, **req)
        s_after.helper = timeout_after_stop
        self.assertEqual(command(s_after), 1)
        self.assertIn('"error": "command_timed_out"', s_after.said)
        self.assertTrue(s_after.active(WEB))
        self.assertTrue(s_after.enabled(WEB))
        self.assertFalse(s_after.done.get("stopped"))
        self.assertEqual(s_after.stage(), "ready")

        # 5. Failed clear_copies on timeout (or unremovable copy in account.py) warns instead of swallowing.
        h_warn = host.Host("site", "a" * 64)
        h_warn.release_tool = lambda *args, **kwargs: (_ for _ in ()).throw(
            base.Stop("command_timed_out", command="node", seconds=3600))
        h_warn.clear_copies = lambda: (_ for _ in ()).throw(base.Stop("command_failed", command="python3"))
        with mock.patch("sys.stdout", io.StringIO()) as out:
            with self.assertRaises(base.Stop) as ctx_warn:
                h_warn.helper("live-work", service="/service.json")
        self.assertEqual(ctx_warn.exception.reason, "command_timed_out")
        self.assertEqual(ctx_warn.exception.facts.get("action"), "live-work")
        self.assertIn('"warning": "clear_copies_failed"', out.getvalue())

        with tempfile.TemporaryDirectory() as folder:
            stuck = [Path(folder) / f"pirate-web2-inspect-999999-stuck{i:02d}" for i in range(12)]
            for path in stuck:
                path.mkdir(mode=0o700)
            h_rm = host.Host("site", "a" * 64)
            h_rm.as_service = lambda args: account.files([args[0], folder])
            with mock.patch.object(account, "UID", os.getuid()), \
                 mock.patch.object(account, "running", lambda pid: False), \
                 mock.patch.object(account.shutil, "rmtree", side_effect=PermissionError("busy")), \
                 mock.patch("sys.stdout", io.StringIO()) as out:
                h_rm.clear_copies()
            warned = json.loads(out.getvalue().strip())
            self.assertEqual(warned["warning"], "clear_copies_failed")
            self.assertEqual(warned["count"], 12)
            self.assertEqual(len(warned["paths"]), 10)

        # 6. post-room timeout warns and continues; private-playback timeout after start
        #    propagates command_timed_out and CLI forward guidance names the playback timeout.
        s_room = Server()
        s_room.helper = lambda action, **req: (_ for _ in ()).throw(
            base.Stop("command_timed_out", command="node", seconds=300))
        with mock.patch("sys.stdout", io.StringIO()) as out:
            host.Host.tell_post_room(s_room)
        self.assertIn('"warning": "post_room_unknown"', out.getvalue())

        s_pb = Server()
        with tempfile.TemporaryDirectory() as setup_dir:
            site_dir = Path(setup_dir) / s_pb.id
            site_dir.mkdir()
            pins = {name: "a" * 64 for name in (
                "private-live.json", "private-live-units.json", "private-author.json", "private-author-units.json")}
            (site_dir / "steps.json").write_text(json.dumps({
                "prepare": {"host": setup_dir}, "playback": {"host": setup_dir, "files": pins}}))
            s_pb.facts = {**s_pb.facts, "hostnameMode": "hns-primary", "writer": "here",
                          "generation": 1, "nextGeneration": 2, "primaryPlacement": {"liveSha256": "b" * 64}}
            s_pb.done.update(release={"writerFiles": {name: "c" * 64 for name in host.WRITER_FILES}}, privateBoot=["d" * 64])
            s_pb.helper = lambda action, **req: (_ for _ in ()).throw(
                base.Stop("command_timed_out", command="node", seconds=900, action="private-playback"))
            with mock.patch.object(host, "SETUP", Path(setup_dir)), \
                 mock.patch.object(host, "private_units", lambda *a, **kw: None):
                with self.assertRaises(base.Stop) as ctx_pb:
                    host.check_private_boot(s_pb, "done")
            self.assertEqual(ctx_pb.exception.reason, "command_timed_out")
            self.assertEqual(ctx_pb.exception.facts.get("seconds"), 900)
            self.assertEqual(ctx_pb.exception.facts.get("action"), "private-playback")
            # private_proofs with repair=True and down site falls back to running=False on private-playback timeout;
            # without repair, or on a site that is up, it re-raises command_timed_out.
            seen_running = []
            def repair_helper(action, **req):
                seen_running.append(req.get("running"))
                if req.get("running"):
                    raise base.Stop("command_timed_out", command="node", seconds=900, action="private-playback")
                return {"code": None, "application": None, "reader": None}
            s_pb.helper = repair_helper
            with mock.patch.object(host, "SETUP", Path(setup_dir)), \
                 mock.patch.object(host, "private_units", lambda *a, **kw: None), \
                 mock.patch.object(host, "site_down", lambda h: True):
                self.assertEqual(host.private_proofs(s_pb, 1, repair=True), [])
                self.assertEqual(seen_running, [True, False])
                with self.assertRaises(base.Stop) as ctx_norep:
                    host.private_proofs(s_pb, 1, repair=False)
                self.assertEqual(ctx_norep.exception.reason, "command_timed_out")
            with mock.patch.object(host, "SETUP", Path(setup_dir)), \
                 mock.patch.object(host, "private_units", lambda *a, **kw: None), \
                 mock.patch.object(host, "site_down", lambda h: False):
                with self.assertRaises(base.Stop) as ctx_up:
                    host.private_proofs(s_pb, 1, repair=True)
                self.assertEqual(ctx_up.exception.reason, "command_timed_out")

            # Forward-stage CLI guidance calls out the playback timeout, not an unfinished start.
            s_fwd = Server()
            s_fwd.boot = 2
            s_fwd.running.clear()
            s_fwd.on.clear()
            s_fwd.files = dict(PLAN["new"])
            s_fwd.loaded = dict(PLAN["new"])
            s_fwd.facts = {**s_pb.facts, "installationId": s_fwd.id, "communityId": "0x" + "1" * 64,
                           "origin": "https://site.hns", "serverIpv4": "192.0.2.1", "priorRoot": "/old",
                           "names": {"hns": True, "ens": False}}
            s_fwd.done.update(stage="forward", plan=PLAN, place={"root": "/new"}, candidate={},
                              release=s_pb.done["release"], privateBoot=["d" * 64], facts=s_fwd.facts)
            real_save_stage = host.Host.save_stage
            s_fwd.save_stage = lambda stage: real_save_stage(s_fwd, stage)
            s_fwd.helper = lambda action, **req: (
                (_ for _ in ()).throw(base.Stop("command_timed_out", command="node", seconds=900, action="private-playback"))
                if action == "private-playback" else {**s_fwd.facts, "generation": 2, "priorRoot": "/new"})
            with mock.patch.object(host, "SETUP", Path(setup_dir)), \
                 mock.patch.object(host, "private_units", lambda *a, **kw: None):
                self.assertEqual(command(s_fwd), 5)
            self.assertIn('"error": "command_timed_out"', s_fwd.said)
            self.assertIn('"stage": "forward"', s_fwd.said)
            self.assertIn("check of private Live playback timed out", s_fwd.said)
            self.assertNotIn("did not finish starting", s_fwd.said)

    def pressed(self, run):
        """A real SIGINT with the real handlers. What a person sees, and the exit code."""
        before, kept = signal.signal(signal.SIGINT, signal.default_int_handler), os.dup(2)
        with tempfile.TemporaryFile() as seen:
            os.dup2(seen.fileno(), 2)
            try:
                with mock.patch("sys.stdout", io.StringIO()), mock.patch("sys.stderr", open(2, "w", closefd=False)):
                    code = run()
            finally:
                os.dup2(kept, 2)
                os.close(kept)
                signal.signal(signal.SIGINT, before)
            seen.seek(0)
            return code, [json.loads(line) for line in seen.read().decode().splitlines() if line]

    def press_during(self, server, name, *flags):
        """Ctrl-C while the command is in this call of the server or of the preparation."""
        def press(*_, **__):
            os.kill(os.getpid(), signal.SIGINT)
        with (mock.patch.object(host, "Host", lambda *_: server), mock.patch.object(owner, "Approved", Owner),
              mock.patch.object(*name, press)):
            return self.asked(server, lambda: cli.upgrade(Path("/srv/release"), "0" * 64, set(flags), "site"))

    def asked(self, server, run):
        """`run` as the end of the file calls it, on a server with this boot unit."""
        def whole():
            try:
                return run()
            except KeyboardInterrupt:
                return cli.interrupted()
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(cli, "SYSTEM", Path(folder)):
            for name in ["pirate-web2-site.service", *(["community-upgrade-site.service"] if server.armed else [])]:
                Path(folder, name).touch()
            return self.pressed(whole)

    def test_ctrl_c_before_the_switch_stops_nothing_and_says_so(self):
        for name, flags in (((Server, "open"), ()), ((Server, "clear_copies"), ()), ((Owner, "all"), ("--check",)),
                            ((Owner, "all"), ("--names",)), ((Owner, "rest"), ())):
            with self.subTest(during=name[1], flags=flags):
                s = Server()
                code, said = self.press_during(s, name, *flags)
                self.assertEqual((code, [row["error"] for row in said], s.trace), (1, ["interrupted"], []))
                self.assertIn("stopped nothing", said[0]["next"])
                self.ends(s, 1)

    def test_ctrl_c_before_the_program_of_the_release_starts(self):
        """The whole file as root runs it. The press comes before the download and the installation."""
        def run():
            with (mock.patch("os.geteuid", lambda: 0), mock.patch("os.umask", lambda _: os.kill(os.getpid(), signal.SIGINT)),
                  mock.patch("sys.argv", ["community-upgrade", "a" * 40, "0" * 64, "--check"])):
                with self.assertRaises(SystemExit) as end:
                    runpy.run_path(cli.__file__, run_name="__main__")
            return end.exception.code
        code, said = self.pressed(run)
        self.assertEqual((code, [row["error"] for row in said]), (1, ["interrupted"]))

    def test_ctrl_c_on_a_repeat_says_that_the_site_may_be_down(self):
        whole = Server()
        command(whole)
        held = whole.trace.index("save held") + 1
        s = Server(cut=held, after=True)
        with self.assertRaises(Cut):
            command(s)
        s.cut = None
        # Also before the command has read what an earlier run did.
        for name in ("open", "clear_copies"):
            code, said = self.press_during(s, (Server, name))
            self.assertEqual((code, [row["error"] for row in said], s.stage()), (5, ["interrupted"], "held"))
            self.assertIn("may be down", said[0]["next"])
        def early():
            raise KeyboardInterrupt
        self.assertEqual(self.asked(s, early)[0], 5)
        with mock.patch("sys.argv", ["community-upgrade", "a", "b", "--site", "other"]):
            self.assertEqual(self.asked(s, early)[0], 1, "another community has begun it")
        self.assertEqual(command(s), 0)
        self.ends(s, 2)

    def test_ctrl_c_at_any_moment_of_the_switch_does_not_stop_it(self):
        whole = Server()
        command(whole)
        class Pressed(Server):
            def effect(self, name, change):
                super().effect(name, change)
                if self.count == self.press:
                    os.kill(os.getpid(), signal.SIGINT)
        for number in range(1, whole.count + 1):
            with self.subTest(after=whole.trace[number - 1]):
                s = Pressed()
                s.press = number
                with (mock.patch.object(host, "Host", lambda *_: s), mock.patch.object(owner, "Approved", Owner),
                      mock.patch.object(clean, "clean", lambda *_: True)):
                    code, said = self.pressed(lambda: cli.upgrade(Path("/srv/release"), "0" * 64, set(), "site"))
                self.assertEqual((code, [row["status"] for row in said]), (0, ["upgrade_goes_on"]))
                self.ends(s, 2)

    def test_ctrl_c_in_the_last_checks_still_ends_the_command(self):
        for name in ("check_docker", "check_space", "verify_owner"):
            with self.subTest(during=name):
                s = Server()
                code, said = self.press_during(s, (Server, name))
                self.assertEqual((code, [row["error"] for row in said], s.stage()), (1, ["interrupted"], "ready"))
                self.assertIn("stopped nothing", said[0]["next"])
                self.ends(s, 1)

    def test_ctrl_c_after_the_switch_says_which_version_is_started(self):
        for options, version in (({}, "new"), ({"fail_at": "created", "always": True}, "old")):
            with self.subTest(version=version):
                s, looks = Server(**options), []
                def look(server):
                    looks.append(server.armed)
                    if not server.armed:
                        os.kill(os.getpid(), signal.SIGINT)
                    return True
                with (mock.patch.object(host, "Host", lambda *_: s), mock.patch.object(owner, "Approved", Owner),
                      mock.patch.object(Server, "site_answers", look)):
                    code, said = self.asked(s, lambda: cli.upgrade(Path("/srv/release"), "0" * 64, set(), "site"))
                self.assertEqual((code, [row["error"] for row in said]), (5, ["interrupted"]))
                self.assertIn(f"The {version} version is started", said[0]["next"])

    def test_the_second_command_is_offered_only_under_the_lock(self):
        for flags, there in (((), True), (("--continue",), False)):
            with self.subTest(flags=flags):
                cli.OPEN.unlink(missing_ok=True)
                s, seen = Server(), []
                with mock.patch.object(Server, "clear_copies", lambda s: seen.append(cli.OPEN.is_symlink())):
                    command(s, *flags)
                self.assertEqual((seen, cli.OPEN.is_symlink()), ([there], there))
                with mock.patch.object(Server, "open", side_effect=base.Stop("upgrade_already_running")):
                    cli.OPEN.unlink(missing_ok=True)
                    command(s, *flags)
                self.assertFalse(cli.OPEN.is_symlink())

    def test_the_records_of_endless_tries_stay_small(self):
        with tempfile.TemporaryDirectory() as folder:
            h, clock = host.Host("site", "a" * 64), [1000]
            h.state = Path(folder)
            def now():
                clock[0] += 1
                return clock[0]
            with mock.patch.object(machine, "MAX", 4096), mock.patch.object(machine.time, "time", now):
                for number in range(40):
                    for action in ("upgrade", "restore-backup"):
                        h.run([sys.executable, "-c", f"print({number})"], log=action)
            self.assertEqual(sorted(p.read_bytes().split()[0] for p in h.state.glob("upgrade-*.log")), [b"37", b"38", b"39"])
            self.assertEqual(len(list(h.state.glob("*.log"))), 6)
            self.assertLess(sum(p.stat().st_size for p in h.state.glob("receipts*")), 3 * 4096)
            self.assertEqual(json.loads((h.state / "receipts.jsonl").read_text().splitlines()[-1])["exit"], 0)

    def test_the_clean_up_comes_only_after_an_answer_and_never_changes_the_result(self):
        for options, answers, code, cleaned in (({}, True, 0, 1), ({}, False, 5, 0), ({"fail_at": "created", "always": True}, True, 4, 0)):
            with self.subTest(code=code):
                s, seen = Server(**options), []
                def tidy(h):
                    seen.append((h.stage(), h.armed))
                    os.kill(os.getpid(), signal.SIGINT)  # Now Ctrl-C may end the command.
                with (mock.patch.object(host, "Host", lambda *_: s), mock.patch.object(owner, "Approved", Owner), mock.patch.object(clean, "clean", tidy),
                      mock.patch.object(Server, "site_answers", lambda s: answers and WEB in s.running)):
                    self.assertEqual(self.pressed(lambda: cli.upgrade(Path("/srv/release"), "0" * 64, set(), "site"))[0], code)
                self.assertEqual(seen, [("done", False)] * cleaned)

    def test_a_second_ctrl_c_after_a_finished_upgrade_changes_no_answer(self):
        def press(*_, **__):
            os.kill(os.getpid(), signal.SIGINT)
        real = base.say
        def say(**row):
            if row.get("status") == "clean_up_stopped":
                press()  # While the first one is being answered.
            real(**row)
        for tidy in (press, lambda _: True):
            s = Server()
            with (mock.patch.object(host, "Host", lambda *_: s), mock.patch.object(owner, "Approved", Owner), mock.patch.object(clean, "clean", tidy),
                  mock.patch.object(base, "say", say), mock.patch.object(Server, "unlock", press)):
                self.assertEqual(self.asked(s, lambda: cli.upgrade(Path("/srv/release"), "0" * 64, set(), "site")), (0, []))
            self.ends(s, 2)

    def test_the_first_run_of_a_release_clears_what_another_one_left(self):
        with tempfile.TemporaryDirectory() as folder:
            gone = subprocess.Popen(["true"])
            gone.wait()
            os.mkdir(f"{folder}/pirate-web2-inspect-{gone.pid}-abc123", 0o700)
            h = host.Host("site", "b" * 64)
            h.save = lambda name, value: h.done.__setitem__(name, value)
            h.installed_facts = lambda _: {"stateRoot": "/state", "priorRoot": "/srv/old", "bindingDirectory": "/binding", "maintenanceDirectory": folder}
            # Not the /tmp of this computer.
            h.as_service = lambda args: account.files([args[0], *(path for path in args[1:] if path != "/tmp")])
            left = []
            h.check_space = lambda: left.append(os.listdir(folder))
            h.check_docker = h.check_live = h.check_rewards = lambda: None
            h.done["release"] = {"root": "/srv/new", "planDirectory": "/binding"}
            copy = prepare.Copy(h, None)
            copy.service_file = lambda: "/service.json"
            with mock.patch.object(account, "UID", os.getuid()):
                copy.look()
            self.assertEqual(left, [[]])  # Before the space is counted.

    def test_a_changed_site_after_a_fallback_gets_a_new_folder_for_its_signed_records(self):
        """The issuer signs one plan in a folder and refuses every other one there."""
        site = {"stateRoot": "/state", "priorRoot": "/srv/old", "bindingDirectory": "/binding", "nextGeneration": 2, "telegram": None,
                "priorExpiresAt": 1_900_000_000_000, "priorAdmissionExpiresAt": 1_900_000_000_000, "service": "/service.json",
                "dockerSha256": "d"}
        h = host.Host("site", "a" * 64)
        h.save = lambda name, value: h.done.__setitem__(name, value)
        h.installed_facts = lambda _: dict(site)
        h.check_docker = h.check_space = h.check_live = h.check_rewards = h.clear_copies = lambda: None
        h.done.update(release={"root": "/srv/new", "planDirectory": "/binding"}, place={"root": "/srv/new"}, verify={"imageId": "sha256:1"})
        copy, clock, signed = APPROVED(h, None), 1_800_000_000, {}
        copy.service_file = lambda: "/service.json"
        copy.pass_config = lambda _: {"review": "/review", "requestSha256": "r"}
        h.get = lambda *_: json.dumps({"successorPolicyBody": {"target": {"dockerSha256": "d"}}})
        def attempt():
            """Up to the signature of the host, as the command and the issuer do it."""
            copy.look()
            h.step("measure", lambda: [])
            h.step("window", copy.window)
            h.step("candidate", lambda: copy.candidate({}))
            chosen = h.done["candidate"]
            plan = (h.done["window"]["issuedAt"], json.dumps(h.facts, sort_keys=True))
            self.assertEqual(signed.setdefault(chosen["keys"], plan), plan, "web2_successor_issuer_refused")
            return chosen["keys"]
        with mock.patch("sys.stdout", io.StringIO()), mock.patch.object(prepare.time, "time", lambda: clock):
            first = attempt()
            h.save_stage("rolled_back")
            clock += 60
            self.assertEqual(attempt(), first)  # Nothing changed, so the host's signature still holds.
            h.save_stage("rolled_back")
            site["telegram"] = {"botId": "1", "generation": 1}
            clock += 60
            self.assertNotEqual(attempt(), first)
            self.assertEqual(attempt(), h.done["candidate"]["keys"])
            # Another number of speech units is another plan. A repeat keeps it without naming it.
            before = attempt()
            for asked in ({"speechDailyUnits": 900}, {"speechMemberDailyUnits": 80}, None):
                units = copy.speech_units(asked)
                h.step("candidate", lambda: copy.candidate({}, units))
                h.step("first", copy.first)
                self.assertEqual(h.done["candidate"]["value"]["speechDailyUnits"], 900)
                self.assertNotEqual(h.done["candidate"]["keys"], before)
            self.assertEqual(h.done["candidate"]["value"]["speechMemberDailyUnits"], 80)  # Beside the other one.
            # One that the release refuses is not kept, so a repeat without it goes on:
            # with the number from before, or without any on a site that has no speech.
            for kept in (900, None):
                if kept is None:
                    h.done.pop("speechUnits")
                units = copy.speech_units({"speechDailyUnits": 5})
                h.step("candidate", lambda: copy.candidate({}, units))
                with mock.patch.object(copy, "pass_config", side_effect=base.Stop("speech_units_invalid")), self.assertRaises(base.Stop):
                    h.step("first", copy.first)
                units = copy.speech_units(None)
                h.step("candidate", lambda: copy.candidate({}, units))
                h.step("first", copy.first)
                self.assertEqual(h.done["candidate"]["value"].get("speechDailyUnits"), kept)

    def test_a_live_that_began_just_before_the_stop_goes_on(self):
        whole = Server()
        whole.late = "web2_live_capture_active"
        self.assertEqual(command(whole), 1)
        self.assertIn("terminate " + WEB, whole.trace)
        self.assertNotIn("disable " + WEB, whole.trace)
        self.assertIn("Repeat the command when it has ended", whole.said)
        self.assertTrue(whole.owner_approved())
        self.ends(whole, 1)
        whole.restart()
        self.ends(whole, 1)
        whole.late = whole.live = None
        self.assertEqual(command(whole), 0)  # The approval still holds.
        self.ends(whole, 2)
        whole = Server()
        whole.late = "web2_live_capture_active"
        command(whole)
        for number in range(1, whole.count + 1):
            for after in (False, True):
                with self.subTest(cut=whole.trace[number - 1], after=after):
                    s = Server(cut=number, after=after)
                    s.late = whole.late
                    with self.assertRaises(Cut):
                        command(s)
                    s.cut = None
                    nobody(s)
                    self.ends(s, 1)

    def test_a_cut_after_disable_followed_by_a_refusal_keeps_both_units_as_before(self):
        whole = Server()
        self.assertEqual(command(whole), 0)
        first_disable = whole.trace.index("disable " + WEB) + 1
        second_disable = whole.trace.index("disable " + AGENT) + 1

        def refuse_live_in_hold(server):
            looks = [0]
            def check_live():
                looks[0] += 1
                if looks[0] >= 2:
                    server.live = "web2_live_capture_active"
                return Server.check_live(server)
            server.check_live = check_live
            return looks

        # 1. Cut after first and second disable, with or without a reboot before the
        #    repeat, then refused by a running Live in hold(), then server restart.
        for label, cut_at, disabled_on in (("first_disable", first_disable, {AGENT}),
                                           ("second_disable", second_disable, set())):
            for reboot_first in (False, True):
                with self.subTest(cut=label, reboot_first=reboot_first):
                    s = Server(cut=cut_at, after=True)
                    with self.assertRaises(Cut):
                        command(s)
                    self.assertEqual((s.stage(), s.done.get("stopped"), s.armed, s.on), ("ready", True, True, disabled_on))
                    s.cut = None
                    if reboot_first:
                        s.restart()
                        self.assertNotIn(WEB, s.running)
                        if cut_at == second_disable:
                            self.assertEqual(s.running, {})
                    looks = refuse_live_in_hold(s)
                    flags = ("--continue",) if reboot_first else ()
                    self.assertEqual(command(s, *flags), 1)
                    self.assertEqual(looks[0], 2)
                    self.assertIn("live_work_unfinished", s.said)
                    self.assertFalse(s.done.get("stopped"))
                    self.assertTrue(s.owner_approved())
                    self.ends(s, 1)
                    s.restart()
                    self.ends(s, 1)
                    s.live = None
                    del s.check_live
                    self.assertEqual(command(s), 0)
                    self.ends(s, 2)

        # 2. Operator repeat (without --continue) after second disable cut when
        #    check_approval() itself refuses still restores both units and disarms.
        s_chk = Server(cut=second_disable, after=True)
        with self.assertRaises(Cut):
            command(s_chk)
        s_chk.cut = None
        s_chk.live = "web2_live_capture_active"
        self.assertEqual(command(s_chk), 1)
        self.assertFalse(s_chk.done.get("stopped"))
        self.ends(s_chk, 1)
        s_chk.restart()
        self.ends(s_chk, 1)

        # 3. As long as either unit fails to return as before, the run exits 5,
        #    keeps its own boot unit armed, and preserves stopped/PRIOR so a
        #    repeated refusal with Live still running (with or without a server
        #    restart in between) goes through reopen() again.
        for fail_kind in (
            "enable_error",
            "agent_stays_disabled",
            "web_stays_disabled",
            "agent_wont_start",
            "agent_drops_before_clear",
            "dropped_after_reopen",
        ):
            for reboot_between in (False, True):
                with self.subTest(reopen_failure=fail_kind, reboot_between=reboot_between):
                    s = Server(cut=second_disable, after=True)
                    with self.assertRaises(Cut):
                        command(s)
                    s.cut = None
                    if fail_kind == "agent_wont_start":
                        s.restart()
                        s.broken.add("agent-1")
                    refuse_live_in_hold(s)
                    real_systemctl = s.systemctl
                    real_write_stop = s.write_stop_record
                    if fail_kind == "enable_error":
                        def broken_enable(action, unit=None):
                            if action == "enable" and unit == WEB:
                                raise base.Stop("command_failed", command="systemctl")
                            return real_systemctl(action, unit)
                        s.systemctl = broken_enable
                    elif fail_kind in ("agent_stays_disabled", "web_stays_disabled"):
                        stuck = AGENT if fail_kind == "agent_stays_disabled" else WEB
                        def noop_enable(action, unit=None):
                            if action == "enable" and unit == stuck:
                                return
                            return real_systemctl(action, unit)
                        s.systemctl = noop_enable
                    elif fail_kind == "agent_drops_before_clear":
                        def drop_agent_on_web_start(action, unit=None):
                            real_systemctl(action, unit)
                            if action == "start" and unit == WEB:
                                s.running.pop(AGENT, None)
                        s.systemctl = drop_agent_on_web_start
                    elif fail_kind == "dropped_after_reopen":
                        def drop_after_clear(updates=None, remove=()):
                            res = real_write_stop(updates, remove)
                            if updates and updates.get("stopped") is False:
                                s.on.discard(WEB)
                            return res
                        s.write_stop_record = drop_after_clear
                    self.assertEqual(command(s), 5)
                    self.assertTrue(s.armed)
                    self.assertTrue(s.done.get("stopped"))
                    self.assertEqual(s.live, "web2_live_capture_active")
                    if fail_kind in ("agent_stays_disabled", "web_stays_disabled"):
                        self.assertIn("unit_not_enabled", s.said)
                    elif fail_kind == "agent_drops_before_clear":
                        self.assertIn("units_not_restored", s.said)
                    # Unblock the unit failure while Live is STILL running.
                    for attr in ("systemctl", "save", "write_stop_record", "check_live"):
                        if attr in s.__dict__:
                            delattr(s, attr)
                    s.broken.clear()
                    if reboot_between:
                        s.restart()
                        if fail_kind in ("enable_error", "web_stays_disabled", "dropped_after_reopen"):
                            self.assertNotIn(WEB, s.running)
                        self.assertEqual(command(s, "--continue"), 1)
                    else:
                        self.assertEqual(command(s), 1)
                    self.assertIn("live_work_unfinished", s.said)
                    self.assertFalse(s.done.get("stopped"))
                    self.ends(s, 1)
                    s.restart()
                    self.ends(s, 1)
                    # Once Live ends, a repeat upgrades cleanly.
                    s.live = None
                    self.assertEqual(command(s), 0)
                    self.ends(s, 2)

        # 4. A unit that had been off (inactive and/or disabled) before stays as
        #    before; starting web pulls an originally inactive agent via Wants=,
        #    which is allowed without stopping the agent.
        class DownOwner(Owner):
            def all(self, ask=False, speech_units=None): pass

        def run_down(server, *flags):
            out = io.StringIO()
            with (mock.patch.object(host, "Host", lambda *_: server), mock.patch.object(owner, "Approved", DownOwner),
                  mock.patch.object(cli.signal, "signal"), mock.patch.object(clean, "clean", lambda *_: True),
                  mock.patch("sys.stdout", out), mock.patch("sys.stderr", out)):
                code = cli.upgrade(Path("/srv/release"), "0" * 64, set(flags), "site")
            server.said = out.getvalue()
            return code

        for label, prior_running, prior_on, reboot_options in (
            ("web_inactive_enabled", {AGENT: "agent-1"}, {AGENT, WEB}, (True,)),
            ("web_inactive_disabled", {AGENT: "agent-1"}, {AGENT}, (True,)),
            ("agent_inactive_disabled", {WEB: "web-1"}, {WEB}, (False, True)),
            ("both_inactive_disabled", {}, set(), (True,)),
        ):
            for reboot_first in reboot_options:
                with self.subTest(prior_off=label, reboot_first=reboot_first):
                    probe = Server()
                    probe.running = dict(prior_running)
                    probe.on = set(prior_on)
                    if WEB not in prior_running:
                        probe.lock = None
                    self.assertEqual(run_down(probe), 0)
                    cut_at = probe.trace.index("disable " + AGENT) + 1
                    s = Server(cut=cut_at, after=True)
                    s.running = dict(prior_running)
                    s.on = set(prior_on)
                    if WEB not in prior_running:
                        s.lock = None
                    with self.assertRaises(Cut):
                        run_down(s)
                    s.cut = None
                    if reboot_first:
                        s.restart()
                        self.assertEqual((s.running, s.on), ({}, set()))
                    looks = refuse_live_in_hold(s)
                    flags = ("--continue",) if reboot_first else ()
                    self.assertEqual(run_down(s, *flags), 1)
                    self.assertEqual(looks[0], 2)
                    expected_running = dict(prior_running)
                    if WEB in prior_running:
                        expected_running[AGENT] = "agent-1"
                    self.assertEqual((s.armed, s.done.get("stopped"), s.on, s.running), (False, False, prior_on, expected_running))
                    self.assertNotIn("terminate " + AGENT, s.trace)
                    if WEB not in prior_on or label == "agent_inactive_disabled":
                        s.restart()
                        self.assertEqual((s.on, s.running), (prior_on, expected_running))

        # 5. A long web stop that was cut leaves the unit "deactivating": neither
        #    active nor down. Wait until settled with each systemd query bounded by
        #    SHOW_WAIT and what is left of STOP_WAIT; if it settles, restart web and
        #    disarm; if it does not settle before STOP_WAIT, exit 5 and stay armed.
        h_real = host.Host("site", "0" * 64)
        for states, limit, expected, expected_limits, expected_sleeps in (
            ([("active", 0)], 310, True, [15], 0),
            ([("reloading", 0)], 310, True, [15], 0),
            ([("inactive", 0)], 310, False, [15], 0),
            ([("failed", 0)], 310, False, [15], 0),
            ([("deactivating", 0), ("deactivating", 0), ("inactive", 0)], 310, False, [15, 15, 15], 2),
            ([("activating", 0), ("active", 0)], 310, True, [15, 15], 1),
            ([("deactivating", 12), ("deactivating", 4), ("inactive", 0)], 20, False, [15, 7, 2], 2),
            ([], 0, None, [], 0),
            ([("deactivating", 0), ("deactivating", 0)], 2, None, [2, 1], 2),
            ([("maintenance", 0)], 310, None, [15], 0),
            ([("", 0)], 310, None, [15], 0),
        ):
            with self.subTest(settled_states=states, limit=limit):
                now, seen_limits, seen_sleeps = [0.0], [], []
                seq = iter(states)
                def fake_show(unit, name, seconds=None, _seq=seq, _now=now, _limits=seen_limits):
                    _limits.append(seconds)
                    state, took = next(_seq)
                    _now[0] += took
                    return state
                def fake_sleep(sec, _now=now, _seen=seen_sleeps):
                    _seen.append(sec)
                    _now[0] += sec
                with (mock.patch.object(h_real, "show", fake_show),
                      mock.patch.object(host, "STOP_WAIT", limit),
                      mock.patch.object(host, "SHOW_WAIT", 15),
                      mock.patch.object(host.time, "monotonic", lambda _now=now: _now[0]),
                      mock.patch.object(host.time, "sleep", fake_sleep)):
                    self.assertIs(h_real.settled_active(WEB), expected)
                self.assertEqual(seen_limits, expected_limits)
                self.assertEqual(len(seen_sleeps), expected_sleeps)
        with mock.patch.object(h_real, "show", lambda unit, name, seconds=None: "deactivating"):
            self.assertTrue(h_real.active(WEB))

        stop_cut = whole.trace.index("terminate " + WEB) + 1
        # 5a. Long stop finishes while reopen() waits -> web is started again, disarmed.
        s_deact = Server(cut=stop_cut, after=False)
        with self.assertRaises(Cut):
            command(s_deact)
        s_deact.cut = None
        s_deact.deactivating[WEB] = 1
        s_deact.live = "web2_live_capture_active"
        self.assertTrue(s_deact.active(WEB))
        self.assertEqual(command(s_deact), 1)
        self.assertIn("start " + WEB, s_deact.trace)
        self.assertFalse(s_deact.done.get("stopped"))
        self.ends(s_deact, 1)
        s_deact.restart()
        self.ends(s_deact, 1)

        # 5b. Long stop does not settle before STOP_WAIT -> exit 5, stay armed and keep
        #     stopped=True; once settled, repeating with Live still running restores web.
        for reboot_between in (False, True):
            with self.subTest(unsettled_reboot=reboot_between):
                s_stuck = Server(cut=stop_cut, after=False)
                with self.assertRaises(Cut):
                    command(s_stuck)
                s_stuck.cut = None
                s_stuck.deactivating[WEB] = None
                s_stuck.live = "web2_live_capture_active"
                self.assertEqual(command(s_stuck), 5)
                self.assertTrue(s_stuck.armed)
                self.assertTrue(s_stuck.done.get("stopped"))
                self.assertIn("unit_not_settled", s_stuck.said)
                self.assertNotIn("start " + WEB, s_stuck.trace)
                if reboot_between:
                    s_stuck.restart()
                    self.assertEqual(command(s_stuck, "--continue"), 1)
                else:
                    s_stuck.deactivating[WEB] = 0
                    self.assertEqual(command(s_stuck), 1)
                    self.assertIn("start " + WEB, s_stuck.trace)
                self.assertFalse(s_stuck.done.get("stopped"))
                self.ends(s_stuck, 1)
                s_stuck.restart()
                self.ends(s_stuck, 1)

        # 6. A site that answered before must answer again before reopen() clears
        #    recovery state and disarms; a site that was already down before is not
        #    held to site_answers().
        for reboot_between in (False, True):
            with self.subTest(reopen_silent_reboot=reboot_between):
                s_silent = Server(cut=second_disable, after=True)
                with self.assertRaises(Cut):
                    command(s_silent)
                s_silent.cut = None
                s_silent.live = "web2_live_capture_active"
                s_silent.site_answers = lambda: False
                self.assertEqual(command(s_silent), 5)
                self.assertTrue(s_silent.armed)
                self.assertTrue(s_silent.done.get("stopped"))
                self.assertIn("old_site_does_not_answer", s_silent.said)
                self.assertEqual((s_silent.on, s_silent.running), ({AGENT, WEB}, WHOLE[0]))
                del s_silent.site_answers
                if reboot_between:
                    s_silent.restart()
                    self.assertEqual(command(s_silent, "--continue"), 1)
                else:
                    self.assertEqual(command(s_silent), 1)
                self.assertIn("live_work_unfinished", s_silent.said)
                self.assertFalse(s_silent.done.get("stopped"))
                self.ends(s_silent, 1)
                s_silent.restart()
                self.ends(s_silent, 1)

        probe_down = Server()
        probe_down.site_up = lambda: False
        probe_down.site_answers = lambda: False
        self.assertEqual(run_down(probe_down), 5)
        down_cut = probe_down.trace.index("disable " + AGENT) + 1
        s_was_down = Server(cut=down_cut, after=True)
        s_was_down.site_up = lambda: False
        s_was_down.site_answers = lambda: False
        with self.assertRaises(Cut):
            run_down(s_was_down)
        self.assertTrue(s_was_down.done.get("priorDown"))
        s_was_down.cut = None
        s_was_down.live = "web2_live_capture_active"
        self.assertEqual(run_down(s_was_down), 1)
        self.assertIn("live_work_unfinished", s_was_down.said)
        self.assertEqual((s_was_down.armed, s_was_down.done.get("stopped"), s_was_down.on, s_was_down.running),
                         (False, False, {AGENT, WEB}, WHOLE[0]))

    def test_an_old_service_that_keeps_its_lock_starts_again(self):
        s = Server()
        s.left = ["control-lock"]
        self.assertEqual(command(s), 1)
        self.ends(s, 1)

    def test_a_tool_that_was_killed_leaves_no_lock_for_the_old_site(self):
        for name in ("upgrade takes the lock", "rollback ends", "restore-backup ends"):
            s = Server(fail_at="starting" if "restore" in name else "created", always=True)
            whole = Server(fail_at=s.fail_at, always=True)
            command(whole)
            s.cut, s.after = whole.trace.index(name) + 1, True
            with self.subTest(name=name), self.assertRaises(Cut):
                command(s)
            self.assertEqual((s.lock, s.status()["state"]), ("tool", "idle"))
            s.cut, s.expired = None, True  # Too late to begin, so no other run of the tool follows.
            nobody(s)
            self.ends(s, 1)

    def test_an_old_site_that_does_not_answer_keeps_the_boot_unit(self):
        s = Server(fail_at="created", always=True)
        with mock.patch.object(Server, "site_answers", lambda _: False):
            self.assertEqual(command(s), 5)
        self.assertEqual((s.stage(), s.armed), ("back", True))
        self.assertEqual(command(s, "--continue"), 4)
        self.ends(s, 1)

    def assert_after_switch_guidance(self, text):
        self.assertIn("pirate-web2-site.service", text)
        self.assertIn("clock, disk space, or ports 80 and 443", text)
        self.assertIn("docker ps -a --filter name=pirate-web2-site-gen-", text)
        self.assertIn("starts a stopped container itself", text)
        self.assertIn("repaired release", text)
        self.assertIn("Do not restore", text)
        self.assertIn("paid Live", text)
        self.assertIn("cannot be put back", text)
        self.assertIn("fresh server", text)
        self.assertIn("everything since that backup is lost", text)
        self.assertIn('"If the site does not answer after the upgrade"', text)

    def test_a_finished_upgrade_without_an_answer_says_what_to_do_each_time(self):
        s = Server()
        with mock.patch.object(Server, "site_answers", lambda _: False):
            for _ in range(2):
                self.assertEqual(command(s), 5)
                last = json.loads(s.said.splitlines()[-1])
                self.assertEqual((last["status"], last["siteOk"]), ("done", False))
                self.assert_after_switch_guidance(last["next"])
        self.assertEqual(command(s), 0)
        self.assertNotIn("next", json.loads(s.said.splitlines()[-1]))

    def test_a_forward_stage_failure_without_an_answer_names_next_steps_and_paid_live_limit(self):
        # 1. Service start fails in stage "forward".
        s = Server()
        s.broken.add("web-2")
        self.assertEqual(command(s), 5)
        self.assertEqual(s.stage(), "forward")
        last = json.loads(s.said.splitlines()[-1])
        self.assertEqual(last["stage"], "forward")
        self.assertIn("did not finish starting", last["next"])
        self.assert_after_switch_guidance(last["next"])

        # 2. Agent verification fails in stage "forward".
        s2 = Server()
        s2.verify_agent = mock.Mock(side_effect=base.Stop("agent_unit_not_enabled"))
        self.assertEqual(command(s2), 5)
        self.assertEqual(s2.stage(), "forward")
        last2 = json.loads(s2.said.splitlines()[-1])
        self.assertEqual((last2["error"], last2["stage"]), ("agent_unit_not_enabled", "forward"))
        self.assertIn("did not finish starting", last2["next"])
        self.assert_after_switch_guidance(last2["next"])

        # 3. A specific stage-forward refusal keeps its own next message.
        s3 = Server()
        s3.boot, s3.lock, s3.on, s3.running = 2, "tool", set(), {}
        s3.done.update(owner=True, plan=PLAN, stage="forward")
        s3.tool = lambda action, *flags: False
        self.assertEqual(command(s3), 5)
        last3 = json.loads(s3.said.splitlines()[-1])
        self.assertEqual(last3["error"], "upgrade_lock_not_released")
        self.assertIn("upgrade tool may still be running", last3["next"])

        # 4. A rolled_back repeat whose site no longer answers says so honestly.
        s4 = Server()
        s4.done["stage"] = "rolled_back"
        with mock.patch.object(Server, "site_answers", lambda _: False):
            self.assertEqual(command(s4, "--continue"), 5)
        last4 = json.loads(s4.said.splitlines()[-1])
        self.assertEqual((last4["status"], last4["siteOk"]), ("rolled_back", False))
        self.assertIn("does not answer", last4["next"])

    def test_a_repaired_release_can_install_over_a_stopped_or_unfinished_forward_upgrade(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            records, setup, system, plans = (root / name for name in ("records", "setup", "system", "plans"))
            for path, mode in ((records, 0o700), (records / "site", 0o700), (setup, 0o755), (setup / "site", 0o755),
                               (system, 0o755), (plans, 0o700)):
                path.mkdir(parents=True, mode=mode)
                path.chmod(mode)
            unit_path, agent_path = system / WEB, system / AGENT
            web_tpl = (
                "ExecStart={0}/toolchain/node --import {0}/toolchain/node_modules/tsx/dist/loader.mjs "
                "{0}/source/deploy/linux/web2-service-boot.ts /srv/service.json\n"
            )
            agent_tpl = (
                "ExecStart={0}/toolchain/node --import {0}/toolchain/node_modules/tsx/dist/loader.mjs "
                "{0}/source/deploy/linux/web2-host-agent-cli.ts --action serve --config /srv/agent.json\n"
            )
            gen2_web, gen2_agent = web_tpl.format("/srv/gen-2"), agent_tpl.format("/srv/gen-2")
            unit_path.write_text(gen2_web)
            agent_path.write_text(gen2_agent)
            boot_unit = system / "community-upgrade-site.service"
            prior_state = records / "site" / ("a" * 16)
            prior_state.mkdir(mode=0o700)
            prior_state.chmod(0o700)
            prior_steps = prior_state / "steps.json"
            completed = plans / "web2-upgrade-completed.json"
            upgrade_journal = plans / "web2-upgrade-journal.json"
            restore_journal = plans / "web2-restore-journal.json"
            uid = os.geteuid()

            def write_prior(stage, place_root="/srv/gen-2", next_gen=2, new_units=None, stopped=False):
                row = {
                    "stage": stage, "place": {"root": place_root},
                    "facts": {"bindingDirectory": str(plans), "nextGeneration": next_gen},
                    "plan": {"new": new_units if new_units is not None else {WEB: gen2_web, AGENT: gen2_agent}},
                }
                if stopped:
                    row["stopped"] = True
                prior_steps.write_text(json.dumps(row))

            def make_host(active_state, digest="b" * 64):
                h = host.Host("site", digest)
                h.as_service = lambda args, *_, **__: account.files([str(a) for a in args])
                h.show = lambda unit, name, seconds=None: active_state
                h.disarm = lambda: boot_unit.unlink(missing_ok=True)
                return h

            with (mock.patch.object(machine, "RECORDS", records), mock.patch.object(machine, "SETUP", setup),
                  mock.patch.object(host, "SYSTEM", system), mock.patch.object(base, "UID", uid),
                  mock.patch.object(account, "UID", uid)):
                # 1. Fresh site with no prior upgrade: active succeeds; failed or inactive refuses.
                for active_state, allowed in (("active", True), ("failed", False), ("inactive", False)):
                    h = make_host(active_state)
                    try:
                        h.open()
                        if allowed:
                            self.assertEqual(prepare.Copy(h, None).service_file(), "/srv/service.json")
                        else:
                            with self.assertRaises(base.Stop) as caught:
                                prepare.Copy(h, None).service_file()
                            self.assertEqual(caught.exception.reason, "web_service_not_running")
                    finally:
                        h.unlock()

                # 2. Prior upgrade in rolled_back or ready still refuses a stopped unit; ready+stopped refuses at open().
                completed.write_text(json.dumps({"generation": 2}))
                for stage in ("ready", "rolled_back"):
                    write_prior(stage)
                    h = make_host("failed")
                    try:
                        h.open()
                        with self.assertRaises(base.Stop) as caught:
                            prepare.Copy(h, None).service_file()
                        self.assertEqual(caught.exception.reason, "web_service_not_running")
                    finally:
                        h.unlock()
                write_prior("ready", stopped=True)
                h = make_host("inactive")
                try:
                    with self.assertRaises(base.Stop) as caught:
                        h.open()
                    self.assertEqual(caught.exception.reason, "another_upgrade_is_unfinished")
                finally:
                    h.unlock()

                # 3. Prior upgrade in held, undo, or back still refuses at open().
                for stage in ("held", "undo", "back"):
                    write_prior(stage)
                    h = make_host("inactive")
                    try:
                        with self.assertRaises(base.Stop) as caught:
                            h.open()
                        self.assertEqual(caught.exception.reason, "another_upgrade_is_unfinished")
                    finally:
                        h.unlock()

                # 4. Prior upgrade in forward still refuses while a journal exists, completed receipt is absent/wrong gen,
                #    or either unit file does not yet match A's plan["new"].
                write_prior("forward")
                boot_unit.write_text("a" * 64)
                for label, mutate, undo in (
                    ("upgrade_journal", lambda: upgrade_journal.write_text("{}"), lambda: upgrade_journal.unlink()),
                    ("restore_journal", lambda: restore_journal.write_text("{}"), lambda: restore_journal.unlink()),
                    ("missing_completed", lambda: completed.unlink(), lambda: completed.write_text(json.dumps({"generation": 2}))),
                    ("wrong_generation", lambda: completed.write_text(json.dumps({"generation": 3})),
                     lambda: completed.write_text(json.dumps({"generation": 2}))),
                    ("old_web_unit", lambda: unit_path.write_text(web_tpl.format("/srv/gen-1")), lambda: unit_path.write_text(gen2_web)),
                    ("old_agent_unit", lambda: agent_path.write_text(agent_tpl.format("/srv/gen-1")), lambda: agent_path.write_text(gen2_agent)),
                ):
                    with self.subTest(refused_forward=label):
                        mutate()
                        h = make_host("inactive")
                        try:
                            with self.assertRaises(base.Stop) as caught:
                                h.open()
                            self.assertEqual(caught.exception.reason, "another_upgrade_is_unfinished")
                            self.assertTrue(boot_unit.exists(), "refused takeover must not disarm A")
                            self.assertEqual(json.loads(prior_steps.read_bytes())["stage"], "forward")
                        finally:
                            h.unlock()
                            undo()

                # 5. Prior upgrade in done or forward past its journal allows failed and inactive units;
                #    open() and prepare leave A untouched (neither disarmed nor superseded),
                #    retire_superseded() closes A after approval, and every other prepare.Copy.look() check still runs.
                for stage in ("done", "forward"):
                    for active_state in ("failed", "inactive"):
                        with self.subTest(stage=stage, active_state=active_state):
                            write_prior(stage)
                            boot_unit.write_text("a" * 64)
                            (records / "site" / ("b" * 16) / "steps.json").unlink(missing_ok=True)
                            h = make_host(active_state)
                            retired_boot = []
                            h.retire_boot_unit = lambda: retired_boot.append(True)
                            try:
                                h.open()
                                if stage == "forward":
                                    self.assertTrue(boot_unit.exists(), "open() must leave A armed during preparation")
                                    self.assertEqual(json.loads(prior_steps.read_bytes())["stage"], "forward")
                                    self.assertEqual(len(h.takeover), 1)
                                copy = prepare.Copy(h, None)
                                self.assertEqual(copy.service_file(), "/srv/service.json")
                                ran = []
                                h.installed_facts = lambda svc: {
                                    "service": svc, "stateRoot": str(root), "priorRoot": "/srv/gen-2",
                                    "bindingDirectory": str(plans), "maintenanceDirectory": str(root), "nextGeneration": 3,
                                }
                                h.clear_copies = lambda: None
                                h.check_docker = lambda: ran.append("docker")
                                h.check_writer = lambda _: ran.append("writer")
                                h.check_space = lambda: ran.append("space")
                                h.check_live = lambda: ran.append("live")
                                h.check_rewards = lambda: ran.append("rewards")
                                h.done["release"] = {"root": "/srv/gen-3", "planDirectory": str(plans)}
                                copy.look()
                                self.assertEqual(ran, ["docker", "writer", "space", "live", "rewards"])
                                h.done["release"] = {"root": "/srv/gen-2", "planDirectory": str(plans)}
                                with self.assertRaises(base.Stop) as same_rel:
                                    copy.look()
                                self.assertEqual(same_rel.exception.reason, "release_already_installed")
                                h.done["release"] = {"root": "/srv/gen-3", "planDirectory": "/other/plans"}
                                with self.assertRaises(base.Stop) as bad_plans:
                                    copy.look()
                                self.assertEqual(bad_plans.exception.reason, "release_plan_directory_changed")
                                if stage == "forward":
                                    self.assertEqual(json.loads(prior_steps.read_bytes())["stage"], "forward")
                                    h.retire_superseded()
                                    prior = json.loads(prior_steps.read_bytes())
                                    self.assertEqual((prior["stage"], prior["supersededBy"], retired_boot), ("superseded", "b" * 64, [True]))
                            finally:
                                h.unlock()

                # 6. Prior done upgrade with a manual restore journal, missing/wrong completed receipt,
                #    or unit reverted to another root still refuses an inactive unit.
                write_prior("done")
                (records / "site" / ("b" * 16) / "steps.json").unlink(missing_ok=True)
                for label, mutate, undo in (
                    ("restore_journal", lambda: restore_journal.write_text("{}"), lambda: restore_journal.unlink()),
                    ("missing_completed", lambda: completed.unlink(), lambda: completed.write_text(json.dumps({"generation": 2}))),
                    ("wrong_completed_gen", lambda: completed.write_text(json.dumps({"generation": 3})),
                     lambda: completed.write_text(json.dumps({"generation": 2}))),
                    ("unit_reverted", lambda: unit_path.write_text(web_tpl.format("/srv/gen-1")), lambda: unit_path.write_text(gen2_web)),
                ):
                    with self.subTest(case=label):
                        mutate()
                        h = make_host("inactive")
                        try:
                            h.open()
                            with self.assertRaises(base.Stop) as caught:
                                prepare.Copy(h, None).service_file()
                            self.assertEqual(caught.exception.reason, "web_service_not_running")
                        finally:
                            h.unlock()
                            undo()

    def test_multi_release_takeover_power_cuts_stale_repeats_and_rollback_to_c(self):
        """Two and three releases (A, B, C) through real Machine.open, Copy.service_file,
        Switch, and cli.upgrade on real steps.json, unit files, boot unit, and journals."""
        web_tpl = (
            "ExecStart={0}/toolchain/node --import {0}/toolchain/node_modules/tsx/dist/loader.mjs "
            "{0}/source/deploy/linux/web2-service-boot.ts /srv/service.json\n"
        )
        agent_tpl = (
            "ExecStart={0}/toolchain/node --import {0}/toolchain/node_modules/tsx/dist/loader.mjs "
            "{0}/source/deploy/linux/web2-host-agent-cli.ts --action serve --config /srv/agent.json\n"
        )

        class Cluster:
            def __init__(self, folder):
                self.root = Path(folder).resolve()
                self.records, self.setup, self.system, self.plans = (self.root / n for n in ("records", "setup", "system", "plans"))
                for path, mode in ((self.records, 0o700), (self.records / "site", 0o700), (self.setup, 0o755),
                                   (self.setup / "site", 0o755), (self.system, 0o755), (self.plans, 0o700)):
                    path.mkdir(parents=True, mode=mode)
                    path.chmod(mode)
                self.boot_unit = self.system / "community-upgrade-site.service"
                self.failures_file = self.root / "community-upgrade-site.failures"
                self.boot, self.gen_root = 1, {1: "/srv/gen-1"}
                self.containers = {1: {"id": "ctr-1", "image": "/srv/gen-1", "running": True}}
                self.record_ctr = {1: ("ctr-1", "/srv/gen-1")}
                self.started_predecessors, self.boot_waiting, self.boot_stopped = [], False, []
                w1, a1 = web_tpl.format("/srv/gen-1"), agent_tpl.format("/srv/gen-1")
                (self.system / WEB).write_text(w1)
                (self.system / AGENT).write_text(a1)
                self.loaded, self.running, self.on = {WEB: w1, AGENT: a1}, {WEB: w1, AGENT: a1}, {WEB, AGENT}
                self.lock, self.journal, self.moving = "service", None, None
                self.broken, self.broken_verify, self.silent_units = set(), set(), set()
                self.left, self.expired, self.space_error = [], False, None
                self.break_on_reopen = False
                self.fail_at, self.always, self.count, self.trace, self.cut, self.after = None, False, 0, [], None, False

            def unit_text(self, rel_root, unit):
                return (web_tpl if unit == WEB else agent_tpl).format(rel_root)

            def armed_for(self):
                if not self.boot_unit.exists():
                    return None
                found = base.HEX.search(self.boot_unit.read_text())
                return found[0] if found else None

            def row(self, digest):
                path = self.records / "site" / digest[:16] / "steps.json"
                return json.loads(path.read_bytes()) if path.exists() else {}

            def effect(self, name, change):
                self.count += 1
                self.trace.append(name)
                if self.count == self.cut and not self.after:
                    raise Cut(name)
                change()
                web, agent = self.running.get(WEB), self.running.get(AGENT)
                if web:
                    cur = self.gen_root[self.boot]
                    assert web == self.unit_text(cur, WEB) and (agent in (None, self.unit_text(cur, AGENT))), (web, agent, cur)
                    assert self.journal is None, "the site runs over an open journal"
                if self.count == self.cut:
                    raise Cut(name)

            def restart(self):
                # Containers use --restart=no, so every reboot stops them until either
                # the web service starts cleanly or the upgrade starts the verified one.
                for ctr in self.containers.values():
                    ctr["running"] = False
                self.boot_waiting = False
                self.loaded = {u: (self.system / u).read_text() for u in (WEB, AGENT)}
                self.running = {}
                started = set(self.on) | ({AGENT} if WEB in self.on else set())
                if WEB in started:
                    cur = self.gen_root[self.boot]
                    assert self.loaded[WEB] == self.unit_text(cur, WEB) and self.loaded[AGENT] == self.unit_text(cur, AGENT)
                    assert self.journal is None
                for u in started:
                    if self.loaded[u] not in self.broken:
                        self.running[u] = self.loaded[u]
                if WEB in self.running:
                    self.containers[self.boot]["running"] = True
                    if self.lock != "tool":
                        self.lock = "service"

            def run_release(self, digest, rel_root, *flags):
                cluster, real_host = self, host.Host
                uid = os.geteuid()

                class ClusterHost(real_host):
                    updates = updates.Updates(SYSTEM_ROOT)
                    def as_service(self, args, *_, **__):
                        return account.files([str(a) for a in args])
                    def clear_copies(self): pass
                    def drop_stop_rule(self, unit): pass
                    def repeat(self): return f"sudo community-upgrade {rel_root} {self.release}"
                    def active(self, unit): return unit in cluster.running
                    def settled_active(self, unit): return unit in cluster.running
                    def drawing_container_running(self):
                        return bool((cluster.containers.get(cluster.boot) or {}).get("running", True))
                    def enabled(self, unit): return unit in cluster.on
                    def reload_needed(self, unit): return cluster.loaded[unit] != self.read_unit(unit)
                    def leftovers(self): return list(cluster.left) or (["control-lock"] if cluster.lock else [])
                    def agent_leftovers(self): return []
                    def approval_expired(self): return cluster.expired
                    def owner_approved(self): return "owner" in self.done
                    def verify_owner(self): pass
                    def check_docker(self): pass
                    def check_writer(self, folder=None): pass
                    def check_space(self):
                        if cluster.space_error:
                            raise base.Stop(cluster.space_error)
                    def check_live(self): pass
                    def check_rewards(self): pass
                    def reachable(self): return False
                    def site_up(self):
                        web = cluster.running.get(WEB)
                        return bool(web) and cluster.lock == "service" and web not in cluster.silent_units
                    site_answers = site_up
                    def sync_enablement(self): cluster.effect("sync", lambda: None)
                    def arm(self):
                        text = f"[Service]\nExecStart=/usr/bin/python3 -I -B /cli {rel_root} {self.release} --site site --continue\n"
                        cluster.effect("arm", lambda: cluster.boot_unit.write_text(text))
                    def disarm(self): cluster.effect("disarm", lambda: cluster.boot_unit.unlink(missing_ok=True))
                    def retire_boot_unit(self):
                        if self.continuing:
                            return
                        cluster.boot_waiting = False
                        cluster.boot_stopped.append(self.release)
                        cluster.failures_file.unlink(missing_ok=True)
                    def retire_superseded(self):
                        if self.takeover:
                            cluster.effect("retire superseded", lambda: real_host.retire_superseded(self))
                    def verify_agent(self):
                        if self.read_unit(AGENT) in cluster.broken_verify:
                            raise base.Stop("agent_unit_not_enabled")
                        assert AGENT in cluster.on
                    def save(self, name, value):
                        cluster.effect(f"save {name}", lambda: real_host.save(self, name, value))
                    def write_stop_record(self, updates=None, remove=()):
                        updates = dict(updates or {})
                        remove = tuple(k for k in remove if k not in updates)
                        if not any(k in self.done for k in remove) and not any(k not in self.done or self.done[k] != v for k, v in updates.items()):
                            return False
                        if "stopped" in updates:
                            label = "save stopped"
                        elif "stage" in updates:
                            label = "save " + updates["stage"]
                        else:
                            parts = [*updates.keys(), *(f"-{k}" for k in remove if k in self.done)]
                            label = "save " + "+".join(parts)
                        cluster.effect(label, lambda: real_host.write_stop_record(self, updates, remove))
                        return True
                    def save_stage(self, stage):
                        if stage == "rolled_back":
                            host.clear_live_exception(self, clear_prior_down=False, remove_stopped=True, drop_candidate=True, stage=stage)
                        elif stage == "done":
                            host.clear_live_exception(self, clear_prior_down=True, remove_stopped=True, stage=stage)
                        else:
                            self.write_stop_record({"stage": stage})
                    def write_unit(self, unit, data):
                        assert not cluster.on and unit not in cluster.running, "unit changed while boot could start it"
                        cluster.effect("write " + unit, lambda: real_host.write_unit(self, unit, data))
                    def systemctl(self, action, unit=None):
                        def change():
                            if action == "disable":
                                cluster.on.discard(unit)
                            elif action == "enable":
                                cluster.on.add(unit)
                            elif action == "daemon-reload":
                                cluster.loaded = {u: self.read_unit(u) for u in (WEB, AGENT)}
                            elif action == "start":
                                assert cluster.loaded[unit] == self.read_unit(unit)
                                if cluster.loaded[unit] in cluster.broken:
                                    raise base.Stop("command_failed", command="systemctl")
                                if unit == WEB and AGENT not in cluster.running and cluster.loaded[AGENT] not in cluster.broken:
                                    assert cluster.loaded[AGENT] == self.read_unit(AGENT)
                                    cluster.running[AGENT] = cluster.loaded[AGENT]
                                cluster.running[unit] = cluster.loaded[unit]
                                if unit == WEB:
                                    cluster.containers[cluster.boot]["running"] = True
                                    if cluster.lock != "tool":
                                        cluster.lock = "service"
                        cluster.effect(f"{action} {unit}", change)
                    def terminate(self, unit):
                        def change():
                            cluster.running.pop(unit, None)
                            if unit == WEB and cluster.lock == "service":
                                cluster.lock = None
                            if unit == WEB and cluster.break_on_reopen:
                                cluster.broken.add(cluster.loaded[WEB])
                        cluster.effect("terminate " + unit, change)
                    def status(self):
                        target = self.facts["nextGeneration"]
                        state = cluster.moving or (
                            "in_progress" if cluster.journal not in (None, "completed")
                            else "completed" if cluster.boot == target else "idle"
                        )
                        return {"state": state, "activeGeneration": cluster.boot, "journalPhase": cluster.journal,
                                "forwardOnlyBoundaryCrossed": cluster.boot == target or cluster.journal == "starting"}
                    def tool(self, action, *tflags):
                        if action == "release-control" and cluster.lock != "tool":
                            return True
                        assert cluster.lock != "service"
                        cluster.effect(action + " lock", lambda: setattr(cluster, "lock", "tool"))
                        ok = True
                        if action in ("rollback", "restore-backup"):
                            moving = "rolling_back" if action == "rollback" else "restoring"
                            if (cluster.boot == self.facts["nextGeneration"] or cluster.moving not in (None, moving)
                                    or (cluster.journal == "starting") != (action == "restore-backup")):
                                ok = False
                            else:
                                def begin():
                                    cluster.moving = moving
                                    if action == "restore-backup":
                                        (cluster.plans / "web2-restore-journal.json").write_text("{}")
                                cluster.effect(action + " begins", begin)
                                def end():
                                    cluster.moving = cluster.journal = None
                                    if cluster.boot in cluster.containers:
                                        cluster.containers[cluster.boot]["running"] = True
                                    (cluster.plans / "web2-upgrade-journal.json").unlink(missing_ok=True)
                                    (cluster.plans / "web2-restore-journal.json").unlink(missing_ok=True)
                                cluster.effect(action + " ends", end)
                        elif action == "upgrade":
                            target = self.facts["nextGeneration"]
                            if cluster.moving:
                                ok = False
                            elif cluster.boot < target:
                                ctr = cluster.containers.get(cluster.boot)
                                if not ctr or not ctr["running"]:
                                    if ("--start-stopped-predecessor" not in tflags or not ctr
                                            or (ctr["id"], ctr["image"]) != cluster.record_ctr.get(cluster.boot)):
                                        ok = False
                                    else:
                                        def start_pred():
                                            cluster.journal = "starting_predecessor"
                                            (cluster.plans / "web2-upgrade-journal.json").write_text(json.dumps({"phase": "starting_predecessor"}))
                                            ctr["running"] = True
                                            cluster.started_predecessors.append((cluster.boot, ctr["id"], ctr["image"]))
                                        cluster.effect("phase starting_predecessor", start_pred)
                                if ok:
                                    order = ("created", "starting")
                                    for phase in order[order.index(cluster.journal) if cluster.journal in order else 0:]:
                                        def step(p=phase):
                                            cluster.journal = p
                                            (cluster.plans / "web2-upgrade-journal.json").write_text(json.dumps({"phase": p}))
                                        cluster.effect("phase " + phase, step)
                                        if phase == cluster.fail_at:
                                            cluster.fail_at = phase if cluster.always else None
                                            ok = False
                                            break
                            if ok and cluster.boot < target:
                                def complete():
                                    cluster.boot = target
                                    cluster.gen_root[target] = rel_root
                                    cid = f"ctr-{target}-{digest[:4]}"
                                    cluster.containers[target] = {"id": cid, "image": rel_root, "running": True}
                                    cluster.record_ctr[target] = (cid, rel_root)
                                    cluster.journal = "completed"
                                    (cluster.plans / "web2-upgrade-completed.json").write_text(json.dumps({"generation": target}))
                                cluster.effect("phase completed", complete)
                            if ok and cluster.journal:
                                def cleanup():
                                    cluster.journal = None
                                    (cluster.plans / "web2-upgrade-journal.json").unlink(missing_ok=True)
                                cluster.effect("journal removed", cleanup)
                        cluster.effect(action + " unlock", lambda: setattr(cluster, "lock", None))
                        return ok

                class ClusterOwner:
                    def __init__(self, h, folder):
                        self.h = h
                    def all(self, ask=False, speech_units=None):
                        self.h.check_takeover_current()
                        svc = prepare.Copy(self.h, None).service_file()
                        self.h.facts = {
                            "service": svc, "stateRoot": str(cluster.root), "priorRoot": cluster.gen_root[cluster.boot],
                            "bindingDirectory": str(cluster.plans), "generation": cluster.boot,
                            "nextGeneration": cluster.boot + 1, "origin": "https://site",
                        }
                        self.h.done["facts"] = self.h.facts
                        self.h.done["place"] = {"root": rel_root}
                        self.h.done["candidate"] = {"restartDeadlineAt": 1234567890123}
                    def rest(self):
                        cur_root = cluster.gen_root[cluster.boot]
                        old = {WEB: cluster.unit_text(cur_root, WEB), AGENT: cluster.unit_text(cur_root, AGENT)}
                        assert all(self.h.read_unit(u) == old[u] for u in (WEB, AGENT)), "installed units must match priorRoot"
                        new = {WEB: cluster.unit_text(rel_root, WEB), AGENT: cluster.unit_text(rel_root, AGENT)}
                        self.h.save("facts", self.h.facts)
                        self.h.save("place", {"root": rel_root})
                        self.h.save("candidate", {"restartDeadlineAt": 1234567890123})
                        self.h.save("owner", True)
                        self.h.save("plan", {"web": WEB, "agent": AGENT, "old": old, "new": new})

                out = io.StringIO()
                with (mock.patch.object(machine, "RECORDS", self.records), mock.patch.object(machine, "SETUP", self.setup),
                      mock.patch.object(host, "SYSTEM", self.system), mock.patch.object(base, "UID", uid),
                      mock.patch.object(account, "UID", uid), mock.patch.object(host, "Host", ClusterHost),
                      mock.patch.object(owner, "Approved", ClusterOwner), mock.patch.object(cli.signal, "signal"),
                      mock.patch.object(clean, "clean", lambda *_: True), mock.patch.object(os, "fsync", lambda _: None),
                      mock.patch("sys.stdout", out), mock.patch("sys.stderr", out)):
                    code = cli.upgrade(Path("/srv/release"), digest, set(flags), "site")
                return code, out.getvalue()

        A, B, C = "a" * 64, "b" * 64, "c" * 64

        def make_failed_a(folder, mode="forward_web"):
            c = Cluster(folder)
            if mode == "forward_web":
                c.broken.add(c.unit_text("/srv/rel-a", WEB))
            elif mode == "forward_agent":
                c.broken_verify.add(c.unit_text("/srv/rel-a", AGENT))
            elif mode == "done_silent":
                c.silent_units.add(c.unit_text("/srv/rel-a", WEB))
            code, said = c.run_release(A, "/srv/rel-a")
            self.assertEqual(code, 5, said)
            if mode == "done_silent":
                self.assertEqual((c.row(A)["stage"], c.boot, c.armed_for()), ("done", 2, None))
                c.running.pop(WEB, None)
                c.lock = None
            else:
                self.assertEqual((c.row(A)["stage"], c.boot, c.armed_for()), ("forward", 2, A))
            return c

        # 1a. B --check leaves A completely whole (neither superseded nor disarmed).
        with tempfile.TemporaryDirectory() as folder:
            c = make_failed_a(folder, "forward_web")
            c.boot_waiting = True
            c.failures_file.write_text("6")
            self.assertEqual(c.run_release(B, "/srv/rel-b", "--check")[0], 0)
            self.assertEqual((c.row(A)["stage"], c.armed_for(), c.boot_waiting, c.failures_file.exists()), ("forward", A, True, True))

        # 1b. If A was repeated and finished between B's preparation and switch, B refuses and prepares again.
        with tempfile.TemporaryDirectory() as folder:
            c = make_failed_a(folder, "forward_web")
            with tempfile.TemporaryDirectory() as rf:
                probe = make_failed_a(rf, "forward_web")
                start_n = probe.count
                probe.run_release(B, "/srv/rel-b")
                arm_idx = probe.trace[start_n:].index("arm") + 1
            c.cut, c.after = c.count + arm_idx, False
            with self.assertRaises(Cut):
                c.run_release(B, "/srv/rel-b")
            c.cut = None
            self.assertEqual((c.row(A)["stage"], c.armed_for()), ("forward", A))
            c.broken.clear()
            self.assertEqual(c.run_release(A, "/srv/rel-a")[0], 0)
            self.assertEqual((c.row(A)["stage"], c.armed_for()), ("done", None))
            code_b, said_b = c.run_release(B, "/srv/rel-b")
            self.assertEqual((code_b, json.loads(said_b.splitlines()[-1])["error"]), (1, "installed_site_changed"))
            self.assertNotIn("facts", c.row(B))
            self.assertEqual(c.run_release(B, "/srv/rel-b")[0], 0)
            self.assertEqual((c.boot, c.row(B)["stage"]), (3, "done"))

        # 1c. Reboot while A is broken stops A's container (--restart=no); B verifies & starts it, stops A's waiting boot unit, and finishes.
        with tempfile.TemporaryDirectory() as folder:
            c = make_failed_a(folder, "forward_web")
            c.restart()
            self.assertFalse(c.containers[2]["running"], "reboot must stop containers (--restart=no)")
            c.containers[2]["image"] = "/srv/tampered"
            self.assertEqual(c.run_release(B, "/srv/rel-b")[0], 4)
            self.assertEqual(c.started_predecessors, [])
        with tempfile.TemporaryDirectory() as folder:
            c = make_failed_a(folder, "forward_web")
            c.restart()
            self.assertFalse(c.containers[2]["running"])
            c.boot_waiting = True
            c.failures_file.write_text("6")
            code_b, said_b = c.run_release(B, "/srv/rel-b")
            self.assertEqual((code_b, c.boot, c.row(B)["stage"], c.row(A)["stage"], c.armed_for()),
                             (0, 3, "done", "superseded", None), said_b)
            self.assertEqual(c.started_predecessors, [(2, c.containers[2]["id"], "/srv/rel-a")])
            self.assertFalse(c.boot_waiting)
            self.assertFalse(c.failures_file.exists())
            self.assertIn(B, c.boot_stopped)

        # 1. A fails in forward (web start or verify_agent) or done-silent -> B takes over cleanly -> A repeated changes nothing.
        for mode in ("forward_web", "forward_agent", "done_silent"):
            with self.subTest(takeover=mode), tempfile.TemporaryDirectory() as folder:
                c = make_failed_a(folder, mode)
                code_b, said_b = c.run_release(B, "/srv/rel-b")
                self.assertEqual((code_b, c.boot, c.armed_for()), (0, 3, None), said_b)
                self.assertEqual(c.row(B)["stage"], "done")
                self.assertEqual(c.row(A)["stage"], "done" if mode == "done_silent" else "superseded")
                self.assertIn(c.row(A)["stage"], base.RESTING)
                self.assertTrue(c.running.get(WEB) == c.unit_text("/srv/rel-b", WEB))
                # Repeat A (plain and --continue): refuses and touches no unit or running site.
                before_units = {u: (c.system / u).read_text() for u in (WEB, AGENT)}
                before_running = dict(c.running)
                for extra in ((), ("--continue",)):
                    code_a, said_a = c.run_release(A, "/srv/rel-a", *extra)
                    err = json.loads(said_a.splitlines()[-1])
                    self.assertEqual(code_a, 1)
                    self.assertEqual(err["error"], "upgrade_generation_outdated" if mode == "done_silent" else "upgrade_superseded")
                    self.assertEqual({u: (c.system / u).read_text() for u in (WEB, AGENT)}, before_units)
                    self.assertEqual(c.running, before_running)
                    self.assertIsNone(c.armed_for())

        # 2. Power cut at EVERY step of B (including before/after arm, retire_superseded, hold, starting_predecessor, and journal),
        #    each followed by a reboot that stops containers (--restart=no).
        with tempfile.TemporaryDirectory() as ref_folder:
            ref = make_failed_a(ref_folder, "forward_web")
            ref.restart()
            start_count = ref.count
            self.assertEqual(ref.run_release(B, "/srv/rel-b")[0], 0)
            b_steps = ref.trace[start_count:]
        self.assertIn("phase starting_predecessor", b_steps)
        for idx, step_name in enumerate(b_steps, start=1):
            for after in (False, True):
                with self.subTest(b_cut=step_name, after=after), tempfile.TemporaryDirectory() as folder:
                    c = make_failed_a(folder, "forward_web")
                    c.restart()
                    c.cut, c.after = c.count + idx, after
                    with self.assertRaises(Cut):
                        c.run_release(B, "/srv/rel-b")
                    c.cut = None
                    # If B's journal is on disk, A is already superseded and repeating A changes nothing.
                    if (c.plans / "web2-upgrade-journal.json").exists():
                        self.assertEqual(c.row(A)["stage"], "superseded")
                        armed_before = c.armed_for()
                        code_a, said_a = c.run_release(A, "/srv/rel-a")
                        self.assertEqual((code_a, json.loads(said_a.splitlines()[-1])["error"], c.armed_for()),
                                         (1, "upgrade_superseded", armed_before))
                    c.restart()
                    c.boot_stopped.clear()
                    if c.armed_for() == B:
                        for _ in range(6):
                            if c.run_release(B, "/srv/rel-b", "--continue")[0] == 0:
                                break
                        # Continuing inside B's own boot unit must never stop B's own boot unit.
                        self.assertEqual(c.boot_stopped, [])
                    elif c.armed_for() == A:
                        self.assertEqual(c.run_release(A, "/srv/rel-a", "--continue")[0], 5)
                        self.assertEqual(c.armed_for(), A)
                        self.assertEqual(c.run_release(B, "/srv/rel-b")[0], 0)
                    else:
                        self.assertIsNone(c.armed_for())
                        self.assertEqual(c.run_release(B, "/srv/rel-b")[0], 0)
                    self.assertEqual((c.boot, c.row(B)["stage"], c.row(A)["stage"], c.armed_for()), (3, "done", "superseded", None))
                    self.assertEqual(c.running.get(WEB), c.unit_text("/srv/rel-b", WEB))

        # 3. B refused BEFORE arm (check_approval) leaves A whole & armed; refusal in hold on already-down A keeps true error.
        for reason, setup_fault, clear_fault, a_stays_armed in (
            ("disk_space_insufficient", lambda c: setattr(c, "space_error", "disk_space_insufficient"), lambda c: setattr(c, "space_error", None), True),
            ("last_moment_to_begin_passed", lambda c: setattr(c, "expired", True), lambda c: setattr(c, "expired", False), True),
            ("old_service_did_not_release", lambda c: c.left.append("community-pin.sock"), lambda c: c.left.clear(), False),
        ):
            with self.subTest(b_refused_before_stop=reason), tempfile.TemporaryDirectory() as folder:
                c = make_failed_a(folder, "forward_web")
                setup_fault(c)
                code_b, said_b = c.run_release(B, "/srv/rel-b")
                err = json.loads(said_b.splitlines()[-1])
                self.assertEqual((code_b, err["error"]), (1, reason))
                self.assertEqual(c.row(B).get("stage", "ready"), "ready")
                self.assertFalse(c.row(B).get("stopped"))
                self.assertEqual(c.armed_for(), A if a_stays_armed else None)
                self.assertEqual(c.row(A)["stage"], "forward" if a_stays_armed else "superseded")
                clear_fault(c)
                code_b2, said_b2 = c.run_release(B, "/srv/rel-b")
                self.assertEqual((code_b2, c.boot, c.row(B)["stage"]), (0, 3, "done"), said_b2)

        # 3c. An active unit that did not answer once MUST be started again on refusal, and keeps recovery armed if start fails.
        for reopen_fails in (False, True):
            with self.subTest(active_silent_reopen_fails=reopen_fails), tempfile.TemporaryDirectory() as folder:
                c = Cluster(folder)
                c.silent_units.add(c.unit_text("/srv/rel-a", WEB))
                self.assertEqual(c.run_release(A, "/srv/rel-a")[0], 5)
                self.assertIn(WEB, c.running)
                c.left.append("community-pin.sock")
                c.break_on_reopen = reopen_fails
                code_b, said_b = c.run_release(B, "/srv/rel-b")
                err = json.loads(said_b.splitlines()[-1])
                if reopen_fails:
                    self.assertEqual((code_b, err["error"], c.armed_for(), c.row(B).get("stopped")),
                                     (5, "command_failed", B, True))
                    self.assertNotIn(WEB, c.running)
                    c.broken.clear()
                    c.left.clear()
                    c.break_on_reopen = False
                    self.assertEqual(c.run_release(B, "/srv/rel-b", "--continue")[0], 0)
                    self.assertEqual((c.boot, c.row(B)["stage"], c.armed_for()), (3, "done", None))
                else:
                    self.assertEqual((code_b, err["error"], c.armed_for(), c.row(B).get("stopped")),
                                     (1, "old_service_did_not_release", None, False))
                    self.assertIn(WEB, c.running, "an active unit stopped by B must be started again on refusal")

        # 3d. Resumed hold cut: A was down (priorActive=False, stopped=True), power cut BEFORE disable,
        #     reboot brings A up active, B resumes -> must persist priorActive=True BEFORE terminating A,
        #     so a leftover refusal restarts A (and keeps recovery armed if restart fails).
        for reopen_fails in (False, True):
            with self.subTest(resumed_hold_reopen_fails=reopen_fails), tempfile.TemporaryDirectory() as folder:
                c = make_failed_a(folder, "forward_web")
                stop_idx = b_steps.index("save stopped") + 1
                c.cut, c.after = c.count + stop_idx, True
                with self.assertRaises(Cut):
                    c.run_release(B, "/srv/rel-b")
                c.cut = None
                self.assertEqual((c.row(B).get("priorActive"), c.row(B).get("stopped"), WEB in c.on), (False, True, True))
                c.broken.clear()
                c.restart()
                self.assertIn(WEB, c.running, "A started cleanly on reboot before disable")
                c.left.append("community-pin.sock")
                c.break_on_reopen = reopen_fails
                code_b, said_b = c.run_release(B, "/srv/rel-b", "--continue")
                err = json.loads(said_b.splitlines()[-1])
                if reopen_fails:
                    self.assertEqual((code_b, err["error"], c.armed_for(), c.row(B).get("priorActive"), c.row(B).get("stopped")),
                                     (5, "command_failed", B, True, True))
                    self.assertNotIn(WEB, c.running)
                    c.broken.clear()
                    c.left.clear()
                    c.break_on_reopen = False
                    self.assertEqual(c.run_release(B, "/srv/rel-b", "--continue")[0], 0)
                    self.assertEqual((c.boot, c.row(B)["stage"], c.armed_for()), (3, "done", None))
                else:
                    self.assertEqual((code_b, err["error"], c.armed_for(), c.row(B).get("stopped")),
                                     (1, "old_service_did_not_release", None, False))
                    self.assertIn(WEB, c.running, "resumed hold must restart A when A came up before terminate")

        # 3e. retire_boot_unit checks both systemctl stop and reset-failed before marking A superseded.
        for fail_action, expected_reason in (("stop", "boot_unit_not_stopped"), ("reset-failed", "boot_unit_not_reset")):
            with self.subTest(retire_boot_fails=fail_action), tempfile.TemporaryDirectory() as folder:
                run_dir = Path(folder) / "run"
                run_dir.mkdir(mode=0o700)
                failures = run_dir / "community-upgrade-site.failures"
                failures.write_text("6")
                prior = Path(folder) / "steps.json"
                prior.write_text(json.dumps({"stage": "forward"}))
                h = host.Host("site", B)
                h.takeover = [(prior, {"stage": "forward"})]
                h.inside_boot_unit = lambda: False
                seen = []
                def fake_run(argv, check=True):
                    seen.append(argv[1])
                    return subprocess.CompletedProcess(argv, 1 if argv[1] == fail_action else 0, b"", b"")
                h.run = fake_run
                with mock.patch.object(host, "RUN", run_dir), self.assertRaises(base.Stop) as caught:
                    h.retire_superseded()
                self.assertEqual((caught.exception.reason, caught.exception.status), (expected_reason, 5))
                self.assertEqual(json.loads(prior.read_bytes())["stage"], "forward")
                self.assertTrue(failures.exists())
                h.run = lambda argv, check=True: subprocess.CompletedProcess(argv, 0, b"", b"")
                with mock.patch.object(host, "RUN", run_dir):
                    h.retire_superseded()
                self.assertEqual(json.loads(prior.read_bytes())["stage"], "superseded")
                self.assertFalse(failures.exists())

        # 3b. Power cut in B after disable (stage ready, stopped=True, priorDown=True) + expiry on resume unwinds cleanly and unlocks C.
        with tempfile.TemporaryDirectory() as folder:
            c = make_failed_a(folder, "forward_web")
            c.restart()
            c.cut, c.after = c.count + b_steps.index("save held") + 1, False
            with self.assertRaises(Cut):
                c.run_release(B, "/srv/rel-b")
            self.assertEqual((c.row(B).get("stage", "ready"), c.row(B).get("stopped"), c.on), ("ready", True, set()))
            c.cut, c.expired = None, True
            c.restart()
            code_b, said_b = c.run_release(B, "/srv/rel-b", "--continue")
            err = json.loads(said_b.splitlines()[-1])
            self.assertEqual((code_b, err["error"], c.row(B).get("stage", "ready"), c.row(B).get("stopped"), c.armed_for(), c.on),
                             (1, "last_moment_to_begin_passed", "ready", False, None, {WEB, AGENT}))
            c.expired = False
            self.assertEqual(c.run_release(C, "/srv/rel-c")[0], 0)
            self.assertEqual((c.boot, c.row(C)["stage"]), (3, "done"))

        # 4. B fails AFTER the stop and goes back to broken A (unit down OR active-but-silent) -> exit 4 -> C recovers,
        #    and a power cut at any step of B's rollback still lands at rolled_back so C can follow.
        for mode in ("forward_web", "done_silent_running"):
            for fail_phase in ("created", "starting"):
                with self.subTest(b_back_then_c=fail_phase, mode=mode), tempfile.TemporaryDirectory() as folder:
                    if mode == "done_silent_running":
                        c = Cluster(folder)
                        c.silent_units.add(c.unit_text("/srv/rel-a", WEB))
                        self.assertEqual(c.run_release(A, "/srv/rel-a")[0], 5)
                        self.assertIn(WEB, c.running)
                    else:
                        c = make_failed_a(folder, "forward_web")
                    c.fail_at, c.always = fail_phase, True
                    code_b, said_b = c.run_release(B, "/srv/rel-b")
                    last_b = json.loads(said_b.splitlines()[-1])
                    self.assertEqual((code_b, last_b["status"], last_b["siteOk"]), (4, "rolled_back", False), said_b)
                    self.assertIn("This upgrade was taken back. The site was down before and still is. Run a corrected release.", last_b["next"])
                    self.assertEqual((c.boot, c.row(B)["stage"], c.armed_for()), (2, "rolled_back", None))
                    self.assertEqual((c.system / WEB).read_text(), c.unit_text("/srv/rel-a", WEB))
                    self.assertFalse((c.plans / "web2-upgrade-journal.json").exists())
                    c.fail_at, c.always = None, False
                    code_c, said_c = c.run_release(C, "/srv/rel-c")
                    self.assertEqual((code_c, c.boot, c.row(C)["stage"], c.armed_for()), (0, 3, "done", None), said_c)
                    self.assertEqual(c.running.get(WEB), c.unit_text("/srv/rel-c", WEB))
                    code_a, said_a = c.run_release(A, "/srv/rel-a")
                    self.assertEqual((code_a, json.loads(said_a.splitlines()[-1])["error"]),
                                     (1, "upgrade_generation_outdated" if mode == "done_silent_running" else "upgrade_superseded"))
                    self.assertEqual(c.running.get(WEB), c.unit_text("/srv/rel-c", WEB))
        for fail_phase in ("created", "starting"):
            with tempfile.TemporaryDirectory() as ref_folder:
                ref = make_failed_a(ref_folder, "forward_web")
                start_count = ref.count
                ref.fail_at, ref.always = fail_phase, True
                self.assertEqual(ref.run_release(B, "/srv/rel-b")[0], 4)
                back_steps = ref.trace[start_count:]
            for idx, step_name in enumerate(back_steps, start=1):
                for after in (False, True):
                    with self.subTest(b_back_cut=step_name, fail_phase=fail_phase, after=after), tempfile.TemporaryDirectory() as folder:
                        c = make_failed_a(folder, "forward_web")
                        c.fail_at, c.always = fail_phase, True
                        c.cut, c.after = c.count + idx, after
                        try:
                            self.assertEqual(c.run_release(B, "/srv/rel-b")[0], 4)
                            self.assertTrue(after and step_name == "start " + WEB)
                        except Cut:
                            c.cut = None
                            c.restart()
                            if c.armed_for() == B:
                                for _ in range(6):
                                    if c.run_release(B, "/srv/rel-b", "--continue")[0] == 4:
                                        break
                            else:
                                self.assertEqual(c.run_release(B, "/srv/rel-b")[0], 4)
                        self.assertEqual((c.boot, c.row(B)["stage"], c.armed_for()), (2, "rolled_back", None))
                        c.fail_at, c.always = None, False
                        self.assertEqual(c.run_release(C, "/srv/rel-c")[0], 0)
                        self.assertEqual((c.boot, c.row(C)["stage"]), (3, "done"))

        # 5. Stale A (done, gen 2) repeated while B (gen 3) is stuck in forward must not supersede or disarm B.
        with tempfile.TemporaryDirectory() as folder:
            c = make_failed_a(folder, "done_silent")
            c.broken.add(c.unit_text("/srv/rel-b", WEB))
            self.assertEqual(c.run_release(B, "/srv/rel-b")[0], 5)
            self.assertEqual((c.row(B)["stage"], c.boot, c.armed_for()), ("forward", 3, B))
            code_a, said_a = c.run_release(A, "/srv/rel-a")
            self.assertEqual((code_a, json.loads(said_a.splitlines()[-1])["error"]), (1, "upgrade_generation_outdated"))
            self.assertEqual((c.row(B)["stage"], c.armed_for()), ("forward", B))

        # 6. A stuck in forward BEFORE replacing units refuses B until repeating A writes A's units; then B takes over.
        with tempfile.TemporaryDirectory() as folder:
            c = Cluster(folder)
            c.broken.add(c.unit_text("/srv/rel-a", WEB))
            with tempfile.TemporaryDirectory() as rf:
                probe = Cluster(rf)
                probe.broken.add(probe.unit_text("/srv/rel-a", WEB))
                probe.run_release(A, "/srv/rel-a")
                cut_at = probe.trace.index("save forward") + 1
            c.cut, c.after = cut_at, True
            with self.assertRaises(Cut):
                c.run_release(A, "/srv/rel-a")
            c.cut = None
            self.assertEqual((c.row(A)["stage"], c.boot, c.armed_for()), ("forward", 2, A))
            self.assertEqual((c.system / WEB).read_text(), c.unit_text("/srv/gen-1", WEB))
            code_b, said_b = c.run_release(B, "/srv/rel-b")
            err_b = json.loads(said_b.splitlines()[-1])
            self.assertEqual((code_b, err_b["error"], c.armed_for()),
                             (1, "another_upgrade_is_unfinished", A))
            self.assertIn(A, err_b.get("repeat", ""), "repeat must name A, not B")
            self.assertNotIn(B, err_b.get("repeat", ""))
            self.assertEqual(c.run_release(A, "/srv/rel-a")[0], 5)
            self.assertEqual((c.system / WEB).read_text(), c.unit_text("/srv/rel-a", WEB))
            self.assertEqual(c.run_release(B, "/srv/rel-b")[0], 0)
            self.assertEqual((c.boot, c.row(A)["stage"], c.row(B)["stage"], c.armed_for()), (3, "superseded", "done", None))
            # disk_space_insufficient never promises a down site keeps running.
            with mock.patch.object(base, "disk", lambda _: (1, 1)), self.assertRaises(base.Stop) as space_err:
                base.require_space([("/state", 1024)])
            self.assertNotIn("keeps running", space_err.exception.facts["next"])
            self.assertIn("Nothing was stopped or changed", space_err.exception.facts["next"])

        # 7. Defense in depth: Switch.advance() refuses settle("new") if completed generation already moved on.
        s = Server()
        s.done.update(stage="forward", owner=True, plan=PLAN)
        s.boot = 3
        before_files = dict(s.files)
        with self.assertRaises(base.Stop) as caught:
            switch.Switch(s, PLAN).run()
        self.assertEqual((caught.exception.reason, caught.exception.status, s.files, s.trace),
                         ("upgrade_generation_outdated", 1, before_files, []))

    def boots(self, s, until):
        """The server restarts and systemd obeys the real unit. `until(clock)` is
        called before each try. The times of the tries, in seconds."""
        text = []
        with (mock.patch.object(host, "write", lambda path, data, mode: text.append(data)), mock.patch.object(host.Host, "systemctl", lambda *_: None),
              mock.patch.object(host.Host, "sync_enablement", lambda _: None)):
            host.Host("site", "0" * 64, ["community-upgrade"]).arm()
        rule = dict(line.split("=", 1) for line in text[0].splitlines() if "=" in line)
        self.assertEqual(rule["Restart"], "on-failure")
        window = {"0": 0, "2h": 7200, "10s": 10}[rule.get("StartLimitIntervalSec", "10s")]
        good = [0, *map(int, rule["SuccessExitStatus"].split())]
        final = list(map(int, rule["RestartPreventExitStatus"].split()))
        clock, tries = [0], []
        def sleep(seconds):
            self.assertEqual(s.locked, 0, "a person cannot repeat the command while the boot unit waits")
            clock[0] += seconds
        s.restart()
        FAILURES.unlink(missing_ok=True)  # As /run after a start.
        with mock.patch.object(cli.time, "sleep", sleep):
            while s.armed and clock[0] < 48 * 3600:
                if window and len([t for t in tries if t > clock[0] - window]) >= int(rule.get("StartLimitBurst", 5)):
                    break
                until(clock[0])
                tries.append(clock[0])
                code = unit(s)
                if code in good or code in final:
                    break
                clock[0] += int(rule["RestartSec"])
        return tries

    def held(self, **options):
        s = Server(**options)
        s.cut, s.after = 1 + next(n for n, name in enumerate(self.trace(**options)) if name == "save held"), True
        with self.assertRaises(Cut):
            command(s)
        s.cut = None
        return s

    def trace(self, **options):
        whole = Server(**options)
        command(whole)
        return whole.trace

    def test_the_boot_unit_waits_for_a_lock_that_is_taken(self):
        """A backup or host setup holds it for three hours. The lock is a real one."""
        for reason in ("setup_or_backup_running", "upgrade_already_running"):
            with self.subTest(reason=reason), tempfile.TemporaryDirectory() as folder:
                s, path, other = self.held(), Path(folder) / "lock", host.Host("site", "0" * 64)
                other.lock(path, reason, other.locks)
                s.open = lambda: host.Machine.lock(s, path, reason, s.locks)
                s.unlock = lambda: host.Machine.unlock(s)
                def until(clock):
                    s.unlock()  # The process of the last try is gone.
                    if clock >= 3 * 3600:
                        other.unlock()
                tries = self.boots(s, until)
                s.unlock()
                self.assertEqual(tries[1:7], [60, 120, 180, 240, 300, 900], "ten minutes after six failures, also for a lock")
                self.assertLess(tries[-1], 3 * 3600 + 660)
                self.ends(s, 2)

    def test_the_boot_unit_outlasts_a_network_that_is_away_for_a_day(self):
        s = self.held(fail_at="created", always=True)
        s.refuse.add("rollback")
        def until(clock):
            if clock >= 24 * 3600:
                s.fail_at = None
                s.refuse.clear()
        tries = self.boots(s, until)
        self.ends(s, 1)
        self.assertEqual(tries[1:6], [60, 120, 180, 240, 300], "the first tries follow quickly")
        self.assertLess(len(tries), 160, "a long failure must not fill the disk with receipts")
        self.assertLess(tries[-1], 24 * 3600 + 660)

    def test_every_kind_of_failure_waits_and_says_why(self):
        def raises(error):
            def fail(*_):
                raise error
            return fail
        for name, reason in ((None, "going_back_incomplete"), ("open", OSError("a full disk")), ("open", ValueError("a broken record")),
                             ("clear_copies", base.Stop("command_failed")), ("open", base.Stop("another_upgrade_is_unfinished"))):
            with self.subTest(at=name, reason=str(reason)):
                s, slept = self.held(fail_at="created", always=True), []
                s.refuse.add("rollback")
                FAILURES.unlink(missing_ok=True)
                if name:
                    setattr(s, name, raises(reason))
                with mock.patch.object(cli.time, "sleep", slept.append):
                    for wait in [1] * 5 + [10] * 2:
                        self.assertEqual(unit(s), 5)
                        why, last = map(json.loads, s.said.splitlines()[-2:])
                        self.assertIn(str(reason) if isinstance(reason, (str, base.Stop)) else type(reason).__name__, why.values())
                        self.assertEqual((last["status"], s.locked), ("recovery_waits", 0))
                        self.assertIn(f"about {wait} min", last["next"])
                self.assertEqual(slept, [540, 540])
        # The switch ends, but the new site does not answer. The unit is gone then.
        s = self.held()
        with mock.patch.object(Server, "site_answers", lambda _: False), mock.patch.object(cli.time, "sleep", self.fail):
            self.assertEqual(unit(s), 5)
        self.assertEqual((s.stage(), s.armed, json.loads(s.said.splitlines()[-1])["status"]), ("done", False, "recovery_ended"))
        s = self.held(fail_at="created", always=True)
        s.refuse.add("rollback")
        self.assertEqual(command(s), 5)
        self.assertNotIn("recovery_waits", s.said, "a person who repeats it is not told to wait")

    def test_a_restart_never_opens_the_page_or_begins_an_upgrade(self):
        s = Server()
        s.armed = True
        self.assertEqual(command(s, "--continue"), 0)
        self.ends(s, 1)

    def test_check_never_stops_the_site(self):
        s = Server()
        self.assertEqual((command(s, "--check"), s.trace), (0, []))

    def test_paid_live_writer_is_checked_before_stopping_the_site(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            system, lib, etc, state = (root / name for name in ("system", "lib", "etc", "state"))
            for p in (system, lib, etc, state):
                p.mkdir(mode=0o700)
            files = {name: f"new-{name}".encode() for name in host.WRITER_FILES}
            expected = {name: base.digest(data) for name, data in files.items()}
            extra = {system / host.WRITER_UNIT: b"[Service]\n", etc / "public.json": b"{}", lib / "node": b"node-bin"}
            for path, data in extra.items():
                path.write_bytes(data)

            def write_writer(content):
                for name, data in content.items():
                    (lib / name).write_bytes(data)

            def write_stamp():
                parts = [host.writer_digest(p) for p in (
                    system / host.WRITER_UNIT, lib / "bee-proxy.mjs", lib / "viewer-pieces.mjs", etc / "public.json", lib / "node")]
                stamp = state / "started-pirate-writer-proxy.json"
                stamp.write_bytes(json.dumps(base.digest("".join(parts)), separators=(",", ":")).encode())
                stamp.chmod(0o600)

            class CheckingOwner(Owner):
                def all(self, ask=False, speech_units=None):
                    super().all(ask, speech_units)
                    self.h.check_writer(Path("/srv/release"))

            def run_with(server, *flags):
                out = io.StringIO()
                with (mock.patch.object(host, "Host", lambda *_: server), mock.patch.object(owner, "Approved", CheckingOwner),
                      mock.patch.object(cli.signal, "signal"), mock.patch.object(clean, "clean", lambda *_: True),
                      mock.patch("sys.stdout", out), mock.patch("sys.stderr", out)):
                    code = cli.upgrade(Path("/srv/release"), "0" * 64, set(flags), "site")
                server.said = out.getvalue()
                return code

            with (mock.patch.object(host, "SYSTEM", system), mock.patch.object(host, "WRITER_LIB", lib),
                  mock.patch.object(host, "WRITER_ETC", etc), mock.patch.object(host, "WRITER_STATE", state)):
                # 1. Site without paid Live notices nothing even when no writer is present.
                s = Server()
                s.facts["writer"] = None
                s.writer_ok = False
                self.assertEqual((run_with(s, "--check"), s.trace), (0, []))
                self.assertNotIn("writer", s.said)
                self.assertEqual(run_with(s), 0)
                self.ends(s, 2)

                # 2. Writer on another server warns once and does not refuse (--check or full).
                for flags in (("--check",), ()):
                    s = Server()
                    s.facts["writer"] = "elsewhere"
                    s.writer_ok = False
                    self.assertEqual(run_with(s, *flags), 0)
                    warnings = [json.loads(line) for line in s.said.splitlines() if "live_writer_on_another_server" in line]
                    self.assertEqual(len(warnings), 1)
                    self.assertIn("sudo tar -xf /path/to/release-primary.tar --strip-components=4 release/source/deploy/bee-writer && "
                                  "sudo /usr/bin/python3 -I -B install-writer.py /path/to/choices.json .", warnings[0]["next"])
                    self.assertIn("no replay is still being prepared", warnings[0]["next"])
                    self.ends(s, 1 if flags else 2)

                # 3. Writer on this server: old files on disk refuse before stop (also with --check).
                release = {"root": "/srv/new", "writerFiles": expected}
                old = {**files, "bee-proxy.mjs": b"old-proxy"}
                write_writer(old)
                write_stamp()
                for flags in (("--check",), ()):
                    s = Server()
                    s.facts["writer"] = "here"
                    s.done["release"] = release
                    self.assertEqual(run_with(s, *flags), 1)
                    self.assertNotIn("terminate " + WEB, s.trace)
                    err = json.loads(s.said.splitlines()[-1])
                    self.assertEqual((err["error"], err["cause"]), ("live_writer_outdated", "files_differ"))
                    self.assertEqual(err["command"],
                                     "sudo tar -xf /srv/release/release-primary.tar --strip-components=4 release/source/deploy/bee-writer && "
                                     "sudo /usr/bin/python3 -I -B install-writer.py /etc/pirate-writer/choices.json .")
                    self.assertNotIn('"', err["command"])
                    self.assertIn('"status": "installed"', err["next"])
                    self.assertIn("no replay is still being prepared", err["next"])
                    self.ends(s, 1)

                # 4. New files on disk, but running proxy stamp is still old (interrupted update).
                write_writer(files)
                for flags in (("--check",), ()):
                    s = Server()
                    s.facts["writer"] = "here"
                    s.done["release"] = release
                    self.assertEqual(run_with(s, *flags), 1)
                    self.assertNotIn("terminate " + WEB, s.trace)
                    err = json.loads(s.said.splitlines()[-1])
                    self.assertEqual((err["error"], err["cause"]), ("live_writer_outdated", "proxy_outdated"))
                    self.assertEqual(err["command"],
                                     "sudo tar -xf /srv/release/release-primary.tar --strip-components=4 release/source/deploy/bee-writer && "
                                     "sudo /usr/bin/python3 -I -B install-writer.py /etc/pirate-writer/choices.json .")
                    self.assertNotIn('"', err["command"])
                    self.assertIn('"status": "installed"', err["next"])
                    self.assertIn("no replay is still being prepared", err["next"])
                    self.ends(s, 1)

                # 5. New files on disk, proxy not active or not listening (also caught in Switch.check_approval).
                write_stamp()
                for flags in (("--check",), ()):
                    s = Server()
                    s.facts["writer"] = "here"
                    s.done["release"] = release
                    s.writer_ok = False
                    self.assertEqual(run_with(s, *flags), 1)
                    self.assertNotIn("terminate " + WEB, s.trace)
                    err = json.loads(s.said.splitlines()[-1])
                    self.assertEqual(err["error"], "live_writer_not_running")
                    self.assertIn("no replay is still being prepared", err["next"])
                    self.ends(s, 1)
                s = Server()
                s.facts["writer"] = "here"
                s.done["release"] = release
                s.writer_ok = False
                s.command = ["/usr/bin/python3", "-I", "-B", "/usr/local/lib/community-upgrade/d/web2-upgrade-host-cli.py",
                             "/srv/manual-release", "0" * 64, "--site", "site"]
                self.assertEqual(command(s), 1)
                self.assertNotIn("terminate " + WEB, s.trace)
                self.assertTrue(s.owner_approved())
                err = json.loads(s.said.splitlines()[-1])
                self.assertEqual(err["error"], "live_writer_not_running")
                self.assertIn("sudo tar -xf /srv/manual-release/release-primary.tar --strip-components=4 release/source/deploy/bee-writer", err["command"])
                self.ends(s, 1)

                # 5b. A stalled systemd query times out at 5 seconds and refuses clearly instead of waiting.
                stalled, seen_seconds = host.Host("site", "b" * 64), []
                stalled.facts = {"writer": "here"}
                stalled.done["release"] = release
                def slow_show(unit, name, seconds=None):
                    seen_seconds.append(seconds)
                    raise base.Stop("command_timed_out", command="systemctl", seconds=seconds)
                stalled.show = slow_show
                with self.assertRaises(base.Stop) as caught:
                    stalled.check_writer(Path("/srv/release"))
                self.assertEqual((seen_seconds, caught.exception.reason), ([5], "live_writer_not_running"))

                # 6. Updated on disk, active + listening, stamp matches: passes --check and full upgrade.
                s = Server()
                s.facts["writer"] = "here"
                s.done["release"] = release
                self.assertEqual((run_with(s, "--check"), s.trace), (0, []))
                self.assertEqual(run_with(s), 0)
                self.ends(s, 2)

                # 7. Also caught by Copy.look() directly during prepare.
                h = host.Host("site", "b" * 64)
                h.save = lambda name, value: h.done.__setitem__(name, value)
                h.installed_facts = lambda _: {"stateRoot": "/state", "priorRoot": "/srv/old", "bindingDirectory": "/binding",
                                               "maintenanceDirectory": folder, "writer": "here"}
                h.clear_copies = h.check_docker = h.check_space = h.check_live = h.check_rewards = lambda: None
                h.done["release"] = {"root": "/srv/new", "planDirectory": "/binding", "writerFiles": expected}
                copy = prepare.Copy(h, Path("/srv/release"))
                copy.service_file = lambda: "/service.json"
                (lib / "bee-proxy.mjs").write_bytes(b"old-proxy")
                with self.assertRaises(base.Stop) as caught:
                    copy.look()
                self.assertEqual(caught.exception.reason, "live_writer_outdated")

    def test_repeat_keeps_check_and_options_while_boot_unit_stays_plain(self):
        captured, out = [], io.StringIO()
        class RefusingHost(Server):
            def __init__(self, site, digest, cmd=(), rep=None):
                super().__init__()
                self.command, self.repeat_command = cmd, cmd if rep is None else rep
                captured.append((list(cmd), list(self.repeat_command)))
            repeat = host.Host.repeat
        # State 1: before anything is saved, repeat keeps sudo and all caller options.
        class RefusingOwner(Owner):
            def all(self, ask=False, speech_units=None):
                raise base.Stop("live_writer_outdated")
        with (mock.patch.object(host, "Host", RefusingHost), mock.patch.object(owner, "Approved", RefusingOwner),
              mock.patch.object(cli.signal, "signal"), mock.patch("sys.stdout", out), mock.patch("sys.stderr", out)):
            code = cli.upgrade(Path("/srv/release"), "0" * 64, {"--check", "--names"}, "site", {"speechDailyUnits": 900})
        self.assertEqual(code, 1)
        err = json.loads(out.getvalue().splitlines()[-1])
        self.assertTrue(err["repeat"].startswith("sudo "))
        self.assertIn("--check", err["repeat"])
        self.assertIn("--names", err["repeat"])
        self.assertIn("--speech-units 900", err["repeat"])
        # The boot recovery command omits sudo and interactive/check-only flags.
        self.assertNotEqual(captured[0][0][0], "sudo")
        self.assertNotIn("--check", captured[0][0])
        self.assertNotIn("--names", captured[0][0])
        self.assertNotIn("--speech-units", captured[0][0])

        # State 2: once names are saved (or names_already_installed), repeat drops --names while keeping sudo, --check and other options.
        for label, flags, stop_in, err_code, status in (
            ("ports_after_saved_names", {"--check", "--names"}, "all", "hns_unprivileged_ports_required", 1),
            ("awaiting_owner_after_saved_names", {"--names"}, "rest", "awaiting_owner_approval", 3),
            ("names_already_installed", {"--check", "--names"}, "already", "names_already_installed", 1),
        ):
            with self.subTest(state2=label):
                out_saved = io.StringIO()
                class SavedNamesOwner(Owner):
                    def all(self, ask=False, speech_units=None):
                        if stop_in == "already":
                            raise base.Stop(err_code, status)
                        self.h.done["names"] = {"hns": "site.hns", "ens": None}
                        if stop_in == "all":
                            raise base.Stop(err_code, status)
                    def rest(self):
                        if stop_in == "rest":
                            raise base.Stop(err_code, status)
                        super().rest()
                with (mock.patch.object(host, "Host", RefusingHost), mock.patch.object(owner, "Approved", SavedNamesOwner),
                      mock.patch.object(cli.signal, "signal"), mock.patch("sys.stdout", out_saved), mock.patch("sys.stderr", out_saved)):
                    code_saved = cli.upgrade(Path("/srv/release"), "0" * 64, flags, "site", {"speechDailyUnits": 900})
                self.assertEqual(code_saved, status)
                err_saved = json.loads(out_saved.getvalue().splitlines()[-1])
                self.assertTrue(err_saved["repeat"].startswith("sudo "))
                self.assertNotIn("--names", err_saved["repeat"])
                self.assertIn("--speech-units 900", err_saved["repeat"])
                if "--check" in flags:
                    self.assertIn("--check", err_saved["repeat"])
                else:
                    self.assertNotIn("--check", err_saved["repeat"])

        # State 3: once the switch has begun (status-5 switch stop or upgrade_has_begun), repeat drops every option refused there.
        out_switch = io.StringIO()
        class SwitchFailHost(RefusingHost):
            def __init__(self, site, digest, cmd=(), rep=None):
                Server.__init__(self, fail_at="created", always=True)
                self.refuse.add("rollback")
                self.command, self.repeat_command = cmd, cmd if rep is None else rep
        with (mock.patch.object(host, "Host", SwitchFailHost), mock.patch.object(owner, "Approved", Owner),
              mock.patch.object(cli.signal, "signal"), mock.patch("sys.stdout", out_switch), mock.patch("sys.stderr", out_switch)):
            code_switch = cli.upgrade(Path("/srv/release"), "0" * 64, {"--names"}, "site", {"speechDailyUnits": 900})
        self.assertEqual(code_switch, 5)
        err_switch = json.loads(out_switch.getvalue().splitlines()[-1])
        self.assertTrue(err_switch["repeat"].startswith("sudo "))
        self.assertNotIn("--names", err_switch["repeat"])
        self.assertNotIn("--speech-units", err_switch["repeat"])
        self.assertNotIn("--check", err_switch["repeat"])

        out2 = io.StringIO()
        class BegunHost(RefusingHost):
            def __init__(self, *args):
                super().__init__(*args)
                self.done.update(plan=PLAN, stage="held")
        with (mock.patch.object(host, "Host", BegunHost), mock.patch.object(cli.signal, "signal"),
              mock.patch("sys.stdout", out2), mock.patch("sys.stderr", out2)):
            code2 = cli.upgrade(Path("/srv/release"), "0" * 64, {"--check", "--names"}, "site", {"speechDailyUnits": 900})
        self.assertEqual(code2, 5)
        err2 = json.loads(out2.getvalue().splitlines()[-1])
        self.assertEqual(err2["error"], "upgrade_has_begun")
        self.assertTrue(err2["repeat"].startswith("sudo "))
        self.assertIn("Repeat it plainly: sudo ", err2["next"])
        self.assertNotIn("--check", err2["repeat"])
        self.assertNotIn("--names", err2["repeat"])
        self.assertNotIn("--speech-units", err2["repeat"])

    def test_resume_after_stopped_rechecks_active_services_before_terminate(self):
        """Interrupted after saving stopped=True on a down site, a resume that finds
        the site answering again or the drawing container running again must recheck
        and restore prior state instead of stopping the healthy service."""
        for mode in ("active_silent", "inactive"):
            with self.subTest(private_boot_resume=mode):
                def make_site():
                    s = Server()
                    s.done["privateBoot"] = []
                    if mode == "inactive":
                        s.running.pop(WEB)
                        s.lock = None
                        s.container_running = False
                    else:
                        s.silent = True
                        s.site_up = lambda _s=s: (WEB in _s.running and _s.lock == "service" and not _s.silent)
                        s.site_answers = s.site_up
                    return s

                probe = make_site()
                with mock.patch.object(Owner, "all", lambda *_: None):
                    command(probe)
                cut_at = probe.trace.index("save stopped") + 1
                s = make_site()
                s.cut, s.after = cut_at, True
                with mock.patch.object(Owner, "all", lambda *_: None), self.assertRaises(Cut):
                    command(s)
                s.cut = None
                self.assertTrue(s.done.get("stopped"))
                self.assertTrue(s.done.get("priorDown"))

                # Site starts answering again after check_writer (before hold terminates web).
                def recover(_s=s, _mode=mode):
                    if _mode == "inactive":
                        _s.running[WEB] = "web-1"
                        _s.lock = "service"
                    else:
                        _s.silent = False
                s.check_space = recover
                before = len(s.trace)
                self.assertEqual(command(s, "--continue"), 1)
                self.assertIn("private_live_playback_unavailable", s.said)
                self.assertNotIn("terminate " + WEB, s.trace[before:])
                self.assertFalse(s.done.get("stopped"))
                self.assertFalse(s.done.get("priorDown"))
                self.assertFalse(s.armed)
                self.assertTrue(s.site_up())
                self.ends(s, 1)

        # Also: interrupted after saving stopped=True with container_running=False; on resume
        # container is running again with a closing prize drawing -> must refuse before terminate.
        probe_ctr = Server()
        probe_ctr.running.pop(WEB)
        probe_ctr.lock = None
        probe_ctr.container_running = False
        with mock.patch.object(Owner, "all", lambda *_: None):
            command(probe_ctr)
        cut_ctr = probe_ctr.trace.index("save stopped") + 1
        s_ctr = Server(cut=cut_ctr, after=True)
        s_ctr.running.pop(WEB)
        s_ctr.lock = None
        s_ctr.container_running = False
        with mock.patch.object(Owner, "all", lambda *_: None), self.assertRaises(Cut):
            command(s_ctr)
        s_ctr.cut = None
        def container_back():
            if not s_ctr.container_running:
                s_ctr.running[WEB] = "web-1"
                s_ctr.lock = "service"
                s_ctr.container_running = True
                s_ctr.payment = "web2_upgrade_reward_drawing_closing_soon"
        s_ctr.check_live = container_back  # Happens right before hold() runs!
        before_ctr = len(s_ctr.trace)
        self.assertEqual(command(s_ctr, "--continue"), 1)
        self.assertIn("reward_payment_unfinished", s_ctr.said)
        self.assertNotIn("terminate " + WEB, s_ctr.trace[before_ctr:])
        self.assertFalse(s_ctr.done.get("stopped"))
        self.assertFalse(s_ctr.armed)
        self.ends(s_ctr, 1)

        # Also: interrupted after saving stopped=True with container_running=False and privateBoot=[];
        # on resume the drawing container and web unit come back, and the site starts answering DURING
        # the resumed check_rewards() database read. The final health check must run after check_rewards(),
        # directly before terminate, so the answering site is never stopped with empty privateBoot.
        def make_stopped_silent():
            srv = Server()
            srv.done["privateBoot"] = []
            srv.running.pop(WEB)
            srv.lock = None
            srv.container_running = False
            srv.silent = True
            srv.site_up = lambda _s=srv: (WEB in _s.running and _s.lock == "service" and not (_s.silent and _s.boot == 1))
            srv.site_answers = srv.site_up
            return srv

        probe_mid = make_stopped_silent()
        with mock.patch.object(Owner, "all", lambda *_: None):
            command(probe_mid)
        cut_mid = probe_mid.trace.index("save stopped") + 1
        s_mid = make_stopped_silent()
        s_mid.cut, s_mid.after = cut_mid, True
        with mock.patch.object(Owner, "all", lambda *_: None), self.assertRaises(Cut):
            command(s_mid)
        s_mid.cut = None
        self.assertEqual((s_mid.done.get("stopped"), s_mid.done.get("priorContainerRunning"), s_mid.done.get("privateBoot")), (True, False, []))

        def bring_container_back():
            if not s_mid.container_running:
                s_mid.container_running = True
                s_mid.running[WEB] = "web-1"
                s_mid.lock = "service"

        def recover_during_rewards():
            if s_mid.container_running and s_mid.silent:
                s_mid.silent = False
            return Server.check_rewards(s_mid)

        s_mid.check_live = bring_container_back
        s_mid.check_rewards = recover_during_rewards
        before_mid = len(s_mid.trace)
        self.assertEqual(command(s_mid, "--continue"), 1)
        self.assertIn("private_live_playback_unavailable", s_mid.said)
        self.assertNotIn("terminate " + WEB, s_mid.trace[before_mid:])
        self.assertFalse(s_mid.done.get("stopped"))
        self.assertFalse(s_mid.done.get("priorDown"))
        self.assertFalse(s_mid.armed)
        self.assertTrue(s_mid.site_up())
        self.ends(s_mid, 1)

    def test_down_site_live_give_up_and_waiting_orders(self):
        """On a proven-down site, waiting orders pass untouched and one named Live can be given up; on an up site nothing changes."""
        detail = {
            "id": "live-abc-123", "paid": True, "state": "live",
            "replayUntil": "2027-01-01T12:00:00.000Z", "storageFundingUntil": None, "paymentState": "spent",
        }

        # 1. Up site refuses --give-up-live and leaves the running site untouched.
        with mock.patch.object(host, "DOWN_WAIT", 0):
            s = Server()
            s.live, s.live_detail = "web2_live_paid_capture_active", detail
            self.assertEqual(command(s, give_up_live="live-abc-123"), 1)
            self.assertIn("give_up_live_requires_down_site", s.said)
            self.assertFalse(s.trace)
            self.assertTrue(s.site_up())

            # Up site without --give-up-live refuses with existing up-site words (no --give-up-live hint).
            s_up = Server()
            s_up.live, s_up.live_detail = "web2_live_paid_capture_active", detail
            self.assertEqual(command(s_up), 1)
            self.assertIn("Repeat the command when it has ended.", s_up.said)
            self.assertNotIn("--give-up-live", s_up.said)

            # 2. Down site without --give-up-live refuses with down-site words naming id, loss, replay expiry, unknown funding expiry, and what is kept.
            def down_server(live, live_detail=None, **kw):
                srv = Server(**kw)
                srv.running.pop(WEB)
                srv.lock = None
                srv.container_running = False
                srv.live = live
                srv.live_detail = live_detail
                return srv

            s_down = down_server("web2_live_paid_capture_active", detail)
            with mock.patch.object(Owner, "all", lambda *_: None):
                self.assertEqual(command(s_down), 1)
            err = json.loads(s_down.said.splitlines()[-1])
            self.assertEqual(err["error"], "live_work_unfinished")
            self.assertEqual(err["liveId"], "live-abc-123")
            self.assertEqual(err["replayUntil"], "2027-01-01T12:00:00.000Z")
            self.assertEqual(err["paymentState"], "spent")
            self.assertIn("--give-up-live live-abc-123", err["next"])
            self.assertIn("2027-01-01 12:00:00 UTC", err["next"])
            self.assertIn("not stored in the local database", err["next"])
            self.assertIn("Not lost:", err["next"])
            self.assertFalse(s_down.trace)

            # Wrong id still refuses with the real id.
            s_wrong = down_server("web2_live_paid_capture_active", detail)
            with mock.patch.object(Owner, "all", lambda *_: None):
                self.assertEqual(command(s_wrong, give_up_live="other-id"), 1)
            self.assertIn("live-abc-123", s_wrong.said)
            self.assertFalse(s_wrong.trace)

            # 3. Down site with exact --give-up-live prints warning naming what is lost/kept and completes upgrade.
            s_ok = down_server("web2_live_paid_capture_active", detail)
            with mock.patch.object(Owner, "all", lambda *_: None):
                self.assertEqual(command(s_ok, give_up_live="live-abc-123"), 0)
            self.assertIn("live_given_up", s_ok.said)
            self.assertIn("2027-01-01 12:00:00 UTC", s_ok.said)
            self.assertIn("not stored in the local database", s_ok.said)
            self.assertIn("Not lost:", s_ok.said)
            self.assertIn("--site-down-live", s_ok.last_upgrade_flags)
            self.assertIn("--give-up-live", s_ok.last_upgrade_flags)
            self.assertIn("live-abc-123", s_ok.last_upgrade_flags)
            self.assertIn("--give-up-live-nonce", s_ok.last_upgrade_flags)
            self.assertEqual(s_ok.boot, 2)

            # 4. Rollback survives --give-up-live and clears giveUpLive and giveUpLiveNonce for the next attempt.
            s_rb = down_server("web2_live_paid_capture_active", detail, fail_at="starting", always=True)
            with mock.patch.object(Owner, "all", lambda *_: None):
                self.assertEqual(command(s_rb, give_up_live="live-abc-123"), 4)
            self.assertEqual(s_rb.boot, 1)
            self.assertNotIn("giveUpLive", s_rb.done.get("candidate", {}))
            # Next attempt without --give-up-live must refuse again (does not reuse cleared giveUpLive).
            with mock.patch.object(Owner, "all", lambda *_: None):
                self.assertEqual(command(s_rb), 1)
            self.assertIn("live_work_unfinished", s_rb.said)
            self.assertNotIn("giveUpLive", s_rb.done)
            self.assertNotIn("giveUpLiveNonce", s_rb.done)

            # 5. Down site with waiting paid order or open quote passes without --give-up-live, and refuses --give-up-live.
            for waiting_code in ("web2_live_paid_purchase_outstanding", "web2_live_paid_quote_open"):
                s_wait = down_server(waiting_code)
                with mock.patch.object(Owner, "all", lambda *_: None):
                    self.assertEqual(command(s_wait), 0)
                self.assertIn("live_waiting_order_kept", s_wait.said)
                self.assertIn("--site-down-live", s_wait.last_upgrade_flags)
                self.assertNotIn("--give-up-live", s_wait.last_upgrade_flags)

                s_wait_gu = down_server(waiting_code)
                with mock.patch.object(Owner, "all", lambda *_: None):
                    self.assertEqual(command(s_wait_gu, give_up_live="live-abc-123"), 1)
                self.assertIn("give_up_live_not_needed", s_wait_gu.said)

            # 6. CLI argument parsing accepts --give-up-live once with safe id and rejects invalid or duplicate.
            folder, digest, flags, site, units = cli.arguments(["/srv/release", "0" * 64, "--give-up-live", "live-abc-123"])
            self.assertEqual(units.get("giveUpLive"), "live-abc-123")
            for bad in (["/srv/release", "0" * 64, "--give-up-live", "bad id"],
                        ["/srv/release", "0" * 64, "--give-up-live", "a", "--give-up-live", "b"]):
                with self.assertRaises(SystemExit), mock.patch("sys.stderr", io.StringIO()):
                    cli.arguments(bad)

    def test_give_up_live_requires_fresh_owner_approval_for_exact_live(self):
        """Option 4A: prepare.Copy.candidate binds giveUpLive + fresh nonce into the
        candidate policy (hashed into targetDigest), owner.Approved always opens a
        fresh page, and Switch refuses any mismatch before stop."""
        detail = {
            "id": "live-abc-123", "paid": True, "state": "live",
            "replayUntil": "2027-01-01T12:00:00.000Z", "storageFundingUntil": None, "paymentState": "spent",
        }
        # 1. Real prepare.Copy.candidate + owner.Approved: embeds giveUpLive with fresh
        #    approvalNonce into candidate.value (not page.json), drops stale owner, and
        #    always serves the approval page even if owner-approval.json already existed.
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            h = host.Host("site", "0" * 64)
            h.work = work
            h.facts = {
                "priorExpiresAt": int(time.time() * 1000) + 86_400_000,
                "nextGeneration": 2,
                "telegram": None,
            }
            h.save = lambda name, value: h.done.__setitem__(name, value)
            h.done.update(
                place={"root": "/srv/rel-2"},
                verify={"imageId": "sha256:" + "a" * 64},
                measure=[{"key": "application", "name": "pirate-web2-site-gen-2", "configurationDigest": "b" * 64}],
                window={"issuedAt": int(time.time() * 1000), "expiresAt": int(time.time() * 1000) + 86_400_000},
                first={"config": "/p.json", "configSha256": "1" * 64, "plan": "2" * 64, "requestSha256": "3" * 64, "reviewSha256": "4" * 64},
                owner={"file": str(work / "old-owner.json"), "page": str(work / "old-page.json"), "pageSha256": "5" * 64, "commitmentSha256": "6" * 64},
            )
            h.give_up_live = "live-abc-123"
            h.live_give_up = host.live_give_up_payload("web2_live_paid_capture_active", detail)
            self.assertIsNotNone(h.live_give_up)
            self.assertEqual(h.live_give_up["schema"], "pirate.web2-live-give-up/1")
            self.assertRegex(h.live_give_up["consequenceSha256"], r"^[0-9a-f]{64}$")

            approved = APPROVED(h, work)
            approved.named = lambda names: {}
            cand = approved.candidate({})
            gu_cand = cand.get("giveUpLive")
            self.assertIsInstance(gu_cand, dict)
            self.assertEqual(gu_cand["id"], "live-abc-123")
            self.assertEqual(gu_cand["consequenceSha256"], h.live_give_up["consequenceSha256"])
            self.assertRegex(gu_cand["approvalNonce"], r"^[0-9a-f]{64}$")
            self.assertEqual(cand["value"]["giveUpLive"], gu_cand)
            cand["keys"] = str(work / "keys")
            (work / "keys").mkdir()
            h.done["candidate"] = cand

            served, pages = [], {}
            h.put = lambda path, text: (pages.__setitem__(str(path), text), base.digest(text))[1]
            h.present = lambda *paths: list(paths)  # Pretend an old owner-approval.json already exists!
            def fake_page_tool(action, page, pin, **kw):
                cfg = json.loads(pages[page])
                if action == "serve":
                    served.append(cfg)
                    return subprocess.CompletedProcess([], 0, b"", b"")
                return subprocess.CompletedProcess([], 0, json.dumps({"commitment": {"generation": 2}}).encode(), b"")
            h.page_tool = fake_page_tool
            h.updates = updates.Updates(SYSTEM_ROOT)
            h.hold_updates = lambda: None
            approved.ports = lambda: [20001, 20002]
            approved.ssh = lambda: None
            approved.issue = lambda: {"bootstrapFile": "/b", "bindingPolicyFile": "/p"}
            approved.second = lambda: {"review": str(work)}
            approved.operation = lambda: {"file": "/op", "sha256": "7" * 64}
            approved.agent = lambda: {"old": "a1", "new": "a2"}
            approved.web = lambda: {"old": "w1", "new": "w2"}
            approved.rest()
            self.assertEqual(len(served), 1, "must open a fresh approval page even if owner/owner-approval.json existed")
            self.assertNotIn("giveUpLive", served[0], "Option 4A binds giveUpLive via targetDigest, not page.json")
            self.assertIn(gu_cand["approvalNonce"][:16], served[0]["directory"])

        # 2. Switch refuses a plain saved owner approval or one whose Live consequences changed before stop.
        with mock.patch.object(host, "DOWN_WAIT", 0):
            s = Server()
            s.running.pop(WEB)
            s.lock = None
            s.container_running = False
            s.live, s.live_detail = "web2_live_paid_capture_active", detail
            s.give_up_live = "live-abc-123"
            s.done.update(owner=True, plan=PLAN)  # Saved ordinary candidate/approval with no giveUpLive!
            out = io.StringIO()
            with (mock.patch.object(host, "Host", lambda *_: s), mock.patch.object(cli.signal, "signal"),
                  mock.patch("sys.stdout", out), mock.patch("sys.stderr", out)):
                with self.assertRaises(base.Stop) as caught:
                    switch.Switch(s, PLAN).run()
            self.assertEqual(caught.exception.reason, "owner_approval_needed_again")
            self.assertNotIn("terminate " + WEB, s.trace)

            # 3. Switch refuses if Live consequences changed since the owner approved.
            prep_detail = {**detail, "state": "preparing", "paymentState": "releasable"}
            prep_payload = host.live_give_up_payload("web2_live_paid_capture_active", prep_detail)
            s_changed = Server()
            s_changed.running.pop(WEB)
            s_changed.lock = None
            s_changed.container_running = False
            s_changed.live, s_changed.live_detail = "web2_live_paid_capture_active", detail  # Now live/spent!
            s_changed.give_up_live = "live-abc-123"
            s_changed.done["candidate"]["giveUpLive"] = {**prep_payload, "approvalNonce": "0" * 64}
            s_changed.done.update(owner=True, plan=PLAN)
            out2 = io.StringIO()
            with (mock.patch.object(host, "Host", lambda *_: s_changed), mock.patch.object(cli.signal, "signal"),
                  mock.patch("sys.stdout", out2), mock.patch("sys.stderr", out2)):
                with self.assertRaises(base.Stop) as caught2:
                    switch.Switch(s_changed, PLAN).run()
            self.assertEqual(caught2.exception.reason, "owner_approval_needed_again")
            self.assertNotIn("terminate " + WEB, s_changed.trace)

    def test_down_site_live_resume_after_stopped_rechecks_recovered_service(self):
        """Finding 2: interrupted after saving stopped=True on a down site with a Live
        exception, continuation when the site has recovered must health-check before
        terminate, never stop the healthy service, and refuse."""
        detail = {
            "id": "live-abc-123", "paid": True, "state": "live",
            "replayUntil": "2027-01-01T12:00:00.000Z", "storageFundingUntil": None, "paymentState": "spent",
        }
        with mock.patch.object(host, "DOWN_WAIT", 0):
            def make_active_silent():
                s = Server()
                s.silent = True
                s.health_checks = 0
                def check_up(_s=s):
                    _s.health_checks += 1
                    return WEB in _s.running and _s.lock == "service" and not (_s.silent and _s.boot == 1)
                s.site_up = check_up
                s.site_answers = check_up
                s.live, s.live_detail = "web2_live_paid_capture_active", detail
                return s

            probe = make_active_silent()
            with mock.patch.object(Owner, "all", lambda *_: None):
                self.assertEqual(command(probe, give_up_live="live-abc-123"), 0)
            cut_at = probe.trace.index("save stopped") + 1

            s = make_active_silent()
            s.cut, s.after = cut_at, True
            with mock.patch.object(Owner, "all", lambda *_: None), self.assertRaises(Cut):
                command(s, give_up_live="live-abc-123")
            s.cut = None
            self.assertTrue(s.done.get("stopped"))
            self.assertIn(WEB, s.running)

            # Site recovers while interrupted!
            s.silent = False
            before_checks, before_trace = s.health_checks, len(s.trace)
            code = command(s, "--continue")
            self.assertGreater(s.health_checks, before_checks, "continuation must recheck health before terminate")
            self.assertEqual(code, 1)
            self.assertNotIn("terminate " + WEB, s.trace[before_trace:])
            self.assertEqual(s.boot, 1)
            self.assertIn(WEB, s.running)
            self.assertFalse(s.done.get("stopped"))
            self.assertFalse(s.done.get("priorDown"))
            self.assertFalse(s.done.get("priorLiveDown"))

            # Also: waiting paid order on a down site (no --give-up-live), cut after saved stopped=True;
            # site recovers -> continuation refuses without terminating healthy web.
            def make_waiting_silent():
                srv = Server()
                srv.silent = True
                def check_up(_s=srv):
                    return WEB in _s.running and _s.lock == "service" and not (_s.silent and _s.boot == 1)
                srv.site_up = check_up
                srv.site_answers = check_up
                srv.live = "web2_live_paid_purchase_outstanding"
                return srv

            probe_w = make_waiting_silent()
            with mock.patch.object(Owner, "all", lambda *_: None):
                self.assertEqual(command(probe_w), 0)
            cut_w = probe_w.trace.index("save stopped") + 1
            s_w = make_waiting_silent()
            s_w.cut, s_w.after = cut_w, True
            with mock.patch.object(Owner, "all", lambda *_: None), self.assertRaises(Cut):
                command(s_w)
            s_w.cut = None
            s_w.silent = False
            before_w = len(s_w.trace)
            self.assertEqual(command(s_w, "--continue"), 1)
            self.assertIn("live_work_unfinished", s_w.said)
            self.assertNotIn("terminate " + WEB, s_w.trace[before_w:])
            self.assertEqual(s_w.boot, 1)
            self.assertFalse(s_w.done.get("stopped"))
            self.assertFalse(s_w.done.get("priorLiveDown"))

    def test_single_missed_health_check_never_admits_live_exception(self):
        """Finding 3: one missed health check at hold() must not establish priorLiveDown
        or admit a late paid order with zero seconds of outage confirmation."""
        s = Server()
        misses = [2]  # Transient missed health checks with zero seconds of outage confirmation!
        def flaky_up():
            if WEB not in s.running or s.lock != "service":
                return False
            if misses[0] > 0:
                misses[0] -= 1
                return False
            return True
        s.site_up = flaky_up
        s.late = "web2_live_paid_purchase_outstanding"
        now = [0.0]
        def fake_sleep(sec):
            now[0] += sec
        with (mock.patch.object(host.time, "monotonic", lambda: now[0]),
              mock.patch.object(host.time, "sleep", fake_sleep)):
            code = command(s)
        self.assertEqual(code, 1, f"one missed health check admitted a late paid order: {s.said}")
        self.assertIn("live_work_unfinished", s.said)
        self.assertEqual(s.boot, 1)
        self.assertIsNone(s.last_upgrade_flags)
        self.ends(s, 1)

        # site_down with real DOWN_WAIT=60 requires sustained outage and at least 2 failed probes.
        h = host.Host("site", "0" * 64)
        clock = [0.0]
        # One slow probe that takes 65s followed by a healthy answer must count as healthy.
        answers = iter([False, True])
        def slow_once():
            ans = next(answers)
            if not ans:
                clock[0] += 65.0
            return ans
        h.site_up = slow_once
        with (mock.patch.object(host.time, "monotonic", lambda: clock[0]),
              mock.patch.object(host.time, "sleep", lambda sec: clock.__setitem__(0, clock[0] + sec))):
            self.assertFalse(host.site_down(h))

    def test_down_site_live_words_report_real_replay_funding_and_payment_state(self):
        """Finding 4: report replay expiry (not storage expiry), disclose unknown paid
        storage funding expiry, and do not mark a releasable preparing start irreusable."""
        iso = "2027-01-01T12:00:00.000Z"
        prep_releasable = {
            "id": "live-prep-1", "paid": True, "state": "preparing",
            "replayUntil": iso, "storageFundingUntil": None, "paymentState": "releasable",
        }
        words_prep = host.down_live_words("web2_live_paid_capture_active", prep_releasable, False)
        self.assertNotIn("storage is paid until", words_prep)
        self.assertNotIn("cannot be reused", words_prep)
        self.assertIn("2027-01-01 12:00:00 UTC", words_prep)
        self.assertIn("not stored in the local database", words_prep)
        self.assertIn("release its payment for reuse", words_prep)

        prep_spent = {**prep_releasable, "paymentState": "spent"}
        words_prep_spent = host.down_live_words("web2_live_paid_capture_active", prep_spent, False)
        self.assertIn("cannot be reused", words_prep_spent)
        self.assertNotIn("storage is paid until", words_prep_spent)
        self.assertIn("not stored in the local database", words_prep_spent)

        live_spent = {
            "id": "live-run-1", "paid": True, "state": "live",
            "replayUntil": iso, "storageFundingUntil": None, "paymentState": "spent",
        }
        words_live = host.down_live_words("web2_live_paid_capture_active", live_spent, True)
        self.assertNotIn("storage is paid until", words_live)
        self.assertIn("cannot be reused", words_live)
        self.assertIn("2027-01-01 12:00:00 UTC", words_live)
        self.assertIn("not stored in the local database", words_live)

        replay_spent = {
            "id": "live-end-1", "paid": True, "state": "ended",
            "replayUntil": iso, "storageFundingUntil": None, "paymentState": "spent",
        }
        words_replay = host.down_live_words("web2_live_paid_replay_unsettled", replay_spent, False)
        self.assertNotIn("storage is paid until", words_replay)
        self.assertIn("cannot be reused", words_replay)
        self.assertIn("2027-01-01 12:00:00 UTC", words_replay)
        self.assertIn("not stored in the local database", words_replay)

        # Finding 5: unknown/null broadcast state must refuse safely without claiming ended or hinting --give-up-live.
        orphan = {
            "id": "orphan-1", "paid": True, "state": None,
            "replayUntil": None, "storageFundingUntil": None, "paymentState": "unknown", "activeUpload": True,
        }
        self.assertIsNone(host.live_give_up_payload("web2_live_paid_replay_unsettled", orphan))
        words_orphan = host.down_live_words("web2_live_paid_replay_unsettled", orphan, False)
        self.assertNotIn("ended", words_orphan.lower())
        self.assertNotIn("--give-up-live", words_orphan)

        free_live = {
            "id": "live-free-1", "paid": False, "state": "live",
            "replayUntil": iso, "storageFundingUntil": None, "paymentState": "none",
        }
        words_free = host.down_live_words("web2_live_capture_active", free_live, False)
        self.assertIn("no payment was made", words_free)
        self.assertIn("no paid storage was purchased", words_free)

    def test_resume_recheck_inactive_unit_single_probe_clears_outage_flags(self):
        """Finding 2: recheck_active_on_resume probes health once (never twice) so an
        inactive unit whose first probe answers up clears both priorDown and priorLiveDown."""
        s = Server()
        s.running.pop(WEB)
        s.done.update(stopped=True, priorActive=False, priorDown=True, priorLiveDown=True, giveUpLive="live-abc-123")
        answers = iter(["up", "down"])
        calls = [0]
        def probe_once():
            calls[0] += 1
            return next(answers)
        s.live_probe = probe_once
        sw = switch.Switch(s, PLAN)
        sw.recheck_active_on_resume()
        self.assertEqual(calls[0], 1, "recheck_active_on_resume must probe health once")
        self.assertFalse(s.done.get("priorDown"))
        self.assertFalse(s.done.get("priorLiveDown"))
        self.assertNotIn("giveUpLive", s.done)
        self.assertNotIn("giveUpLiveNonce", s.done)

        # Unclear probe on resume clears priorLiveDown, giveUpLive, and giveUpLiveNonce immediately.
        s2 = Server()
        s2.running.pop(WEB)
        s2.done.update(stopped=True, priorActive=False, priorDown=True, priorLiveDown=True,
                       giveUpLive="live-abc-123", giveUpLiveNonce="0" * 64)
        s2.live_probe = lambda: "unclear"
        switch.Switch(s2, PLAN).recheck_active_on_resume()
        self.assertFalse(s2.done.get("priorLiveDown"))
        self.assertNotIn("giveUpLive", s2.done)
        self.assertNotIn("giveUpLiveNonce", s2.done)

    def test_live_probe_distinguishes_down_from_unclear_and_refuses_unclear(self):
        """Finding 3: only connection refused or stopped unit with no listener counts as
        down; TLS/cert errors, non-200 HTTP, bad JSON, unhealthy /health, and timeouts
        count as unclear and refuse the Live exception without stopping anything."""
        # 1. Unused loopback port -> no_connection.
        with socket.socket() as unused:
            unused.bind(("127.0.0.1", 0))
            closed_port = unused.getsockname()[1]
        self.assertEqual(host.live_probe_at(f"https://127.0.0.1:{closed_port}", "127.0.0.1"), "no_connection")

        # 2. TCP server accepting and closing/sending non-TLS bytes -> unclear (TLS error).
        def serve_once(handler):
            srv = socket.socket()
            srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            srv.bind(("127.0.0.1", 0))
            srv.listen(1)
            port = srv.getsockname()[1]
            t = threading.Thread(target=handler, args=(srv,), daemon=True)
            t.start()
            return srv, port, t

        def bad_tls(srv):
            try:
                conn, _ = srv.accept()
                conn.sendall(b"HTTP/1.1 500 Internal Server Error\r\n\r\n")
                conn.close()
            finally:
                srv.close()

        _, tls_port, t1 = serve_once(bad_tls)
        self.assertEqual(host.live_probe_at(f"https://127.0.0.1:{tls_port}", "127.0.0.1"), "unclear")
        t1.join(timeout=5)

        # 3. Accepted TCP that stalls past timeout -> unclear (not down!).
        release_stall = threading.Event()
        def stall_server(srv):
            try:
                conn, _ = srv.accept()
                release_stall.wait(timeout=5)
                conn.close()
            finally:
                srv.close()

        _, stall_port, t2 = serve_once(stall_server)
        real_create = socket.create_connection
        try:
            with mock.patch.object(socket, "create_connection", lambda addr, timeout=15: real_create(addr, timeout=0.2)):
                self.assertEqual(host.live_probe_at(f"https://127.0.0.1:{stall_port}", "127.0.0.1"), "unclear")
        finally:
            release_stall.set()
            t2.join(timeout=5)

        # 4. Real HTTPS TLS server: untrusted cert -> unclear; trusted primary cert with HTTP 500,
        #    bad JSON, signIn!=available -> unclear; healthy 200 -> up.
        with tempfile.TemporaryDirectory() as tmp:
            cert_path, key_path = Path(tmp, "cert.pem"), Path(tmp, "key.pem")
            subprocess.run([
                "openssl", "req", "-x509", "-newkey", "rsa:2048", "-keyout", str(key_path), "-out", str(cert_path),
                "-days", "1", "-nodes", "-subj", "/CN=probe.test",
                "-addext", "subjectAltName=DNS:probe.test",
            ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            cert_pem = cert_path.read_text()
            cert_sha = base.sha256(cert_path)
            primary_facts = {
                "names": {"primary": {"name": "probe.test", "tlsCertSha256": cert_sha}},
                "primaryCertificate": cert_pem,
            }
            ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ctx.load_cert_chain(str(cert_path), str(key_path))

            def run_https(response_bytes, primary=primary_facts):
                def handler(srv):
                    try:
                        conn, _ = srv.accept()
                        try:
                            with ctx.wrap_socket(conn, server_side=True) as tls_conn:
                                tls_conn.recv(4096)
                                tls_conn.sendall(response_bytes)
                        except OSError:
                            pass
                        finally:
                            conn.close()
                    finally:
                        srv.close()
                _, port, thread = serve_once(handler)
                result = host.live_probe_at(f"https://probe.test:{port}", "127.0.0.1", primary)
                thread.join(timeout=5)
                return result

            ok_body = json.dumps({"schema": "pirate.community-application/1", "infrastructure": "provisioned", "signIn": "available"}).encode()
            bad_sign_in = json.dumps({"schema": "pirate.community-application/1", "infrastructure": "provisioned", "signIn": "unavailable"}).encode()
            # Untrusted self-signed cert (primary=None) -> unclear.
            self.assertEqual(run_https(b"HTTP/1.1 200 OK\r\nContent-Length: " + str(len(ok_body)).encode() + b"\r\n\r\n" + ok_body, primary=None), "unclear")
            # Trusted cert, HTTP 500 -> unclear.
            self.assertEqual(run_https(b"HTTP/1.1 500 Error\r\nContent-Length: 0\r\n\r\n"), "unclear")
            # Trusted cert, malformed JSON -> unclear.
            self.assertEqual(run_https(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n{{{"), "unclear")
            # Trusted cert, signIn != available -> unclear.
            self.assertEqual(run_https(b"HTTP/1.1 200 OK\r\nContent-Length: " + str(len(bad_sign_in)).encode() + b"\r\n\r\n" + bad_sign_in), "unclear")
            # Trusted cert, healthy 200 -> up.
            self.assertEqual(run_https(b"HTTP/1.1 200 OK\r\nContent-Length: " + str(len(ok_body)).encode() + b"\r\n\r\n" + ok_body), "up")

        # 5. Host.live_probe with stopped unit + free port -> down.
        h = host.Host("site", "0" * 64)
        h.facts = {"origin": f"https://127.0.0.1:{closed_port}"}
        h.show = lambda unit, prop, seconds=None: "inactive" if prop == "ActiveState" else "loaded"
        self.assertEqual(h.live_probe(), "down")

        # 6. Host.check_live / command with unclear live_probe immediately refuses without stopping anything.
        detail = {
            "id": "live-abc-123", "paid": True, "state": "live",
            "replayUntil": "2027-01-01T12:00:00.000Z", "storageFundingUntil": None, "paymentState": "spent",
        }
        with mock.patch.object(host, "DOWN_WAIT", 0):
            s_unclear_gu = Server()
            s_unclear_gu.live, s_unclear_gu.live_detail = "web2_live_paid_capture_active", detail
            s_unclear_gu.live_probe_override = "unclear"
            with mock.patch.object(Owner, "all", lambda *_: None):
                self.assertEqual(command(s_unclear_gu, give_up_live="live-abc-123"), 1)
            self.assertIn("live_work_site_state_unclear", s_unclear_gu.said)
            self.assertFalse(s_unclear_gu.trace)

            s_unclear_wait = Server()
            s_unclear_wait.live = "web2_live_paid_purchase_outstanding"
            s_unclear_wait.live_probe_override = "unclear"
            with mock.patch.object(Owner, "all", lambda *_: None):
                self.assertEqual(command(s_unclear_wait), 1)
            self.assertIn("live_work_site_state_unclear", s_unclear_wait.said)
            self.assertFalse(s_unclear_wait.trace)

    def test_approval_expired_before_stop_reopens_without_terminating(self):
        """Approval expiry recheck directly before terminate(web) must reopen and refuse
        last_moment_to_begin_passed without stopping the web service."""
        s = Server()
        s.container_running = False
        s.done.update(owner=True, plan=PLAN)
        # During hold(), container returns -> check_rewards() runs and approval expires right then!
        real_drawing = s.drawing_container_running
        checks = [0]
        def returning_container():
            checks[0] += 1
            return checks[0] >= 2
        s.drawing_container_running = returning_container
        def expire_during_rewards():
            if s.done.get("stopped"):
                s.expired = True
        s.check_rewards = expire_during_rewards
        s.check_live = lambda: None
        out = io.StringIO()
        s.hold_updates()
        try:
            with (mock.patch.object(host, "Host", lambda *_: s), mock.patch.object(cli.signal, "signal"),
                  mock.patch("sys.stdout", out), mock.patch("sys.stderr", out)):
                with self.assertRaises(base.Stop) as caught:
                    switch.Switch(s, PLAN).run()
        finally:
            s.updates.release()
        self.assertEqual(caught.exception.reason, "last_moment_to_begin_passed")
        self.assertEqual(caught.exception.status, 1)
        self.assertNotIn("terminate " + WEB, s.trace)
        self.assertFalse(s.done.get("stopped"))
        self.assertNotIn("giveUpLive", s.done)
        self.assertNotIn("giveUpLiveNonce", s.done)

    def test_interruption_clearing_outage_flags_never_preserves_stale_live_down(self):
        """Point 1: priorDown and priorLiveDown must clear in one atomic write so an
        interruption at that write can never leave priorLiveDown=True after a healthy answer."""
        detail = {
            "id": "live-abc-123", "paid": True, "state": "live",
            "replayUntil": "2027-01-01T12:00:00.000Z", "storageFundingUntil": None, "paymentState": "spent",
        }
        payload = host.live_give_up_payload("web2_live_paid_capture_active", detail)
        cand_live = {**payload, "approvalNonce": "0" * 64}

        # 1. Cut immediately after the first save in recheck_active_on_resume() when probe == "up".
        s = Server(cut=1, after=True)
        s.running.pop(WEB)
        s.lock = None
        s.live, s.live_detail = "web2_live_paid_capture_active", detail
        s.done["candidate"]["giveUpLive"] = cand_live
        s.done.update(stopped=True, priorActive=False, priorDown=True, priorLiveDown=True,
                      giveUpLive="live-abc-123", giveUpLiveNonce="0" * 64, owner=True, plan=PLAN)
        s.live_probe = lambda: "up"
        with self.assertRaises(Cut):
            switch.Switch(s, PLAN).recheck_active_on_resume()
        s.cut = None
        self.assertFalse(s.done.get("priorDown"), "first save must have cleared priorDown")
        self.assertFalse(s.done.get("priorLiveDown"), "priorLiveDown must clear in the same atomic write")
        self.assertNotIn("giveUpLive", s.done)
        self.assertNotIn("giveUpLiveNonce", s.done)
        # Next continuation with inactive unit and a single failed probe must not reuse the old minute of downtime.
        s.live_probe = lambda: "down"
        with self.assertRaises(base.Stop) as caught:
            s.check_live()
        self.assertEqual(caught.exception.reason, "give_up_live_requires_down_site")

        # 2. Cut immediately after the first save in hold() when probe == "up" on a Live exception.
        s2 = Server(cut=1, after=True)
        s2.running.pop(WEB)
        s2.lock = None
        s2.done["candidate"]["giveUpLive"] = cand_live
        s2.done.update(stopped=True, priorActive=False, priorDown=True, priorLiveDown=True,
                       giveUpLive="live-abc-123", giveUpLiveNonce="0" * 64, owner=True, plan=PLAN)
        s2.live_probe = lambda: "up"
        with self.assertRaises(Cut):
            switch.Switch(s2, PLAN).hold()
        self.assertFalse(s2.done.get("priorDown"))
        self.assertFalse(s2.done.get("priorLiveDown"), "hold() must clear priorDown and priorLiveDown in one atomic write")
        self.assertNotIn("giveUpLive", s2.done)
        self.assertNotIn("giveUpLiveNonce", s2.done)

    def test_approval_expired_during_final_probe_reopens_on_every_path(self):
        """Point 2: approval expiry must be checked after the last network probe,
        directly before terminate(web), on ordinary, Live-down, and continuation paths."""
        detail = {
            "id": "live-abc-123", "paid": True, "state": "live",
            "replayUntil": "2027-01-01T12:00:00.000Z", "storageFundingUntil": None, "paymentState": "spent",
        }
        payload = host.live_give_up_payload("web2_live_paid_capture_active", detail)
        cand_live = {**payload, "approvalNonce": "0" * 64}

        def run_switch(srv):
            out = io.StringIO()
            srv.hold_updates()
            try:
                with (mock.patch.object(host, "Host", lambda *_: srv), mock.patch.object(cli.signal, "signal"),
                      mock.patch("sys.stdout", out), mock.patch("sys.stderr", out)):
                    with self.assertRaises(base.Stop) as caught:
                        switch.Switch(srv, PLAN).run()
                    return caught.exception
            finally:
                srv.updates.release()

        # 1. Ordinary up-site upgrade: approval expires during hold()'s final site_up() probe.
        s_plain = Server()
        s_plain.done.update(owner=True, plan=PLAN)
        s_plain.check_rewards = lambda: None
        s_plain.check_live = lambda: None
        real_up_plain = s_plain.site_up
        def expire_on_hold_probe_plain():
            if s_plain.done.get("stopped"):
                s_plain.expired = True
            return real_up_plain()
        s_plain.site_up = expire_on_hold_probe_plain
        err1 = run_switch(s_plain)
        self.assertEqual(err1.reason, "last_moment_to_begin_passed")
        self.assertEqual(err1.status, 1)
        self.assertNotIn("terminate " + WEB, s_plain.trace)
        self.assertFalse(s_plain.done.get("stopped"))

        # 2. Down-site Live exception: approval expires during hold()'s final live_probe().
        with mock.patch.object(host, "DOWN_WAIT", 0):
            s_live = Server()
            s_live.live, s_live.live_detail = "web2_live_paid_capture_active", detail
            s_live.give_up_live = "live-abc-123"
            s_live.done["candidate"]["giveUpLive"] = cand_live
            s_live.done.update(owner=True, plan=PLAN)
            s_live.check_rewards = lambda: None
            def expire_on_final_live_probe():
                if s_live.done.get("stopped"):
                    s_live.expired = True
                return "down"
            s_live.live_probe = expire_on_final_live_probe
            s_live.site_up = lambda: False
            err2 = run_switch(s_live)
            self.assertEqual(err2.reason, "last_moment_to_begin_passed")
            self.assertEqual(err2.status, 1)
            self.assertNotIn("terminate " + WEB, s_live.trace)
            self.assertFalse(s_live.done.get("stopped"))

        # 3. Continuation path (stopped=True already saved): approval expires during hold()'s final probe.
        s_cont = Server()
        s_cont.done.update(stopped=True, owner=True, plan=PLAN)
        s_cont.check_rewards = lambda: None
        s_cont.check_live = lambda: None
        real_up_cont = s_cont.site_up
        probes = [0]
        def expire_on_second_probe_cont():
            probes[0] += 1
            if probes[0] >= 2:  # Call 1 is recheck_active_on_resume(); Call 2 is hold()'s final probe.
                s_cont.expired = True
            return real_up_cont()
        s_cont.site_up = expire_on_second_probe_cont
        err3 = run_switch(s_cont)
        self.assertEqual(err3.reason, "last_moment_to_begin_passed")
        self.assertEqual(err3.status, 1)
        self.assertNotIn("terminate " + WEB, s_cont.trace)
        self.assertFalse(s_cont.done.get("stopped"))

    def test_ended_before_stop_drops_give_up_live_and_refuses_continue_without_begun_work(self):
        """Point 3: an ended or reopened --give-up-live attempt drops candidate/owner/plan,
        --continue --give-up-live without begun work is refused to start anew, and a true
        continuation after a cut mid-stop still works."""
        detail = {
            "id": "live-abc-123", "paid": True, "state": "live",
            "replayUntil": "2027-01-01T12:00:00.000Z", "storageFundingUntil": None, "paymentState": "spent",
        }
        payload = host.live_give_up_payload("web2_live_paid_capture_active", detail)
        cand_live = {**payload, "approvalNonce": "0" * 64}

        # 1. Ended in check_approval (before stop): drops candidate/owner/plan with giveUpLive.
        with mock.patch.object(host, "DOWN_WAIT", 0):
            s_chk = Server()
            s_chk.running.pop(WEB)
            s_chk.lock = None
            s_chk.container_running = False
            s_chk.live, s_chk.live_detail = "web2_live_paid_capture_active", detail
            s_chk.give_up_live = "live-abc-123"
            s_chk.done["candidate"]["giveUpLive"] = cand_live
            s_chk.done.update(owner=True, plan=PLAN)
            s_chk.expired = True
            out = io.StringIO()
            s_chk.hold_updates()
            try:
                with (mock.patch.object(host, "Host", lambda *_: s_chk), mock.patch.object(cli.signal, "signal"),
                      mock.patch("sys.stdout", out), mock.patch("sys.stderr", out)):
                    with self.assertRaises(base.Stop) as caught:
                        switch.Switch(s_chk, PLAN).run()
            finally:
                s_chk.updates.release()
            self.assertEqual(caught.exception.reason, "last_moment_to_begin_passed")
            self.assertNotIn("candidate", s_chk.done)
            self.assertNotIn("owner", s_chk.done)
            self.assertNotIn("plan", s_chk.done)

            # 2. Reopened in hold() before terminate(web): drops candidate/owner/plan with giveUpLive.
            s_reopen = Server()
            s_reopen.live, s_reopen.live_detail = "web2_live_paid_capture_active", detail
            s_reopen.give_up_live = "live-abc-123"
            s_reopen.done["candidate"]["giveUpLive"] = cand_live
            s_reopen.done.update(owner=True, plan=PLAN)
            s_reopen.check_rewards = lambda: None
            def expire_on_hold_probe():
                if s_reopen.done.get("stopped"):
                    s_reopen.expired = True
                return "down"
            s_reopen.live_probe = expire_on_hold_probe
            s_reopen.site_up = lambda: False
            out2 = io.StringIO()
            s_reopen.hold_updates()
            try:
                with (mock.patch.object(host, "Host", lambda *_: s_reopen), mock.patch.object(cli.signal, "signal"),
                      mock.patch("sys.stdout", out2), mock.patch("sys.stderr", out2)):
                    with self.assertRaises(base.Stop) as caught2:
                        switch.Switch(s_reopen, PLAN).run()
            finally:
                s_reopen.updates.release()
            self.assertEqual(caught2.exception.reason, "last_moment_to_begin_passed")
            self.assertNotIn("candidate", s_reopen.done)
            self.assertNotIn("owner", s_reopen.done)
            self.assertNotIn("plan", s_reopen.done)

            # 3. --continue --give-up-live without begun work is refused and drops leftover giveUpLive.
            s_cont_refuse = Server()
            s_cont_refuse.running.pop(WEB)
            s_cont_refuse.lock = None
            s_cont_refuse.container_running = False
            s_cont_refuse.live, s_cont_refuse.live_detail = "web2_live_paid_capture_active", detail
            s_cont_refuse.done["candidate"]["giveUpLive"] = cand_live
            s_cont_refuse.done.update(owner=True, plan=PLAN)  # stage=ready, stopped not set -> not begun!
            self.assertEqual(command(s_cont_refuse, "--continue", give_up_live="live-abc-123"), 1)
            self.assertIn("give_up_live_needs_fresh_attempt", s_cont_refuse.said)
            self.assertIn("without --continue", s_cont_refuse.said)
            self.assertNotIn("candidate", s_cont_refuse.done)
            self.assertNotIn("owner", s_cont_refuse.done)
            self.assertNotIn("plan", s_cont_refuse.done)
            self.assertEqual(s_cont_refuse.boot, 1)

            # 4. True continuation after a cut mid-stop (stopped=True) still completes cleanly.
            def make_down_for_cut():
                srv = Server()
                srv.silent = True
                def up(_s=srv):
                    return WEB in _s.running and _s.lock == "service" and not (_s.silent and _s.boot == 1)
                srv.site_up = up
                srv.site_answers = up
                srv.live, srv.live_detail = "web2_live_paid_capture_active", detail
                return srv
            probe = make_down_for_cut()
            with mock.patch.object(Owner, "all", lambda *_: None):
                self.assertEqual(command(probe, give_up_live="live-abc-123"), 0)
            cut_at = probe.trace.index("save stopped") + 1
            s_true = make_down_for_cut()
            s_true.cut, s_true.after = cut_at, True
            with mock.patch.object(Owner, "all", lambda *_: None), self.assertRaises(Cut):
                command(s_true, give_up_live="live-abc-123")
            s_true.cut = None
            self.assertTrue(s_true.done.get("stopped"))
            self.assertEqual(command(s_true, "--continue"), 0)
            self.assertEqual(s_true.boot, 2)

    def test_live_probe_active_unit_with_bound_listener_is_unclear_when_remote_refuses(self):
        """Point 4: an active unit with a bound listener on the site's port must return
        unclear (never down) when the public address refuses connection."""
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            busy_port = listener.getsockname()[1]
            h = host.Host("site", "0" * 64)
            h.facts = {"origin": f"https://site.example.test:{busy_port}"}
            h.show = lambda unit, prop, seconds=None: "active" if prop == "ActiveState" else "loaded"
            with mock.patch.object(host, "live_probe_at", return_value="no_connection"):
                self.assertEqual(h.live_probe(), "unclear")
        # Once the unit is inactive and nothing listens on that port, it counts as down.
        h_down = host.Host("site", "0" * 64)
        h_down.facts = {"origin": f"https://site.example.test:{busy_port}"}
        h_down.show = lambda unit, prop, seconds=None: "inactive" if prop == "ActiveState" else "loaded"
        with mock.patch.object(host, "live_probe_at", return_value="no_connection"):
            self.assertEqual(h_down.live_probe(), "down")

    def test_cut_after_every_save_on_live_down_path_never_reuses_stale_evidence(self):
        """One-rule invariant: cutting after every effect on the Live-down path (and
        during reopen() after check_live() observes up/unclear) never leaves a partial
        stop/Live-exception record and never lets a subsequent ordinary upgrade or
        --continue enter the Live exception with stale evidence, while genuine
        continuation mid-stop still completes."""
        detail = {
            "id": "live-abc-123", "paid": True, "state": "live",
            "replayUntil": "2027-01-01T12:00:00.000Z", "storageFundingUntil": None, "paymentState": "spent",
        }
        payload = host.live_give_up_payload("web2_live_paid_capture_active", detail)
        cand_live = {**payload, "approvalNonce": "0" * 64}

        def make_down():
            srv = Server()
            srv.silent = True
            def up(_s=srv):
                return WEB in _s.running and _s.lock == "service" and not (_s.silent and _s.boot == 1)
            srv.site_up = up
            srv.site_answers = up
            srv.live, srv.live_detail = "web2_live_paid_capture_active", detail
            return srv

        with mock.patch.object(host, "DOWN_WAIT", 0):
            probe = make_down()
            with mock.patch.object(Owner, "all", lambda *_: None):
                self.assertEqual(command(probe, give_up_live="live-abc-123"), 0)
            # After a finished upgrade, all outage/Live-exception fields and stopped are cleared.
            for key in (*host.OUTAGE_FIELDS, "stopped"):
                self.assertNotIn(key, probe.done)
            stop_idx = probe.trace.index("save stopped") + 1
            held_idx = probe.trace.index("save held")

            # Part A: cut after EVERY effect from 1 up to just before "save held".
            for cut_at in range(1, held_idx + 1):
                with self.subTest(cut_at=cut_at, effect=probe.trace[cut_at - 1]):
                    # 1. Atomic record invariant right after the cut.
                    s_inv = make_down()
                    s_inv.cut, s_inv.after = cut_at, True
                    with mock.patch.object(Owner, "all", lambda *_: None), self.assertRaises(Cut):
                        command(s_inv, give_up_live="live-abc-123")
                    self.assertEqual("giveUpLive" in s_inv.done, "giveUpLiveNonce" in s_inv.done)
                    if cut_at < stop_idx:
                        for key in (*host.OUTAGE_FIELDS, "stopped"):
                            self.assertNotIn(key, s_inv.done)
                    else:
                        self.assertIs(s_inv.done.get("stopped"), True)
                        self.assertIs(s_inv.done.get("priorDown"), True)
                        self.assertIs(s_inv.done.get("priorLiveDown"), True)
                        self.assertEqual(s_inv.done.get("giveUpLive"), "live-abc-123")
                        self.assertEqual(s_inv.done.get("giveUpLiveNonce"), "0" * 64)

                    # 2. Site recovers, then an ordinary upgrade (no --give-up-live) runs:
                    #    never enters the Live exception, clears stale fields, and refuses.
                    s_ord = make_down()
                    s_ord.cut, s_ord.after = cut_at, True
                    with mock.patch.object(Owner, "all", lambda *_: None), self.assertRaises(Cut):
                        command(s_ord, give_up_live="live-abc-123")
                    s_ord.cut = None
                    s_ord.silent = False
                    s_ord.running[WEB] = "web-1"
                    s_ord.lock = "service"
                    self.assertEqual(command(s_ord), 1)
                    self.assertEqual(s_ord.boot, 1)
                    self.assertIsNone(s_ord.last_upgrade_flags)
                    self.assertFalse(s_ord.done.get("stopped"))
                    for key in host.OUTAGE_FIELDS:
                        self.assertNotIn(key, s_ord.done)
                    self.assertNotIn("giveUpLive", s_ord.done.get("candidate") or {})

                    # 3. Site recovers, then --continue runs: never enters the Live exception.
                    s_cont = make_down()
                    s_cont.cut, s_cont.after = cut_at, True
                    with mock.patch.object(Owner, "all", lambda *_: None), self.assertRaises(Cut):
                        command(s_cont, give_up_live="live-abc-123")
                    s_cont.cut = None
                    s_cont.silent = False
                    s_cont.running[WEB] = "web-1"
                    s_cont.lock = "service"
                    self.assertEqual(command(s_cont, "--continue"), 1)
                    self.assertEqual(s_cont.boot, 1)
                    self.assertIsNone(s_cont.last_upgrade_flags)
                    self.assertFalse(s_cont.done.get("stopped"))
                    for key in host.OUTAGE_FIELDS:
                        self.assertNotIn(key, s_cont.done)
                    self.assertNotIn("giveUpLive", s_cont.done.get("candidate") or {})

                    # 4. Genuine continuation when site stays down after a mid-stop cut still completes.
                    if cut_at >= stop_idx:
                        s_go = make_down()
                        s_go.cut, s_go.after = cut_at, True
                        with mock.patch.object(Owner, "all", lambda *_: None), self.assertRaises(Cut):
                            command(s_go, give_up_live="live-abc-123")
                        s_go.cut = None
                        self.assertEqual(command(s_go, "--continue"), 0)
                        self.assertEqual(s_go.boot, 2)
                        self.assertIn("--give-up-live", s_go.last_upgrade_flags)
                        for key in (*host.OUTAGE_FIELDS, "stopped"):
                            self.assertNotIn(key, s_go.done)

            # Part B: cut inside reopen() right after host.check_live() sees "up" or "unclear":
            # the outage/Live-exception record is ALREADY cleared before reopen() runs, so a next
            # --continue with a single failed probe never reuses the old minute of downtime.
            for mode in ("give_up", "waiting"):
                for answer in ("up", "unclear"):
                    with self.subTest(reopen_cut_mode=mode, check_live_answer=answer):
                        s_rc = Server(cut=2, after=True)
                        s_rc.armed = True
                        s_rc.running.pop(WEB)
                        s_rc.lock = None
                        s_rc.container_running = False
                        if mode == "give_up":
                            s_rc.live, s_rc.live_detail = "web2_live_paid_capture_active", detail
                            s_rc.done["candidate"]["giveUpLive"] = cand_live
                            s_rc.done.update(stopped=True, priorActive=False, priorDown=True,
                                             priorLiveDown=True, giveUpLive="live-abc-123", giveUpLiveNonce="0" * 64,
                                             owner=True, plan=PLAN)
                        else:
                            s_rc.live = "web2_live_paid_purchase_outstanding"
                            s_rc.done.update(stopped=True, priorActive=False, priorDown=True,
                                             priorLiveDown=True, owner=True, plan=PLAN)
                        probes = iter(["down", answer])
                        s_rc.live_probe = lambda: next(probes, answer)
                        with self.assertRaises(Cut):
                            command(s_rc, "--continue")
                        # Cut fired during reopen() while stopped=True is still on disk.
                        self.assertIs(s_rc.done.get("stopped"), True)
                        for key in host.LIVE_EXCEPTION_FIELDS:
                            self.assertNotIn(key, s_rc.done)
                        if answer == "up":
                            self.assertNotIn("priorDown", s_rc.done)
                        # Next --continue with a single failed probe (and site_answers() really False)
                        # must NEVER enter the Live exception; on "up" (priorDown cleared) it stays at
                        # exit 5 and armed until the old site answers again.
                        s_rc.cut = None
                        s_rc.live_probe = lambda: "down"
                        self.assertFalse(s_rc.site_answers())
                        rc = command(s_rc, "--continue")
                        self.assertEqual(s_rc.boot, 1)
                        self.assertIsNone(s_rc.last_upgrade_flags)
                        if answer == "up":
                            self.assertEqual(rc, 5)
                            self.assertIn("old_site_does_not_answer", s_rc.said)
                            self.assertIs(s_rc.done.get("stopped"), True)
                            self.assertTrue(s_rc.armed)
                            s_rc.running[WEB] = "web-1"
                            s_rc.lock = "service"
                            self.assertEqual(command(s_rc, "--continue"), 1)
                        else:
                            self.assertEqual(rc, 1)
                        self.assertFalse(s_rc.done.get("stopped"))
                        self.assertNotIn("giveUpLive", s_rc.done.get("candidate") or {})

            # Part C: stale pre-stop fields without stopped=True are cleared on ordinary upgrade start.
            s_stale = Server()
            s_stale.live, s_stale.live_detail = "web2_live_paid_capture_active", detail
            s_stale.done.update(priorDown=True, priorLiveDown=True,
                                giveUpLive="live-abc-123", giveUpLiveNonce="0" * 64)
            self.assertEqual(command(s_stale), 1)
            self.assertIn("live_work_unfinished", s_stale.said)
            self.assertEqual(s_stale.boot, 1)
            self.assertIsNone(s_stale.last_upgrade_flags)
            for key in host.OUTAGE_FIELDS:
                self.assertNotIn(key, s_stale.done)

    def test_live_probe_listener_appearing_during_remote_probe_returns_unclear(self):
        """Point 3: if a listener appears on the site's port during the remote probe,
        live_probe() rechecks port_free(port) after live_probe_at(origin) and returns
        unclear instead of down."""
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe_sock:
            probe_sock.bind(("127.0.0.1", 0))
            port = probe_sock.getsockname()[1]
        h = host.Host("site", "0" * 64)
        h.facts = {"origin": f"https://site.example.test:{port}"}
        h.show = lambda unit, prop, seconds=None: "active" if prop == "ActiveState" else "loaded"
        listener = None
        def appear_during_remote(origin, address=None, primary=None):
            nonlocal listener
            if address is None:
                listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                listener.bind(("127.0.0.1", port))
                listener.listen(1)
            return "no_connection"
        try:
            with mock.patch.object(host, "live_probe_at", side_effect=appear_during_remote):
                self.assertEqual(h.live_probe(), "unclear")
        finally:
            if listener is not None:
                listener.close()

    def test_hns_local_writer_resume_uses_three_state_probe_and_clears_before_reopen(self):
        """After a cut behind switch.py:233 on a Handshake site with a local writer,
        check_writer() -> private_proofs() -> site_down() must use the three-state
        probe while a Live-exception record exists, clearing the record at once and
        refusing on both an error (`unclear`) and a healthy (`up`) answer — including
        when a second cut fires before reopen() ends, when site_answers() is really
        False after the disappearance (for both inactive and active-silent old units),
        leaving both a fresh attempt and another release unblocked, while an ordinary
        healthy upgrade whose old site does not come back still refuses with
        old_site_does_not_answer."""
        detail = {
            "id": "live-abc-123", "paid": True, "state": "live",
            "replayUntil": "2027-01-01T12:00:00.000Z", "storageFundingUntil": None, "paymentState": "spent",
        }
        payload = host.live_give_up_payload("web2_live_paid_capture_active", detail)
        cand_live = {**payload, "approvalNonce": "0" * 64}
        writer_files = {name: "c" * 64 for name in host.WRITER_FILES}
        writer_public = {"sites": ["inst-1"], "writerHost": "writer.test", "gatewayHost": "gw.test"}
        writer_sha = base.canonical_digest(writer_public)

        with tempfile.TemporaryDirectory() as tmp:
            etc_dir = Path(tmp) / "etc"
            etc_dir.mkdir()
            (etc_dir / "sites.json").write_text(json.dumps(writer_public["sites"]))
            (etc_dir / "public.json").write_text(json.dumps(writer_public))
            system_dir = Path(tmp) / "systemd"
            system_dir.mkdir()
            (system_dir / WEB).write_text(
                "[Service]\nExecStart=/srv/prior/toolchain/node /srv/prior/source/deploy/linux/web2-service-boot.ts /srv/service.json\n"
            )
            records_dir = Path(tmp) / "records"
            setup_dir = Path(tmp) / "setup"
            for folder in (records_dir, records_dir / "site", records_dir / "site" / ("0" * 16), setup_dir, setup_dir / "site"):
                folder.mkdir(mode=0o700)
                folder.chmod(0o700)

            def check_other_release_open(saved_done, expect_blocked):
                (records_dir / "site" / ("0" * 16) / "steps.json").write_text(json.dumps(saved_done))
                with (mock.patch.object(machine, "RECORDS", records_dir),
                      mock.patch.object(machine, "SETUP", setup_dir),
                      mock.patch.object(machine, "give", lambda *_: None)):
                    other = host.Host("site", "1" * 64)
                    other.folder = lambda *_: None
                    try:
                        if expect_blocked:
                            with self.assertRaises(base.Stop) as caught:
                                other.open()
                            self.assertEqual(caught.exception.reason, "another_upgrade_is_unfinished")
                        else:
                            other.open()
                    finally:
                        other.unlock()

            class ServiceCheckOwner(Owner):
                def all(self, ask=False, speech_units=None):
                    with mock.patch.object(host, "SYSTEM", system_dir):
                        prepare.Copy(self.h, None).service_file()

            def make_cut_hns_server(unit_active=False):
                srv = Server()
                srv.armed = True
                srv.silent = True
                if not unit_active:
                    srv.running.pop(WEB)
                    srv.lock = None
                srv.container_running = False
                srv.facts.update(
                    hostnameMode="hns-primary", writer="here", generation=1, nextGeneration=2,
                    priorRoot="/srv/prior", installationId="inst-1", communityId="comm-1",
                    serverIpv4="127.0.0.1",
                    primaryPlacement={"liveSha256": "a" * 64, "writerSha256": writer_sha},
                    names={"primary": {"name": "site.hns"}},
                )
                srv.done["release"] = {"root": "/srv/next", "writerFiles": dict(writer_files)}
                srv.done["place"] = {"root": "/srv/next"}
                srv.done["candidate"]["giveUpLive"] = cand_live
                srv.done.update(
                    stopped=True, priorActive=unit_active, priorDown=True,
                    priorLiveDown=True, giveUpLive="live-abc-123", giveUpLiveNonce="0" * 64,
                    owner=True, plan=PLAN,
                )
                srv.live, srv.live_detail = "web2_live_paid_capture_active", detail
                srv.check_writer = host.Host.check_writer.__get__(srv)
                srv.read_unit = lambda name, _real=srv.read_unit: (
                    (system_dir / name).read_text() if name == WEB and srv.files.get(WEB) == "web-1" and not srv.done.get("plan")
                    else _real(name)
                )
                srv.after_upgrade = lambda _root: False
                srv.writer_running = lambda: True
                real_helper = srv.helper
                def hns_helper(action, **kwargs):
                    if action == "facts":
                        return dict(srv.facts, generation=srv.boot,
                                    priorRoot="/srv/prior" if srv.boot == 1 else "/srv/next")
                    return real_helper(action, **kwargs)
                srv.helper = hns_helper
                def real_up():
                    return WEB in srv.running and srv.lock == "service" and not (srv.silent and srv.boot == 1)
                def guarded_site_up():
                    assert not host.has_live_exception(srv), "two-state site_up() called while Live-exception record exists"
                    return real_up()
                srv.site_up = guarded_site_up
                srv.site_answers = real_up
                return srv

            def fake_private_answers(h, generation, running):
                if running:
                    if h.site_answers():
                        return ["a" * 64, "b" * 64]
                    raise base.Stop("private_live_playback_unavailable")
                return []

            def run_with_minute(fn):
                now = [1000.0]
                def fake_sleep(dt):
                    now[0] += dt
                with (mock.patch.object(host, "DOWN_WAIT", 6),
                      mock.patch.object(host.time, "monotonic", lambda: now[0]),
                      mock.patch.object(host.time, "sleep", fake_sleep),
                      mock.patch.object(host, "private_answers", fake_private_answers),
                      mock.patch.object(host, "WRITER_ETC", etc_dir),
                      mock.patch.object(host, "writer_digest", lambda _: "c" * 64),
                      mock.patch.object(host, "writer_stamp_matches", lambda: True)):
                    return fn()

            # 1 & 2: Error ("unclear") and healthy ("up") answers during check_writer()'s minute,
            #        with old unit inactive AND with old unit active-but-silent, both without and
            #        with a second cut before reopen() ends, with site_answers() REALLY False after
            #        the disappearance — then verifying both another release and a fresh attempt start
            #        (without replacing Owner.all() with a no-op).
            for unit_active in (False, True):
                for answer, expected_reason in (("unclear", "live_work_site_state_unclear"),
                                                ("up", "private_live_playback_unavailable")):
                    for second_cut in (False, True):
                        with self.subTest(unit_active=unit_active, answer=answer, second_cut=second_cut):
                            s = make_cut_hns_server(unit_active=unit_active)
                            phase = ["resume"]
                            writer_probes = [0]
                            real_cw = s.check_writer
                            def tracked_cw(folder=None, _cw=real_cw, _phase=phase):
                                _phase[0] = "writer"
                                return _cw(folder)
                            s.check_writer = tracked_cw
                            def staged_probe(_phase=phase, _wp=writer_probes, _ans=answer):
                                if _phase[0] == "writer":
                                    _wp[0] += 1
                                    if _wp[0] == 2:
                                        return _ans
                                return "down"
                            s.live_probe = staged_probe
                            self.assertFalse(s.site_answers())
                            if second_cut:
                                # Effect 1: clear_live_exception inside site_down(); Effect 2: enable inside reopen().
                                s.cut, s.after = 2, True
                                with self.assertRaises(Cut):
                                    run_with_minute(lambda: command(s, "--continue"))
                                self.assertIs(s.done.get("stopped"), True)
                                for key in host.LIVE_EXCEPTION_FIELDS:
                                    self.assertNotIn(key, s.done)
                                if answer == "up":
                                    self.assertNotIn("priorDown", s.done)
                                check_other_release_open(s.done, expect_blocked=True)
                                # Listener disappears / site stays down; site_answers() is REALLY False.
                                s.cut = None
                                s.live_probe = lambda: "down"
                                self.assertFalse(s.site_answers())
                                rc = run_with_minute(lambda: command(s, "--continue"))
                            else:
                                rc = run_with_minute(lambda: command(s, "--continue"))
                            self.assertFalse(s.site_answers())
                            self.assertEqual(s.boot, 1)
                            self.assertIsNone(s.last_upgrade_flags)
                            if answer == "up":
                                # Once an "up" cleared priorDown and the old site is silent again, reopen()
                                # never disarms by itself: exit 5, stopped=True, boot armed, truthful hint.
                                self.assertEqual(rc, 5)
                                self.assertIn("old_site_does_not_answer", s.said)
                                self.assertIn(f"sudo systemctl start {WEB}", s.said)
                                self.assertIn("repeat this command", s.said)
                                self.assertIn("nothing is lost by waiting", s.said)
                                self.assertIs(s.done.get("stopped"), True)
                                self.assertTrue(s.armed)
                                for key in host.OUTAGE_FIELDS:
                                    self.assertNotIn(key, s.done)
                                check_other_release_open(s.done, expect_blocked=True)
                                # Once the old service answers again, repeating closes stopped=False cleanly
                                # and a fresh ordinary upgrade (after Live ends) goes the ordinary way.
                                s.running[WEB] = "web-1"
                                s.lock = "service"
                                s.silent = False
                                self.assertTrue(s.site_answers())
                                self.assertEqual(run_with_minute(lambda: command(s, "--continue")), 1)
                                self.assertFalse(s.done.get("stopped"))
                                self.assertFalse(s.armed)
                                self.assertNotIn("giveUpLive", s.done.get("candidate") or {})
                                check_other_release_open(s.done, expect_blocked=False)
                                s.live = None
                                s.live_probe = lambda: "up"
                                with mock.patch.object(owner, "Approved", ServiceCheckOwner):
                                    out_ord = io.StringIO()
                                    with (mock.patch.object(host, "Host", lambda *_: s),
                                          mock.patch.object(cli.signal, "signal"),
                                          mock.patch.object(clean, "clean", lambda *_: True),
                                          mock.patch("sys.stdout", out_ord), mock.patch("sys.stderr", out_ord)):
                                        self.assertEqual(run_with_minute(lambda: cli.upgrade(
                                            Path("/srv/release"), "0" * 64, set(), "site"
                                        )), 0)
                                self.assertEqual(s.boot, 2)
                                continue
                            self.assertEqual(rc, 1)
                            if not second_cut:
                                self.assertIn(expected_reason, s.said)
                            self.assertFalse(s.done.get("stopped"))
                            for key in host.OUTAGE_FIELDS:
                                self.assertNotIn(key, s.done)
                            self.assertNotIn("giveUpLive", s.done.get("candidate") or {})
                            # Another release can now open without being blocked by this release.
                            check_other_release_open(s.done, expect_blocked=False)
                            # Fresh attempt runs real prepare.Copy.service_file() (Owner.all NOT mocked away):
                            # an inactive first-generation unit refuses web_service_not_running with an
                            # actionable self-service hint; once the owner starts the unit, the fresh attempt completes.
                            s.live_probe = lambda: "down"
                            with mock.patch.object(owner, "Approved", ServiceCheckOwner):
                                if not unit_active:
                                    out_ref = io.StringIO()
                                    with (mock.patch.object(host, "Host", lambda *_: s),
                                          mock.patch.object(cli.signal, "signal"),
                                          mock.patch.object(clean, "clean", lambda *_: True),
                                          mock.patch("sys.stdout", out_ref), mock.patch("sys.stderr", out_ref)):
                                        rc_ref = run_with_minute(lambda: cli.upgrade(
                                            Path("/srv/release"), "0" * 64, set(), "site", None, "live-abc-123"
                                        ))
                                    self.assertEqual(rc_ref, 1)
                                    said_ref = out_ref.getvalue()
                                    self.assertIn("web_service_not_running", said_ref)
                                    self.assertIn(f"sudo systemctl start {WEB}", said_ref)
                                    self.assertIn("repeat this command", said_ref)
                                    self.assertIn(f"journalctl -n 100 -u {WEB}", said_ref)
                                    self.assertIn("backup", said_ref)
                                    # Owner starts the unit (still silent / not answering), then repeats.
                                    s.running[WEB] = "web-1"
                                    s.lock = "service"
                                    self.assertFalse(s.site_answers())
                                out_ok = io.StringIO()
                                with (mock.patch.object(host, "Host", lambda *_: s),
                                      mock.patch.object(cli.signal, "signal"),
                                      mock.patch.object(clean, "clean", lambda *_: True),
                                      mock.patch("sys.stdout", out_ok), mock.patch("sys.stderr", out_ok)):
                                    rc_ok = run_with_minute(lambda: cli.upgrade(
                                        Path("/srv/release"), "0" * 64, set(), "site", None, "live-abc-123"
                                    ))
                                self.assertEqual(rc_ok, 0)
                            self.assertEqual(s.boot, 2)
                            self.assertIn("--give-up-live", s.last_upgrade_flags)
                            for key in (*host.OUTAGE_FIELDS, "stopped"):
                                self.assertNotIn(key, s.done)

            # 3: Genuine continuation when site stays down for the whole minute still completes.
            s_ok = make_cut_hns_server(unit_active=False)
            s_ok.live_probe = lambda: "down"
            self.assertEqual(run_with_minute(lambda: command(s_ok, "--continue")), 0)
            self.assertEqual(s_ok.boot, 2)
            self.assertIn("--give-up-live", s_ok.last_upgrade_flags)
            for key in (*host.OUTAGE_FIELDS, "stopped"):
                self.assertNotIn(key, s_ok.done)

    def test_all_five_silent_reopen_paths_exit_5_and_stay_armed(self):
        """With stoppedWhileDown removed and site_down() clearing priorDown on healthy
        answers, all five silent-reopen paths end in exit 5 (old_site_does_not_answer),
        stopped=True, and boot unit armed — never disarming while the old site is silent."""
        def assert_exit5_armed(srv, rc):
            self.assertEqual(rc, 5)
            self.assertIn("old_site_does_not_answer", srv.said)
            self.assertIn(f"sudo systemctl start {WEB}", srv.said)
            self.assertIn("nothing is lost by waiting", srv.said)
            self.assertIs(srv.done.get("stopped"), True)
            self.assertTrue(srv.armed)
            self.assertNotIn("priorDown", srv.done)

        # 1. Missed probe at switch.py:202, then healthy at switch.py:271, then late Live after terminate.
        s1 = Server()
        s1.late = "web2_live_capture_active"
        s1.site_answers = lambda: False
        probes1 = iter([False, True])
        s1.site_up = lambda: next(probes1, True)
        assert_exit5_armed(s1, command(s1))

        # 2. Reverse order: healthy at switch.py:202, then down at switch.py:271, then late Live after terminate.
        s2 = Server()
        s2.late = "web2_live_capture_active"
        s2.site_answers = lambda: False
        probes2 = iter([True, False])
        s2.site_up = lambda: next(probes2, False)
        assert_exit5_armed(s2, command(s2))

        # 3. Down at switch.py:202, cut after switch.py:233, healthy on resume at switch.py:150-151,
        #    missed at switch.py:271, terminated at switch.py:282, late Live at switch.py:290.
        probe3 = Server()
        probe3.site_up = lambda: False
        probe3.site_answers = lambda: probe3.boot == 2
        self.assertEqual(command(probe3), 0)
        stop_cut = probe3.trace.index("save stopped") + 1
        s3 = Server(cut=stop_cut, after=True)
        s3.site_up = lambda: False
        s3.site_answers = lambda: False
        with self.assertRaises(Cut):
            command(s3)
        s3.cut = None
        probes3 = iter([True, False])
        s3.site_up = lambda: next(probes3, False)
        s3.late = "web2_live_capture_active"
        assert_exit5_armed(s3, command(s3, "--continue"))

        # 4. site_down() healthy bypass without Live exception: cut after switch.py:233, miss at 150,
        #    then healthy answer during check_writer() -> private_proofs() -> site_down() clears priorDown.
        with mock.patch.object(host, "DOWN_WAIT", 0), mock.patch.object(
            host, "private_answers", side_effect=base.Stop("private_live_playback_unavailable")
        ):
            s4 = Server()
            s4.armed = True
            s4.facts.update(hostnameMode="hns-primary", writer="here", generation=1, nextGeneration=2,
                            priorRoot="/srv/prior", installationId="inst-1", communityId="comm-1",
                            serverIpv4="127.0.0.1", primaryPlacement={"liveSha256": "a" * 64, "writerSha256": "b" * 64},
                            names={"primary": {"name": "site.hns"}})
            s4.done["place"] = {"root": "/srv/next"}
            s4.done.update(stopped=True, priorActive=True, priorDown=True, owner=True, plan=PLAN)
            s4.check_writer = host.Host.check_writer.__get__(s4)
            real_h4 = s4.helper
            s4.helper = lambda action, **kw: (
                dict(s4.facts, generation=s4.boot, priorRoot="/srv/prior") if action == "facts" else real_h4(action, **kw)
            )
            probes4 = iter([False, True])  # False at switch.py:150, True inside site_down() at host.py:482.
            s4.site_up = lambda: next(probes4, False)
            s4.site_answers = lambda: False
            assert_exit5_armed(s4, command(s4, "--continue"))

        # 5. Unit-failing race: active unit answers healthy once then dies immediately; subsequent restart,
        #    missed probe and late Live still require site_answers() in reopen() (exit 5, armed).
        s5 = Server()
        s5.armed = True
        s5.done.update(stopped=True, priorActive=True, priorDown=True, owner=True, plan=PLAN)
        def up_then_die():
            s5.running.pop(WEB, None)
            s5.lock = None
            return True
        s5.site_up = up_then_die
        s5.site_answers = lambda: False
        s5.late = "web2_live_capture_active"
        # Cut right after switch.py:151 clears priorDown while unit died right after answering "up".
        s5.cut, s5.after = 1, True
        with self.assertRaises(Cut):
            command(s5, "--continue")
        self.assertNotIn("priorDown", s5.done)
        self.assertNotIn(WEB, s5.running)
        # Unit restarts, probe misses, late Live hits after terminate, old site silent -> exit 5 & armed.
        s5.cut = None
        s5.running[WEB] = "web-1"
        s5.lock = "service"
        s5.site_up = lambda: False
        assert_exit5_armed(s5, command(s5, "--continue"))

    def test_late_live_refusal_after_two_missed_probes_known_case(self):
        """Documented known rare case, as in 202dbf89c: when both probes at
        switch.py:202 and :270 miss (priorDown=True), a Live begins after :173,
        the late Live check refuses, and the reopened old site is silent,
        reopen() trusts priorDown (exit 1, stopped=False, disarmed) because no
        Live refusal clears priorDown; only a healthy answer clears priorDown."""
        s = Server()
        s.site_up = lambda: False
        s.site_answers = lambda: False
        s.late = "web2_live_capture_active"
        self.assertEqual(command(s), 1)
        self.assertIn("live_work_unfinished", s.said)
        self.assertIs(s.done.get("stopped"), False)
        self.assertFalse(s.armed)
        self.assertNotIn("priorDown", s.done)
        self.assertEqual(s.boot, 1)
        self.assertIsNone(s.last_upgrade_flags)

    def test_plan_offers_update_ens_page_before_release_is_used_up(self):
        """Point 1: for a site with an ENS (.eth) name, the printed plan offers
        --update-ens-page before the release is used up and says that the owner
        opens setup again (sudo community-open) and chooses Publish update."""
        diff_plain = {
            "origin": "https://site.example",
            "generation": {"prior": 1, "target": 2},
            "source": {"priorHead": "1" * 40, "targetHead": "2" * 40},
            "files": {"changedCount": 3, "addedCount": 1, "removedCount": 0},
            "migrationTransition": {"mode": "same_schema", "appendedMigrations": []},
        }
        diff_ens = {
            **diff_plain,
            "ensPageChange": {
                "ens": "community.eth",
                "from": {"rootCid": "bafyold"},
                "to": {"rootCid": "bafynew"},
                "keepPublished": False,
            },
        }
        def run_plan(has_ens, diff_obj):
            raw = json.dumps(diff_obj).encode()
            s = Server()
            s.release = "a" * 64
            s.facts = {**s.facts, "names": {"hns": False, "ens": has_ens}}
            s.done.update(
                release={"files": {}}, receive=True, verify={}, image={}, parent="/srv", place={"root": "/srv/r2"},
                facts=s.facts, bind={}, measure=[], window={},
                candidate={"restartDeadlineAt": 1798588800000, "names": {}},
                first={"review": "/review", "reviewSha256": base.digest(raw)},
            )
            s.step = lambda name, action: s.done[name]
            s.get = lambda path, pin=None, reason="": raw
            copy = prepare.Copy(s, Path("/srv/inbox"))
            copy.look = lambda: None
            copy.names = lambda ask: {}
            copy.speech_units = lambda asked: {}
            buf = io.StringIO()
            with mock.patch("sys.stdout", buf):
                copy.all()
            return buf.getvalue()

        with_ens_plain = run_plan(True, diff_plain)
        self.assertIn("--update-ens-page", with_ens_plain)
        self.assertIn("sudo community-open", with_ens_plain)
        self.assertIn("Publish update", with_ens_plain)

        with_ens_change = run_plan(True, diff_ens)
        self.assertIn("sudo community-open", with_ens_change)
        self.assertIn("Publish update", with_ens_change)
        self.assertNotIn("--update-ens-page", with_ens_change)

        without_ens = run_plan(False, diff_plain)
        self.assertNotIn("--update-ens-page", without_ens)
        self.assertNotIn("Publish update", without_ens)

    def test_lost_line_or_timeout_before_approval_frees_locks_and_reports_truthfully(self):
        """Point 2: SIGHUP or timeout before approval ends the wait and frees all
        three locks so a repeat and backups work; after the switch begins, SIGHUP
        is ignored as today; upgrade_already_running reports truthfully whether
        another run is waiting before the switch or already switching."""
        import fcntl

        # 1. Approval wait passes a finite positive timeout and turns timeout into
        #    awaiting_owner_approval (exit 3), freeing locks.
        seen_seconds = []
        s_to = Server()
        s_to.release = "b" * 64
        s_to.work = Path("/work")
        s_to.done.update(
            candidate={"keys": "/keys", "restartDeadlineAt": 1798588800000},
            first={"config": "/c", "configSha256": "1" * 64, "plan": "2" * 64,
                   "requestSha256": "3" * 64, "reviewSha256": "4" * 64},
        )
        s_to.put = lambda path, data: "5" * 64
        s_to.present = lambda *paths: []
        def fake_page_tool(action, page, pin, check=True, seconds=None):
            seen_seconds.append(seconds)
            raise base.Stop("command_timed_out", command="node", seconds=seconds)
        s_to.page_tool = fake_page_tool
        ap = owner.Approved(s_to, Path("/release"))
        ap.ports = lambda: [40001, 40002]
        ap.ssh = lambda: None
        with mock.patch("sys.stdout", io.StringIO()):
            with self.assertRaises(base.Stop) as caught:
                ap.owner()
        self.assertEqual(caught.exception.reason, "awaiting_owner_approval")
        self.assertEqual(caught.exception.status, 3)
        self.assertEqual(len(seen_seconds), 1)
        self.assertIsInstance(seen_seconds[0], (int, float))
        self.assertTrue(0 < seen_seconds[0] <= 3600, seen_seconds[0])

        # 2. Real locks + truthful upgrade_already_running (waiting vs switching) + SIGHUP handling.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            records, setup, system = root / "records", root / "setup", root / "system"
            for d in (records, setup, setup / "site", system):
                d.mkdir(mode=0o700, parents=True)
            digest = "c" * 64
            with (mock.patch.object(machine, "RECORDS", records),
                  mock.patch.object(machine, "SETUP", setup),
                  mock.patch.object(machine, "SYSTEM", system),
                  mock.patch.object(machine, "give", lambda *_: None)):
                holder = host.Host("site", digest)
                holder.folder = lambda *_: None
                holder.open()
                try:
                    # While waiting for owner approval: upgrade_already_running reports waiting + readThisFile,
                    # NEVER claiming "It goes on by itself", and contender unlock does not delete holder's status.
                    holder.set_running("awaiting_owner_approval", "/work/owner-access.txt")
                    contender = host.Host("site", digest)
                    contender.folder = lambda *_: None
                    with self.assertRaises(base.Stop) as wait_err:
                        contender.open()
                    contender.unlock()
                    self.assertEqual(wait_err.exception.reason, "upgrade_already_running")
                    self.assertEqual(wait_err.exception.facts.get("phase"), "awaiting_owner_approval")
                    self.assertEqual(wait_err.exception.facts.get("readThisFile"), "/work/owner-access.txt")
                    self.assertNotIn("goes on by itself", wait_err.exception.facts.get("next", ""))
                    self.assertIn("/work/owner-access.txt", wait_err.exception.facts.get("next", ""))

                    # Once the approval page returns, phase switches back to "preparing" BEFORE
                    # updates.on(hold_updates) reacquires the system-update lock.
                    holder.work = root / "work"
                    holder.done.update(
                        candidate={"keys": str(root / "keys"), "restartDeadlineAt": 1798588800000},
                        first={"config": "/c", "configSha256": "1" * 64, "plan": "2" * 64,
                               "requestSha256": "3" * 64, "reviewSha256": "4" * 64},
                    )
                    holder.put = lambda path, data: "5" * 64
                    holder.present = lambda *paths: []
                    reacquire_seen = []
                    def check_during_reacquire():
                        contender_re = host.Host("site", digest)
                        contender_re.folder = lambda *_: None
                        with self.assertRaises(base.Stop) as re_err:
                            contender_re.open()
                        contender_re.unlock()
                        reacquire_seen.append(re_err.exception)
                    holder.hold_updates = check_during_reacquire
                    holder.updates = updates.Updates(SYSTEM_ROOT)
                    self.assertTrue(holder.updates.hold(1, lambda: None))
                    during_serve_seen = []
                    def fake_approved_page(action, page, pin, check=True, seconds=None):
                        if action == "serve":
                            contender_sv = host.Host("site", digest)
                            contender_sv.folder = lambda *_: None
                            with self.assertRaises(base.Stop) as sv_err:
                                contender_sv.open()
                            contender_sv.unlock()
                            during_serve_seen.append(sv_err.exception)
                            return subprocess.CompletedProcess([], 0, b"", b"")
                        return subprocess.CompletedProcess([], 0, json.dumps({"commitment": {"ok": True}}).encode(), b"")
                    holder.page_tool = fake_approved_page
                    ap_re = owner.Approved(holder, Path("/release"))
                    ap_re.ports = lambda: [40001, 40002]
                    ap_re.ssh = lambda: None
                    with mock.patch("sys.stdout", io.StringIO()):
                        ap_re.owner()
                    self.assertEqual(len(during_serve_seen), 1)
                    self.assertEqual(during_serve_seen[0].facts.get("phase"), "awaiting_owner_approval")
                    self.assertEqual(len(reacquire_seen), 1)
                    self.assertEqual(reacquire_seen[0].reason, "upgrade_already_running")
                    self.assertEqual(reacquire_seen[0].facts.get("phase"), "preparing")
                    self.assertNotIn("waiting for owner", reacquire_seen[0].facts.get("next", ""))

                    # Once switching begins: upgrade_already_running reports switching and journalctl.
                    holder.set_running("switching")
                    contender2 = host.Host("site", digest)
                    contender2.folder = lambda *_: None
                    with self.assertRaises(base.Stop) as sw_err:
                        contender2.open()
                    contender2.unlock()
                    self.assertEqual(sw_err.exception.reason, "upgrade_already_running")
                    self.assertEqual(sw_err.exception.facts.get("phase"), "switching")
                    self.assertIn("goes on by itself", sw_err.exception.facts.get("next", ""))
                    self.assertIn("journalctl -fu community-upgrade-site.service", sw_err.exception.facts.get("next", ""))
                finally:
                    holder.unlock()

                # After unlock: both a backup lock on SETUP/site/lock and a repeat open() succeed immediately.
                bfd = os.open(setup / "site/lock", os.O_RDONLY | os.O_NOFOLLOW)
                try:
                    fcntl.flock(bfd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    fcntl.flock(bfd, fcntl.LOCK_UN)
                finally:
                    os.close(bfd)
                repeat_h = host.Host("site", digest)
                repeat_h.folder = lambda *_: None
                repeat_h.open()
                repeat_h.unlock()

        # 3. cli.main() installs a stopping SIGHUP handler (not SIG_IGN) before switch,
        #    and Switch's begins callback switches SIGHUP to SIG_IGN once the switch begins.
        sighup_seen = []
        old_hup = signal.getsignal(signal.SIGHUP)
        old_int = signal.getsignal(signal.SIGINT)
        try:
            def fake_upgrade(*_args):
                sighup_seen.append(("before_switch", signal.getsignal(signal.SIGHUP)))
                return 0
            fake_program = cli.LIBRARY / ("d" * 64) / cli.NAME
            real_resolve = Path.resolve
            with (mock.patch.object(cli.os, "geteuid", lambda: 0),
                  mock.patch.object(cli, "upgrade", fake_upgrade),
                  mock.patch.object(Path, "resolve", lambda self, *a, **kw: fake_program if str(self) == cli.__file__ else real_resolve(self, *a, **kw))):
                rc = cli.main(["/srv/release", "d" * 64])
            self.assertEqual(rc, 0)
            self.assertEqual(len(sighup_seen), 1)
            self.assertIsNot(sighup_seen[0][1], signal.SIG_IGN)
            with self.assertRaises(KeyboardInterrupt):
                sighup_seen[0][1](signal.SIGHUP, None)

            # Once Switch begins in cli.upgrade(), SIGHUP becomes SIG_IGN.
            s_sw = Server()
            sw_signals = []
            def record_arm():
                sw_signals.append(signal.getsignal(signal.SIGHUP))
                s_sw.armed = True
            s_sw.arm = record_arm
            signal.signal(signal.SIGHUP, cli.stop_once)
            out = io.StringIO()
            with (mock.patch.object(host, "Host", lambda *_: s_sw),
                  mock.patch.object(owner, "Approved", Owner),
                  mock.patch.object(clean, "clean", lambda *_: True),
                  mock.patch("sys.stdout", out), mock.patch("sys.stderr", out)):
                self.assertEqual(cli.upgrade(Path("/srv/release"), "0" * 64, set(), "site"), 0)
            self.assertEqual(sw_signals, [signal.SIG_IGN])
        finally:
            signal.signal(signal.SIGHUP, old_hup)
            signal.signal(signal.SIGINT, old_int)

    def test_live_work_refusal_always_names_time_or_next_step(self):
        """Point 3: live_work_unfinished refusals include the formatted UTC time in
        next when until is present, and always name a next step, never nothing."""
        for code in ("web2_live_paid_replay_unsettled", "web2_live_paid_quote_open"):
            s = Server()
            s.live = code
            s.until = "2027-01-01T12:34:56.000Z"
            with self.assertRaises(base.Stop) as caught:
                s.check_live()
            self.assertEqual(caught.exception.reason, "live_work_unfinished")
            self.assertEqual(caught.exception.facts.get("until"), "2027-01-01T12:34:56.000Z")
            self.assertIn("2027-01-01 12:34:56 UTC", caught.exception.facts.get("next", ""))

        s_other = Server()
        s_other.live = "web2_live_paid_state_mismatch"
        with self.assertRaises(base.Stop) as caught_other:
            s_other.check_live()
        self.assertIn("ask for help", caught_other.exception.facts.get("next", "").lower())

    def test_the_model_notices_a_missing_guard(self):
        """Without this, a model that accepts everything would pass too."""
        nothing = lambda *_: None
        for target, name in ((switch.Switch, "disable"), (Server, "arm")):
            with self.subTest(name=name), mock.patch.object(target, name, nothing), mock.patch.object(switch.Switch, "require_disabled", nothing):
                with self.assertRaises(AssertionError):
                    for number in range(1, 40):
                        s = Server(cut=number, after=True)
                        try:
                            command(s)
                        except Cut:
                            s.cut = None
                            nobody(s)
                            self.assertEqual(s.running, WHOLE[s.boot - 1])


if __name__ == "__main__":
    unittest.main()
