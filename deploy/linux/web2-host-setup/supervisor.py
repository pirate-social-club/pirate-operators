"""Restartable root watcher. Only a pinned host can supply its evidence and manager."""
from contextlib import contextmanager, redirect_stdout
from copy import copy
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import select
import socket
import stat
import struct
import time
from types import ModuleType

from web2_host_setup_base import Stop, require
from web2_host_setup_choices import choice_object, pinned, service_user
from web2_host_setup_start import digest, funded, inspect, locked, reviewed, same, view
from web2_host_setup_units import OPEN_SHA256


@contextmanager
def exclusive(folder):
    """Nonblocking also when setup already holds its own site lock."""
    info = folder.lstat()
    require(stat.S_ISDIR(info.st_mode) and folder.resolve() == folder
            and info.st_uid == os.geteuid() and not info.st_mode & 0o022, "directory_unsafe")
    fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Stop("setup_already_running") from None
        yield fd
    finally:
        os.close(fd)


def holds_lock(path):
    # Setup.main owns the fd and does not pass it to arm_setup_start.
    target = path.lstat()
    for entry in Path("/proc/self/fdinfo").iterdir():
        try:
            if os.path.samestat(target, os.fstat(int(entry.name))) and re.search(
                    rf"^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE {os.getpid()} \S+ 0 EOF$",
                    entry.read_text(), re.M):
                return True
        except (OSError, ValueError):
            continue
    return False


def registration(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
        info = os.fstat(source.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.geteuid()
                and stat.S_IMODE(info.st_mode) == 0o600 and info.st_size <= 1024**2, "watcher_record_invalid")
        return json.loads(source.read(), object_pairs_hook=choice_object)


def binding(s, saved, review):
    """Check the signed compose bytes and replay consent without a prompt or write."""
    d, row = s.done, saved["review"]
    require(pinned(review["signedReviewSha256"]) == digest(saved)
            and same(row, review, ("installationId", "communityId", "origin", "funding"))
            and row["sourceHead"] == review["releaseSourceHead"] and row["artifactDigest"] == review["releaseArtifactDigest"]
            and row["addresses"] == d["identities"]["identities"]["addresses"]
            and row["features"] == s.fixed["features"] and row["serverIpv4"] == s.fixed["serverIpv4"]
            and row["issuerDigest"] == d["issuer"]["issuerDigest"]
            and pinned(row["servicesSha256"]) == d["recognition"]["servicesSha256"]
            and pinned(row["provisionSha256"]) == saved["files"]["provision.json"] == d["recognition"]["checkedSha256"],
            "signed_review_changed")
    check = copy(s)
    check.c = s.c.copy()
    check.saved, check.shared_proof, check.confirmation = saved, d["recognition"], review["consent"]
    check.shared_settings(None)
    check.shared_consent(review["commitment"])
    keys = ("choices", "verify", "prepare", "provisioned", "agent_unit", "identities", "recognition", "issuer", "engine")
    service_user(s.fixed["serviceUser"])
    return dict(schema="pirate.setup-watcher/1", saved=saved, review=review, choices=s.fixed,
                journal=digest({key: d[key] for key in keys}))


class Supervisor:
    """Host mixin. The manager and independent verifiers have no permissive defaults."""
    def boot_id(self):
        return Path("/proc/sys/kernel/random/boot_id").read_text().strip().replace("-", "")

    def arm_setup_start(self, setup, saved, advance, reopen, snapshot, local):
        require(setup.h is self and holds_lock(setup.root / "lock"), "setup_lock_required")
        watcher = Watcher(self, type(setup), advance, reopen, snapshot, local)
        with exclusive(self.setup) as directory:
            setup.done = {}
            setup.recorded(adopt=False)
            require("permanentStart" not in setup.done and "shared" in setup.c and setup.c["ports"]["front"] == 8789,
                    "pending_operation_conflict")
            review = reviewed(setup, self, allow_missing=True)
            record = binding(setup, saved, review)
            current = view(setup, watcher, review, before_attend=True)
            require(current["web"] == "inactive" and not current["job"]
                    and (current["attended"] == "inactive" or current["attended"] == "active" and "attended" in setup.done),
                    "service_state_conflict")
            inspect(setup, review, current)
            manager, pin = self.setup_manager, digest(record)
            prior = manager.registered()
            if os.path.lexists(watcher.path):
                require(registration(watcher.path) == record, "watcher_binding_changed")
            else:
                require(prior is None, "watcher_binding_changed")
                setup.write(watcher.path, json.dumps(record))
                os.fsync(directory)
            if prior is None:
                require(callable(getattr(manager, "register", None)), "host_join_unavailable")
                manager.register(pin)
            else:
                require(prior == pin, "watcher_binding_changed")
                require(callable(getattr(manager, "reconcile", None)), "host_join_unavailable")
                manager.reconcile(pin)
            watcher.read()
            require(view(setup, watcher, review, before_attend=True) == current, "host_changed")


class Watcher:
    def __init__(self, host, setup_type, advance, reopen, snapshot, local):
        self.setup_type = setup_type
        self.host, self.local = host, local
        self.advance, self.reopen, self.observe = advance, reopen, snapshot
        self.path = host.setup / "watcher.json"
        for method in (setup_type, advance, reopen, snapshot, local.handle, getattr(host, "boot_id", None),
                       getattr(host, "verified", None), getattr(host, "authority", None),
                       getattr(host, "activation", None), getattr(host, "public", None), getattr(host, "clock", None),
                       getattr(getattr(host, "setup_manager", None), "registered", None)):
            require(callable(method), "host_join_unavailable")

    def read(self):
        record = registration(self.path)
        require(self.host.setup_manager.registered() == digest(record), "watcher_binding_changed")
        return record

    def setup(self):
        # Rebuild only the immutable subset used by recorded(adopt=False).
        # No shipment URL, browser path or credential survives in these choices.
        record = self.read()
        choices = record["choices"]
        choices["shipment"] = {"sha256": pinned(choices["shipment"])}
        installer = choices.pop("installer", None)
        choices.pop("withoutComments", None)
        choices.pop("discussionAppId", None)
        setup = self.setup_type(self.host, choices)
        if installer is not None:
            setup.installer = installer
        setup.saved = record["saved"]
        return setup

    def guard(self, s):
        require(s.h is self.host and re.fullmatch("[0-9a-f]{32}", self.host.boot_id()), "host_join_unavailable")
        # Only the watcher may start the web unit. The agent still starts at boot.
        result = s.h.root(["/usr/bin/systemctl", "is-enabled", s.units["web"]], allow=(0, 1))
        require(result[0] == 1 and result[1].strip() == "disabled", "unguarded_permanent_unit")

    def snapshot(self, s):
        self.guard(s)
        return self.observe(s)

    def verified(self, s):
        record = self.read()
        review = self.host.verified(s)
        require(record == binding(s, record["saved"], review), "watcher_binding_changed")
        return review

    def activation(self, s):
        status, proof, paths = self.host.activation(s)
        if status == "confirmed":
            current = self.host.authority(s)
            require(current["pending"] is False and current == proof["authority"]
                    and same(current, proof, ("communityId", "installationId", "controller", "publisher", "planDigest"))
                    and pinned(current["custodyBindingDigest"]) and pinned(current["registrationDigest"]),
                    "activation_authority_changed")
        return status, proof, paths

    def public(self, s, operation):
        return self.host.public(s, operation)

    def clock(self):
        return self.host.clock()

    def owner_request(self, request):
        path = self.host.commands / "community-open"
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o022
                and info.st_size <= 1024**2 and path.resolve() == path, "installed_command_changed")
        data = path.read_bytes()
        require(hashlib.sha256(data).hexdigest() == OPEN_SHA256, "installed_command_changed")
        program = ModuleType("community_open")
        exec(compile(data, str(path), "exec"), program.__dict__)
        return self.local.owner_request(program, request)

    def tick(self):
        with exclusive(self.host.setup):
            s = self.setup()
            with locked(s, self, allow_missing=True) as review:
                if "permanentStart" not in s.done:
                    v = view(s, self, review, before_attend=True)
                    require(v["web"] == "inactive" and not v["job"], "service_state_conflict")
                    if v["attended"] == "inactive":
                        status = self.activation(s)[0]
                        if status == "activation_pending":
                            return status
                        require(status == "confirmation_required", "activation_unconfirmed")
                        report, _ = inspect(s, review, v)
                        s.released()
                        # Running describes installation progress. The Wizard may
                        # still need to redeem, reconcile or fund the publisher.
                        authority = None
                        if s.installer is None:
                            funded(s, review)
                        else:
                            require(s.installer == review["installer"], "installer_mismatch")
                            authority = self.host.authority(s)
                            require(authority["pending"] is True
                                    and same(authority, review, ("communityId", "installationId", "controller", "publisher"))
                                    and pinned(authority["custodyBindingDigest"])
                                    and report["ownerWindow"]["activationGrant"]["present"] is False,
                                    "activation_authority_changed")
                            # attend() rechecks the signed shared setup and accounts.
                        require(self.activation(s)[0] == status and self.verified(s) == review
                                and (authority is None or self.host.authority(s) == authority)
                                and view(s, self, review, before_attend=True) == v, "host_changed")
                        with redirect_stdout(io.StringIO()):
                            s.attend()
                        s.sync_steps()
            return self.advance(s, self)

    def _listener_uid(self, wake=None, wait_seconds=30):
        deadline = time.monotonic() + wait_seconds
        while True:
            try:
                with exclusive(self.host.setup):
                    return self.read()["review"]["installer"]["uid"]
            except Stop as stop:
                if str(stop) != "setup_already_running":
                    raise
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise
            step = min(0.05, remaining)
            if wake is not None:
                if wake in select.select([wake], [], [], step)[0]:
                    if not os.read(wake, 4096):
                        return None
            else:
                time.sleep(step)

    @contextmanager
    def listener(self, wake=None, wait_seconds=30):
        uid = self._listener_uid(wake=wake, wait_seconds=wait_seconds)
        if uid is None:
            yield None
            return
        path = Path(self.local.CHANNEL)
        if not os.path.lexists(path.parent):
            try:
                path.parent.mkdir(mode=0o711)
                path.parent.chmod(0o711)
            except FileExistsError:
                pass
        with exclusive(path.parent), socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as server:
            require(path.parent.stat().st_mode & 0o001, "directory_unsafe")
            if os.path.lexists(path):
                info = path.lstat()
                require(stat.S_ISSOCK(info.st_mode) and info.st_uid == os.geteuid(), "listener_conflict")
                with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as probe:
                    probe.settimeout(1)
                    try:
                        probe.connect(str(path))
                    except ConnectionRefusedError:
                        path.unlink()
                    else:
                        raise Stop("listener_conflict")
            server.bind(str(path))
            owned = path.lstat()
            try:
                path.chmod(0o600)
                if uid != os.geteuid():
                    # Linux POSIX ACL. Root keeps ownership, only the installer gets write access.
                    entries = [(1, 6, -1), (2, 2, uid), (4, 0, -1), (16, 2, -1), (32, 0, -1)]
                    acl = struct.pack("<I", 2) + b"".join(
                        struct.pack("<HHI", tag, bits, user & 0xffffffff) for tag, bits, user in entries)
                    os.setxattr(path, "system.posix_acl_access", acl)
                server.listen(8)
                yield server
            finally:
                if os.path.lexists(path) and os.path.samestat(owned, path.lstat()):
                    path.unlink()

    def dispatch(self, server):
        channel, _ = server.accept()
        with channel:
            try:
                with exclusive(self.host.setup):
                    self.local.handle(channel, self.setup(), self, self.reopen)
            except Exception:
                # Never return diagnostics, owner codes or request bytes on failure.
                return

    def serve(self, wake, report):
        """A trusted receipt pipe wakes us early. EOF stops the watcher."""
        due, waiting = 0, None
        with self.listener(wake=wake) as server:
            if server is None:
                return
            while True:
                if time.monotonic() >= due:
                    try:
                        state = self.tick()
                    except Stop as stop:
                        if str(stop) != "setup_already_running":
                            raise
                        state = "setup_busy"
                    now = time.monotonic()
                    if state in ("stopping", "starting"):
                        waiting = waiting or now
                        require(now - waiting < 300, "permanent_start_incomplete")
                    else:
                        waiting = None
                    report(state)
                    due = now + 10
                ready = select.select([wake, server], [], [], max(0, due-time.monotonic()))[0]
                if wake in ready:
                    if not os.read(wake, 4096):
                        return
                    due = 0
                if server in ready:
                    self.dispatch(server)
