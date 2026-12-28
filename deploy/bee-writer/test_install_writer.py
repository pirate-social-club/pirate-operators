"""Offline only. Start it with run-installer-offline.sh.

What could go wrong, and what each case below proves:
 1. A lost binding file is replaced by an empty one, so another site can claim a paid batch.
 2. A file of unknown history, or one with bindings, is adopted or overwritten.
 3. A stop or power loss between two writes leaves a state that a second run misreads as 1 or 2,
    or cannot finish.
 4. The proxy starts before the binding file is durable, or although the step stopped.
 5. The file or its directory can be read by others, or the proxy cannot use what was made.
 6. A second run makes a new node key, which would own none of the storage.
 7. The generated settings, units or TLS configuration are refused by the real programs.
 8. Beside a site: the writer takes port 80 or 443, disk or memory that the site needs, or starts before it.
 9. Beside a site: a lost disk or a stop during setup ends in a second node key.
10. Beside a site: a writer that cannot sell a Live is called ready, or a full disk is not told.
11. Beside a site: a lost record of paid storage is not told, or a broken firewall stops the report.
12. Beside a site: a Live is sold although the proxy cannot write the record of it, or the proof
    leaves a file, or changes the record.
13. Beside a site: a new proxy touches a key, right, setting or record of storage, restarts Bee, or
    cannot be finished or taken back after a stop.
Every name, hash, owner and batch here is synthetic. Root is only root of this namespace.
"""
import contextlib
import errno
import hashlib
import http.client
import http.server
import importlib.util
import io
import itertools
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import ssl
import stat
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest import mock

assert [name for _, name in socket.if_nameindex()] == ["lo"], "run inside bwrap --unshare-net"
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import one_server as osv  # noqa: E402
import writer_binding as wb  # noqa: E402

spec = importlib.util.spec_from_file_location("install_writer", HERE / "install-writer.py")
iw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(iw)
TOOLS = Path("/tmp/tools")
EMPTY = b'{"schema":"pirate.bee-proxy-batch-bindings/1","bindings":{}}'  # Written out here, not taken from the code.
BATCH, OWNER, TOKEN = "1" * 64, "a" * 40, "synthetic-site-a-" * 3
ROW = {"site": "site-a", "feedOwner": OWNER, "boundAtUtc": "2026-12-22T03:20:00.000Z"}
BOUND = json.dumps({"schema": "pirate.bee-proxy-batch-bindings/1", "bindings": {BATCH: ROW}}, separators=(",", ":")).encode() + b"\n"
SITE = {"id": "site-a", "serviceIP": "127.0.0.1", "serviceHash": hashlib.sha256(TOKEN.encode()).hexdigest(),
        "feedOwner": OWNER, "allowedOrigins": ["https://a.example.test"]}
CHOICES = {"writerHost": "writer.example.test", "gatewayHost": "gateway.example.test",
           "gnosisRpcUrl": "https://rpc.example.test/synthetic-key"}


def marker(state):
    return b'{"schema":"pirate.bee-writer-binding-file/1","state":"%s"}' % state.encode()


class Crash(BaseException):
    """The process is gone. Nothing after this point may take effect."""


class Disk:
    """Stands in for `os` in the code under test. It counts every change, can stop after
    any one of them, and knows what a power loss at that point could leave on the disk."""
    CHANGES = ("mkdir", "write", "fchmod", "fchown", "fsync", "link", "rename", "unlink")

    def __init__(self, root, stop_after=None, torn=False, kill=False):
        self.root, self.stop_after, self.torn, self.kill = Path(root), stop_after, torn, kill
        self.log, self.dead, self.inside = [], False, False
        self.nameless = set()  # Open files that no directory names. A stop or a power loss leaves nothing of them.
        self.data, self.names = {}, {}  # By inode: synced contents of files, synced entries of directories.
        for path in [self.root, *self.root.rglob("*")]:
            self.sync(path)
        if stop_after == 0:
            self.dead = True

    def __getattr__(self, name):
        return self.wrap(name) if name in self.CHANGES else getattr(os, name)

    def sync(self, path):
        info = os.lstat(path)
        if stat.S_ISDIR(info.st_mode):
            self.names[info.st_ino] = {n: os.lstat(Path(path) / n).st_ino for n in os.listdir(path)}
        elif stat.S_ISREG(info.st_mode):
            self.data[info.st_ino] = (Path(path).read_bytes(), stat.S_IMODE(info.st_mode))

    def open(self, path, flags, mode=0o777, *, dir_fd=None):
        if flags & os.O_TMPFILE == os.O_TMPFILE:
            if self.dead:
                raise Crash()
            self.inside = True
            try:
                fd = os.open(path, flags, mode, dir_fd=dir_fd)
            finally:
                self.inside = False
            self.nameless.add(fd)
            return fd
        if flags & os.O_CREAT:
            return self.change("create", path, lambda: os.open(path, flags, mode, dir_fd=dir_fd))
        return os.open(path, flags, mode, dir_fd=dir_fd)

    def close(self, fd):
        self.nameless.discard(fd)
        os.close(fd)

    def wrap(self, name):
        def call(*args, **options):
            if type(args[0]) is int and args[0] in self.nameless:
                return getattr(os, name)(*args, **options)
            def act():
                if name == "write" and self.torn and len(self.log) + 1 == self.stop_after:
                    return os.write(args[0], args[1][:len(args[1]) // 2])
                result = getattr(os, name)(*args, **options)
                if name == "fsync":
                    self.sync(os.readlink(f"/proc/self/fd/{args[0]}"))
                return result
            what = os.readlink(f"/proc/self/fd/{args[0]}") if type(args[0]) is int else args[0]
            to = args[1] if name in ("rename", "link") else None
            return self.change(name, what, act, to)
        return call

    def change(self, name, what, act, to=None):
        if self.dead:
            raise Crash()
        self.inside = True
        try:
            result = act()
        finally:
            self.inside = False
        self.log.append((name, os.path.basename(str(what)), *([to] if to else [])))
        if len(self.log) == self.stop_after:
            self.dead = True
            if self.kill:
                os.kill(os.getpid(), signal.SIGKILL)
            raise Crash()
        return result

    def losses(self):
        """Every tree that a power loss could leave: each unsynced directory entry may have
        reached the disk or not, on its own, and unsynced file contents are gone."""
        dirs, files, pending = {}, {}, []
        for path in [self.root, *self.root.rglob("*")]:
            info = os.lstat(path)
            if stat.S_ISDIR(info.st_mode):
                dirs[info.st_ino] = {n: os.lstat(path / n).st_ino for n in os.listdir(path)}
            else:
                files[info.st_ino] = stat.S_IMODE(info.st_mode)
        for ino, now in dirs.items():
            old = self.names.get(ino, {})
            pending += [(ino, n) for n in sorted(set(now) | set(old)) if now.get(n) != old.get(n)]
        for kept in itertools.product((False, True), repeat=len(pending)):
            choice = dict(zip(pending, kept))
            target = Path(tempfile.mkdtemp(dir="/tmp/work"))
            linked = {}

            def build(ino, at):
                old, now = self.names.get(ino, {}), dirs.get(ino, {})
                for name in set(old) | set(now):
                    child = (now if choice.get((ino, name), True) else old).get(name)
                    if child is None:
                        continue
                    if child in dirs or child in self.names:
                        (at / name).mkdir(mode=0o700)
                        build(child, at / name)
                    elif child in linked:
                        os.link(linked[child], at / name)
                    else:
                        data, mode = self.data.get(child, (b"", 0o600))
                        (at / name).write_bytes(data)
                        (at / name).chmod(mode)
                        linked[child] = at / name
            build(os.lstat(self.root).st_ino, target)
            yield target


watching = {"disk": None, "unseen": []}


def audit(event, args):
    disk = watching["disk"]
    if disk and not disk.inside:
        writes = event == "open" and type(args[2]) is int and args[2] & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC)
        if writes or event in ("os.mkdir", "os.link", "os.rename", "os.remove", "os.rmdir", "os.chmod", "os.chown", "os.truncate", "os.symlink"):
            watching["unseen"].append((event, args))


sys.addaudithook(audit)


@contextlib.contextmanager
def on(disk):
    """Run the code under test on this disk. Any change that the disk did not see is an error."""
    wb.os = iw.os = osv.os = disk
    watching["disk"] = disk
    try:
        yield disk
    finally:
        wb.os = iw.os = osv.os = os
        watching["disk"] = None
    assert not watching["unseen"], watching["unseen"]


class StandIn(iw.Host):
    """Single-user namespace: every account is its root. Services are flags, except a real proxy."""
    def __init__(self, root, real=False):
        super().__init__(root)
        self.real, self.active, self.calls, self.process, self.inits, self.accounts = real, set(), [], None, 0, []

    def check(self):
        pass

    def account(self, name):
        self.accounts.append(name)
        return 0, 0

    def author_account(self):
        self.accounts.append(osv.AUTHOR)

    def initialize_node(self, argv, password):
        self.inits += 1
        if self.real:
            return self.run([*argv, f"--password-file={password}"], "bee_init_failed")
        keys = self.data / "keys"
        watching["disk"], disk = None, watching["disk"]
        keys.mkdir(mode=0o700, exist_ok=True)
        for name in iw.KEYS:
            if not (keys / name).exists():
                (keys / name).write_text(json.dumps({"address": os.urandom(20).hex()}, separators=(",", ":")))
                (keys / name).chmod(0o600)
        watching["disk"] = disk

    def check_settings(self, argv, ids):
        if self.real:
            self.run(argv, "proxy_settings_refused", seconds=30)  # The namespace has no second user to become.

    def systemctl(self, *args, allow=(0,), seconds=120):
        unit = args[-1].removesuffix(".service")
        if args[0] == "is-active":
            return "active" if unit in self.active else "inactive"
        self.calls.append(args)
        if args[0] == "restart":
            if unit == iw.PROXY:
                self.starting_proxy()
            self.active.add(unit)
        return ""

    def starting_proxy(self):
        # Read the disk at the moment of the start, whoever caused it.
        assert (self.state / "binding-file.json").read_bytes() == marker("created"), "started before the marker"
        assert wb.valid_bindings((self.bindings / "batch-bindings.json").read_bytes()), "started without a binding file"
        if self.real:
            self.stop_proxy()
            self.process = subprocess.Popen([self.library / "node", self.library / "bee-proxy.mjs", self.etc / "public.json"])

    def stop_proxy(self):
        if self.process:
            self.process.kill()
            self.process.wait()

    def listening(self, port):
        if self.real and port == 17633:
            return super().listening(port)
        return {1633: iw.BEE, 443: iw.TLS, 17633: iw.PROXY}.get(port) in self.active


def fresh():
    root = Path(tempfile.mkdtemp(dir="/tmp/work"))
    for name in ("var/lib", "etc/systemd/system", "opt"):
        (root / name).mkdir(parents=True)
    return root


def step(root, **choices):
    """Only the binding file step, with the state directory it needs."""
    setup = iw.Setup(StandIn(root), {**CHOICES, **choices}, TOOLS)
    setup.root = setup.proxy = (0, 0)
    setup.state = setup.directory(setup.h.state, setup.root, 0o700)
    try:
        setup.binding_file()
    finally:
        os.close(setup.state)


def place(root, state=None, binding=None):
    host = iw.Host(root)
    if state is not None:
        host.state.mkdir(mode=0o700)
        (host.state / "binding-file.json").write_bytes(state)
        (host.state / "binding-file.json").chmod(0o600)
    if binding is not None:
        host.bindings.mkdir(mode=0o700)
        (host.bindings / "batch-bindings.json").write_bytes(binding)
        (host.bindings / "batch-bindings.json").chmod(0o600)
    return host


def picture(root):
    """Everything that a write would change, times and inodes included."""
    rows = {}
    for path in sorted(Path(root).rglob("*")):
        i = path.lstat()
        rows[str(path)] = (i.st_ino, i.st_mode, i.st_uid, i.st_nlink, i.st_mtime_ns, i.st_ctime_ns, path.read_bytes() if path.is_file() else None)
    return rows


class Case(unittest.TestCase):
    def setUp(self):
        shutil.rmtree("/tmp/work", ignore_errors=True)
        os.mkdir("/tmp/work")

    def stops(self, code, action):
        with self.assertRaises(wb.Stop) as caught:
            action()
        self.assertEqual(caught.exception.report.get("error"), code)
        return caught.exception.report

    def left_alone_by_updates(self, host):
        """test/web2-system-updates.test.ts shows what the real needrestart makes of the rule."""
        rule = host.needrestart / "conf.d" / osv.RULES_FILE
        self.assertEqual((rule.read_text(), stat.S_IMODE(rule.stat().st_mode)), (osv.RULES, 0o644))
        self.assertEqual(stat.S_IMODE(rule.parent.stat().st_mode), 0o755)

    def finished(self, root, binding=EMPTY):
        host = iw.Host(root)
        self.assertEqual((host.state / "binding-file.json").read_bytes(), marker("created"))
        self.assertEqual(os.listdir(host.bindings), ["batch-bindings.json"])
        info = (host.bindings / "batch-bindings.json").lstat()
        self.assertEqual((host.bindings / "batch-bindings.json").read_bytes(), binding)
        self.assertEqual((stat.S_IMODE(info.st_mode), info.st_nlink), (0o600, 1))
        self.assertEqual(stat.S_IMODE(host.bindings.lstat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(host.state.lstat().st_mode), 0o700)


class MarkerTable(Case):
    def test_row_1_no_marker_and_no_file_makes_both_marker_first(self):
        root = fresh()
        with on(Disk(root)) as disk:
            step(root)
        self.finished(root)
        want = [("create", ".binding-file.json.new"), ("fsync", ".binding-file.json.new"),
                ("rename", ".binding-file.json.new", "binding-file.json"), ("fsync", "pirate-writer-setup"),
                ("mkdir", "pirate-writer-bindings"), ("fsync", "lib"),
                ("create", "batch-bindings.json.install"), ("fsync", "batch-bindings.json.install"),
                ("link", "batch-bindings.json.install", "batch-bindings.json"), ("unlink", "batch-bindings.json.install"),
                ("fsync", "pirate-writer-bindings"),
                ("create", ".binding-file.json.new"), ("fsync", ".binding-file.json.new"),
                ("rename", ".binding-file.json.new", "binding-file.json"), ("fsync", "pirate-writer-setup")]
        seen = [row for row in disk.log if row[0] not in ("write", "fchmod", "fchown")]
        self.assertEqual(seen[seen.index(want[0]):], want)

    def test_row_1_an_empty_directory_is_no_file(self):
        root = fresh()
        iw.Host(root).bindings.mkdir(mode=0o755)
        step(root)
        self.finished(root)

    def test_row_2_creating_and_no_file_finishes(self):
        root = fresh()
        place(root, marker("creating"))
        step(root)
        self.finished(root)

    def test_row_2_creating_and_exactly_empty_finishes_with_the_same_file(self):
        root = fresh()
        host = place(root, marker("creating"), EMPTY)
        before = (host.bindings / "batch-bindings.json").stat().st_ino
        step(root)
        self.finished(root)
        self.assertEqual((host.bindings / "batch-bindings.json").stat().st_ino, before)

    def test_row_2_creating_and_anything_else_stops_and_keeps_it(self):
        for data in (BOUND, b"", b"{", b"{}", EMPTY[:-1], EMPTY.replace(b"/1", b"/2"), EMPTY + EMPTY, b"\xff"):
            with self.subTest(data=data):
                root = fresh()
                host = place(root, marker("creating"), data)
                before = picture(host.bindings)
                self.stops("binding_file_not_empty", lambda: step(root))
                self.assertEqual(picture(host.bindings), before)
                self.assertEqual((host.state / "binding-file.json").read_bytes(), marker("creating"))

    def test_row_2_creating_and_a_file_the_proxy_left_stops(self):
        root = fresh()
        host = place(root, marker("creating"), EMPTY)
        (host.bindings / "batch-bindings.json.next").write_bytes(BOUND)
        before = picture(host.bindings)
        self.stops("binding_file_history_unknown", lambda: step(root))
        self.assertEqual(picture(host.bindings), before)

    def test_row_3_created_and_valid_changes_nothing_at_all(self):
        for data in (BOUND, EMPTY, EMPTY + b"\n"):
            with self.subTest(data=data):
                root = fresh()
                host = place(root, marker("created"), data)
                before = picture(host.bindings), picture(host.state)
                step(root)
                self.assertEqual((picture(host.bindings), picture(host.state)), before)

    def test_row_4_created_and_missing_stops_and_never_makes_it_again(self):
        for directory in (False, True):
            with self.subTest(directory=directory):
                root = fresh()
                host = place(root, marker("created"))
                if directory:
                    host.bindings.mkdir(mode=0o700)
                for _ in range(2):
                    report = self.stops("binding_file_lost", lambda: step(root))
                    self.assertIn("Lost or damaged binding file", report["recovery"])
                    self.assertFalse((host.bindings / "batch-bindings.json").exists())
                    self.assertEqual(host.bindings.exists(), directory)
        # The place that the message names must exist.
        self.assertIn("\n## Lost or damaged binding file\n", (HERE / "README.md").read_text())

    def test_row_4_created_and_invalid_contents_stop_and_stay(self):
        def changed(**change):
            return json.dumps({"schema": "pirate.bee-proxy-batch-bindings/1", "bindings": {BATCH: {**ROW, **change}}}).encode()
        twice = BOUND.strip()[:-2] + b"," + BOUND.strip().split(b'"bindings":{')[1]
        bad = {"nothing": b"", "not JSON": b"{", "cut short": BOUND[:-9], "bytes": b"\xff\xfe", "list": b"[]", "null": b"null",
               "wrong schema": BOUND.replace(b"bindings/1", b"bindings/2"), "no bindings": b'{"schema":"pirate.bee-proxy-batch-bindings/1"}',
               "extra key": BOUND.replace(b'{"schema"', b'{"x":1,"schema"'), "bindings list": EMPTY.replace(b"{}", b"[]"),
               "short batch": BOUND.replace(b"1" * 64, b"1" * 63), "same batch twice": twice, "bad site": changed(site="A"),
               "site number": changed(site=1), "zero owner": changed(feedOwner="0" * 40), "bad date": changed(boundAtUtc="2026-02-30T00:00:00.000Z"),
               "leap second": changed(boundAtUtc="2026-12-31T23:59:60.000Z"), "extra field": changed(x=1), "deep": b"[" * 100000}
        for name, data in bad.items():
            with self.subTest(name):
                root = fresh()
                host = place(root, marker("created"), data)
                before = picture(host.bindings)
                self.stops("binding_file_invalid", lambda: step(root))
                self.assertEqual(picture(host.bindings), before)

    def test_row_4_created_and_an_unsound_file_or_directory_stops(self):
        def link(file):
            os.rename(file, file.parent.parent / "elsewhere")
            os.symlink(file.parent.parent / "elsewhere", file)

        def move(file):
            os.rename(file.parent, file.parent.parent / "moved")
            os.symlink(file.parent.parent / "moved", file.parent)
        faults = {"binding_file_invalid": [lambda f: f.chmod(0o644), lambda f: os.link(f, f.parent / "second"), link,
                                           lambda f: f.parent.chmod(0o755), lambda f: (f.unlink(), os.mkfifo(f, 0o600)),
                                           lambda f: f.write_bytes(BOUND + b" " * 1024 ** 2)],
                  "binding_file_lost": [move]}
        for code, rows in faults.items():
            for number, fault in enumerate(rows):
                with self.subTest(code=code, number=number):
                    root = fresh()
                    host = place(root, marker("created"), BOUND)
                    fault(host.bindings / "batch-bindings.json")
                    self.stops(code, lambda: step(root))

    def test_row_4_a_retained_batch_in_the_file_is_invalid(self):
        root = fresh()
        place(root, marker("created"), BOUND)
        self.stops("binding_file_invalid", lambda: step(root, retainedBatches=[BATCH]))

    def test_row_5_no_marker_and_a_file_stops_without_a_marker(self):
        for data in (BOUND, EMPTY, b"{"):
            with self.subTest(data=data):
                root = fresh()
                host = place(root, binding=data)
                before = picture(host.bindings)
                self.stops("binding_file_history_unknown", lambda: step(root))
                self.assertEqual(picture(host.bindings), before)
                self.assertEqual(os.listdir(host.state), [])

    def test_row_5_a_link_or_leftover_in_place_of_the_file_is_unknown_too(self):
        for kind in ("proxy leftover", "dangling link", "directory link"):
            with self.subTest(kind):
                root = fresh()
                host = iw.Host(root)
                if kind == "directory link":
                    os.symlink(root / "opt", host.bindings)
                else:
                    host.bindings.mkdir(mode=0o700)
                    if kind == "dangling link":
                        os.symlink("nowhere", host.bindings / "batch-bindings.json")
                    else:
                        (host.bindings / "batch-bindings.json.next").write_bytes(BOUND)
                self.stops("binding_file_history_unknown", lambda: step(root))
                self.assertEqual(os.listdir(host.state), [])

    def test_a_damaged_marker_stops(self):
        for data in (b"", b"{}", marker("done"), marker("created")[:-1]):
            with self.subTest(data=data):
                root = fresh()
                host = place(root, data)
                self.stops("binding_marker_invalid", lambda: step(root))
                self.assertFalse(host.bindings.exists())

    def test_a_file_that_appears_during_the_step_is_never_replaced(self):
        root = fresh()

        class Late(Disk):
            def __getattr__(self, name):
                if name == "link":
                    path = iw.Host(root).bindings / "batch-bindings.json"
                    watching["disk"] = None
                    path.write_bytes(BOUND)
                    watching["disk"] = self
                return super().__getattr__(name)
        with on(Late(root)):
            self.stops("binding_file_history_unknown", lambda: step(root))
        self.assertEqual((iw.Host(root).bindings / "batch-bindings.json").read_bytes(), BOUND)


class Interruptions(Case):
    """`stop_after=n` ends the process right after its n-th change. 0 is before the first."""
    def crash(self, root, **options):
        with on(Disk(root, **options)) as disk:
            try:
                step(root)
            except Crash:
                return disk
        return None

    def recovers(self, root):
        step(root)
        self.finished(root)
        # From here on the proxy may record a batch. No later run may touch it.
        path = iw.Host(root).bindings / "batch-bindings.json"
        path.write_bytes(BOUND)
        before = picture(iw.Host(root).bindings)
        step(root)
        self.assertEqual(picture(iw.Host(root).bindings), before)

    def points(self, torn=False):
        for n in itertools.count():
            root = fresh()
            disk = self.crash(root, stop_after=n, torn=torn)
            if not disk:
                return
            yield n, root, disk

    def test_a_stop_after_every_write_finishes_on_the_next_run(self):
        steps = []
        for n, root, disk in self.points():
            with self.subTest(after=disk.log[-1:] or "nothing"):
                self.recovers(root)
                steps = disk.log
        self.assertGreater(len(steps), 20)
        print("\nboundaries covered:", *(" ".join(row) for row in steps), sep="\n  ")

    def test_a_real_kill_after_every_write_finishes_on_the_next_run(self):
        for n in itertools.count(1):
            root = fresh()
            child = os.fork()
            if not child:
                self.crash(root, stop_after=n, kill=True)
                os._exit(0)
            status = os.waitpid(child, 0)[1]
            if not os.WIFSIGNALED(status):
                break
            self.assertEqual(os.WTERMSIG(status), signal.SIGKILL)
            with self.subTest(after=n):
                self.recovers(root)
        self.assertGreater(n, 20)

    def test_a_write_cut_in_half_finishes_on_the_next_run(self):
        cut = 0
        for n, root, disk in self.points(torn=True):
            if disk.log[-1:] and disk.log[-1][0] == "write":
                cut += 1
                self.recovers(root)
        self.assertEqual(cut, 3)

    def test_a_power_loss_after_every_write_finishes_whatever_reached_the_disk(self):
        trees = 0
        for n, root, disk in self.points():
            for tree in disk.losses():
                trees += 1
                with self.subTest(after=disk.log[-1:], tree=trees):
                    self.recovers(tree)
        print("\npower loss trees recovered:", trees)

    def test_a_second_stop_during_recovery_finishes_too(self):
        runs = 0
        for n, root, disk in self.points():
            for tree in [root, *disk.losses()]:
                for m in itertools.count():
                    copy = Path(tempfile.mkdtemp(dir="/tmp/work"))
                    subtree(tree, copy)
                    again = self.crash(copy, stop_after=m)
                    if not again:
                        break
                    for last in [copy, *again.losses()]:
                        runs += 1
                        self.recovers(last)
                    shutil.rmtree(copy)
            shutil.rmtree("/tmp/work")
            os.mkdir("/tmp/work")
        print("\ndouble interruptions recovered:", runs)

    def test_a_loss_after_completion_is_never_mistaken_for_an_interruption(self):
        root = fresh()
        with on(Disk(root)) as disk:
            step(root)
        for tree in disk.losses():
            (iw.Host(tree).bindings / "batch-bindings.json").unlink()
            self.stops("binding_file_lost", lambda: step(tree))

    def test_an_existing_binding_survives_a_stop_after_any_write(self):
        for state, code in (("created", None), ("creating", "binding_file_not_empty"), (None, "binding_file_history_unknown")):
            for n in itertools.count():
                root = fresh()
                host = place(root, marker(state) if state else None, BOUND)
                before = picture(host.bindings)
                stopped = None
                try:
                    stopped = self.crash(root, stop_after=n)
                except wb.Stop as stop:
                    self.assertEqual(stop.report["error"], code)
                self.assertEqual(picture(host.bindings), before)
                if not stopped:
                    break


def subtree(source, target):
    """Copy, keeping hard links and modes."""
    seen = {}
    for path in sorted(source.rglob("*")):
        to = target / path.relative_to(source)
        ino = path.lstat().st_ino
        if path.is_dir():
            to.mkdir(mode=0o700)
        elif ino in seen:
            os.link(seen[ino], to)
        else:
            shutil.copy2(path, to)
            seen[ino] = to


class WholeInstallation(Case):
    @classmethod
    def setUpClass(cls):
        # Small synthetic programs for the cases that stop the installer many times.
        cls.small = Path("/tmp/small")
        cls.small.mkdir()
        cls.pins = {}
        for name in iw.PROGRAMS:
            (cls.small / name).write_bytes(name.encode())
            cls.pins[name] = hashlib.sha256(name.encode()).hexdigest()

    def setUp(self):
        super().setUp()
        self.real_pins = iw.PROGRAMS
        self.addCleanup(setattr, iw, "PROGRAMS", self.real_pins)

    def install(self, host, sites=True, payload=None, **change):
        return iw.Setup(host, {**CHOICES, **({"sites": [SITE]} if sites else {}), **change}, payload or self.small).main()

    def started(self, host):
        return ("restart", iw.PROXY + ".service") in host.calls

    def test_the_proxy_never_starts_when_the_binding_step_stops(self):
        iw.PROGRAMS = self.pins
        for state, data in ((marker("creating"), BOUND), (marker("created"), None), (marker("created"), b"{"), (None, BOUND), (b"{}", None)):
            with self.subTest(state=state, data=data):
                root = fresh()
                place(root, state, data)
                host = StandIn(root)
                with self.assertRaises(wb.Stop):
                    self.install(host)
                self.assertEqual(host.calls, [])
                self.assertFalse((host.system / "pirate-writer-proxy.service").exists())

    def test_a_file_lost_during_the_run_stops_before_the_proxy(self):
        iw.PROGRAMS = self.pins
        host = StandIn(fresh())
        first = host.initialize_node
        host.initialize_node = lambda *args: (first(*args), (host.bindings / "batch-bindings.json").unlink())
        self.stops("binding_file_lost", lambda: self.install(host))
        self.assertFalse(self.started(host))

    def test_a_stop_after_every_write_of_the_whole_run_keeps_key_and_order(self):
        iw.PROGRAMS = self.pins
        for n in itertools.count():
            root = fresh()
            host = StandIn(root)
            with on(Disk(root, stop_after=n)) as disk:
                try:
                    self.install(host)
                    break
                except Crash:
                    pass
            key = host.data / "keys/swarm.key"
            before = key.read_bytes() if key.exists() else None
            with self.subTest(after=disk.log[-1:]):
                result = self.install(host)  # StandIn checks the disk at each start of the proxy.
                self.assertTrue(self.started(host))
                self.finished(root)
                self.assertEqual(result["public"]["paidOwner"], "0x" + json.loads(key.read_bytes())["address"])
                if before is not None:
                    self.assertEqual(key.read_bytes(), before)
                host.calls.clear()
                self.assertEqual(self.install(host), result)
                self.assertEqual(host.calls, [])  # Nothing changed, so no broadcast is cut.
        self.assertGreater(n, 60)
        print("\nwhole-run boundaries covered:", n)

    def test_a_lost_key_or_password_stops_instead_of_making_a_new_node(self):
        iw.PROGRAMS = self.pins
        for lost, code in (("keys/swarm.key", "node_identity_lost"), ("keys/pss.key", "node_identity_lost"),
                           ("keys", "node_identity_lost"), ("password", "node_password_lost")):
            with self.subTest(lost):
                host = StandIn(fresh())
                self.install(host)
                path = host.etc / "bee.password" if lost == "password" else host.data / lost
                shutil.rmtree(path) if path.is_dir() else path.unlink()
                host.calls.clear()
                self.stops(code, lambda: self.install(host))
                self.assertEqual((host.inits, host.calls), (1, []))

    def test_a_wrong_or_missing_program_is_never_installed(self):
        iw.PROGRAMS = {**self.pins, "node": "0" * 64}
        host = StandIn(fresh())
        self.stops("payload_digest_mismatch", lambda: self.install(host))
        self.assertFalse((host.library / "node").exists())
        self.assertEqual(host.calls, [])
        self.stops("payload_file_missing", lambda: self.install(StandIn(fresh()), payload="/tmp/work"))

    def test_choices_that_could_reach_a_unit_or_caddyfile_are_refused(self):
        path = Path("/tmp/work/choices.json")
        good = json.dumps({**CHOICES, "sites": [SITE]}, indent=2)
        path.write_text(good)
        self.assertEqual(iw.load_choices(path)["writerHost"], "writer.example.test")
        bad = [good.replace("writer.example.test", v) for v in ("a.test {", "*.example.test", "gateway.example.test", "A.test", "a.test\\n")]
        bad += [good.replace("https://rpc.example.test/synthetic-key", v) for v in ("http://a.test", "https://a.test/\\nX=1", "https://a:b@c.test", "https://a.test/ x")]
        bad += [good.replace('"sites"', '"site"'), good.replace("{", '{"writerHost": "b.test",', 1), "[]", "{", good + " " * 16384]
        for text in bad:
            with self.subTest(text[:80]):
                path.write_text(text)
                self.stops("choices_invalid", lambda: iw.load_choices(path))

    @unittest.skipUnless((TOOLS / "bee").exists(), "needs the real Bee, Caddy and Node of run-installer-offline.sh")
    def test_real_programs_from_first_run_to_upload_check_and_loss(self):
        """The packaged Bee, Node, Caddy and proxy. Only systemd, accounts and Bee's network are stood in."""
        root = fresh()
        host = StandIn(root, real=True)
        self.addCleanup(host.stop_proxy)
        with self.assertRaises(wb.Stop) as caught:
            self.install(host, sites=False, payload=TOOLS)
        self.assertEqual(caught.exception.status, 3)
        report = caught.exception.report
        address = "0x" + json.loads((host.data / "keys/swarm.key").read_bytes())["address"]
        self.assertEqual(report, {"status": "awaiting_site", "public": {"swarmNodeUrl": "https://writer.example.test",
                                  "swarmGatewayUrl": "https://gateway.example.test", "paidOwner": address}})
        self.assertRegex(address, "^0x[0-9a-f]{40}$")
        self.assertIsNone(host.process)
        self.finished(root)
        # The proxy itself refuses bad sites, before anything is started.
        self.stops("proxy_settings_refused", lambda: iw.Setup(host, {**CHOICES, "sites": [{**SITE, "serviceIP": "nowhere"}]}, TOOLS).main())
        self.assertIsNone(host.process)
        self.assertEqual(self.install(host, payload=TOOLS)["public"], report["public"])
        self.assertEqual(host.inits, 1)

        class Bee(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, *args):
                pass
        bee = http.server.ThreadingHTTPServer(("127.0.0.1", 1633), Bee)
        threading.Thread(target=bee.serve_forever, daemon=True).start()
        self.addCleanup(bee.server_close)
        self.addCleanup(bee.shutdown)

        def upload(connection, **extra):
            connection.request("POST", "/bzz?name=init.m4s", b"x", {"Host": "writer.example.test", "Content-Type": "video/mp4",
                               "Authorization": "Bearer " + TOKEN, "Swarm-Postage-Batch-Id": "2" * 64, **extra})
            return connection.getresponse().status

        def direct():
            return upload(http.client.HTTPConnection("127.0.0.1", 17633, timeout=10), **{"X-Real-IP": "127.0.0.1"})
        self.assertEqual(direct(), 403)  # The store is sound and writable, and Bee does not know the batch.

        # The real Caddy with the generated file. Only the certificate authority differs.
        text = (host.etc / "Caddyfile").read_text()
        local = text.replace("issuer acme {\n\t\t\tdir https://acme-v02.api.letsencrypt.org/directory\n\t\t}", "issuer internal")
        self.assertNotEqual(local, text)
        environment = {"HOME": "/tmp/work", "PATH": "/usr/bin:/bin"}
        for number, body in enumerate((text, local)):
            Path(f"/tmp/work/Caddyfile{number}").write_text(body)
        subprocess.run([TOOLS / "caddy", "validate", "--config", "/tmp/work/Caddyfile0", "--adapter", "caddyfile"], check=True,
                       env=environment, capture_output=True)
        caddy = subprocess.Popen([TOOLS / "caddy", "run", "--config", "/tmp/work/Caddyfile1", "--adapter", "caddyfile"],
                                 env=environment, stderr=subprocess.DEVNULL)
        self.addCleanup(caddy.wait)
        self.addCleanup(caddy.kill)
        context = ssl._create_unverified_context()

        def through(**extra):
            deadline = time.monotonic() + 30
            while True:
                try:
                    raw = context.wrap_socket(socket.create_connection(("127.0.0.1", 443), 10), server_hostname="writer.example.test")
                    break
                except OSError:
                    if time.monotonic() > deadline:
                        raise
                    time.sleep(0.2)
            connection = http.client.HTTPSConnection("writer.example.test", timeout=10)
            connection.sock = raw
            return upload(connection, **extra)
        self.assertEqual(through(), 403)
        self.assertEqual(through(**{"X-Real-IP": "192.0.2.1"}), 403)  # Caddy replaced the false address.

        # Lose the file. The proxy refuses, the installer stops, and neither makes a new one.
        (host.bindings / "batch-bindings.json").unlink()
        self.assertEqual(direct(), 503)
        self.assertEqual(through(**{"X-Real-IP": "192.0.2.1"}), 503)  # 503, not 403: Caddy's address was accepted.
        calls = list(host.calls)
        self.stops("binding_file_lost", lambda: self.install(host, payload=TOOLS))
        self.assertEqual(host.calls, calls)
        self.assertEqual(os.listdir(host.bindings), [])

    def test_the_command_prints_public_values_only(self):
        iw.PROGRAMS = self.pins
        host = StandIn(fresh())
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            print(json.dumps(self.install(host)))
        for private in ("synthetic-key", (host.etc / "bee.password").read_text(), SITE["serviceHash"]):
            self.assertNotIn(private, out.getvalue())
        for name in ("bee.password", "bee.env"):
            self.assertEqual(stat.S_IMODE((host.etc / name).stat().st_mode), 0o600)
        for unit in host.system.iterdir():
            self.assertNotIn("synthetic-key", unit.read_text())

    def test_systemd_accepts_the_units(self):
        iw.PROGRAMS = self.pins
        host = StandIn(fresh())
        self.install(host)
        for name in iw.PROGRAMS:
            (host.library / name).chmod(0o755)
        for name in (iw.BEE, iw.TLS, iw.PROXY):
            text = (host.system / f"{name}.service").read_text()
            done = subprocess.run(["/usr/bin/systemd-analyze", "verify", "--man=no", host.system / f"{name}.service"], capture_output=True, text=True)
            self.assertEqual((done.returncode, done.stderr), (0, ""), text)
        self.left_alone_by_updates(host)


class Beside(StandIn):
    """A server with a site. The disk is a small file, and mounting it a flag that a reboot would clear."""
    def __init__(self, root, free=100 * osv.GIB, memory=8 * osv.GIB):
        super().__init__(root)
        self.free, self.total, self.up, self.disks, self.rules, self.answers = free, memory, False, 0, False, {}

    def room(self, path):
        return self.free

    def memory(self):
        return self.total

    def mounted(self):
        return self.up

    def make_disk(self, path):
        self.disks += 1
        watching["disk"], disk = None, watching["disk"]
        Path(path).write_bytes(b"disk")
        watching["disk"] = disk

    def limited(self):
        return self.rules

    def limit(self):
        self.rules = True

    def ask(self, path):
        return self.answers.get(path)

    def systemctl(self, *args, allow=(0,), seconds=120):
        if args[0] == "start" and args[1].endswith(".mount"):
            self.up = True
        return super().systemctl(*args, allow=allow, seconds=seconds)


class BesideSite(Case):
    """One server for both. What Docker, a real mount and a real boot do is for the test server."""
    SITE = "club.example.test"

    def setUp(self):
        super().setUp()
        self.small = Path("/tmp/work/small")
        self.small.mkdir()
        real = iw.PROGRAMS
        self.addCleanup(setattr, iw, "PROGRAMS", real)
        for name in real:
            (self.small / name).write_bytes(name.encode())
        iw.PROGRAMS = {name: hashlib.sha256(name.encode()).hexdigest() for name in real}
        (self.small / "caddy").unlink()  # Not needed: the site has its own.

    def install(self, host, **change):
        return iw.Setup(host, {**CHOICES, "site": self.SITE, "lineMbit": 500, **change}, self.small).main()

    def waits(self, host):
        with self.assertRaises(wb.Stop) as caught:
            self.install(host)
        self.assertEqual(caught.exception.report["status"], "awaiting_site")
        return caught.exception.report

    def entry(self, host, **change):
        path = Path("/tmp/work/entry.json")
        path.write_text(json.dumps({"site": self.SITE, "origin": "https://" + self.SITE, "serviceIP": "203.0.113.10",
                                    "serviceHash": SITE["serviceHash"], "feedOwner": "0x" + OWNER, **change}))
        return path

    def joined(self, host):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(osv.command(["--site", str(self.entry(host))], host, iw.Setup, iw.load_choices), 0)
        self.assertNotIn("synthetic-key", out.getvalue())
        return json.loads(out.getvalue())

    def test_the_site_keeps_its_ports_and_the_writer_waits_behind_it(self):
        host = Beside(fresh())
        report = self.waits(host)
        self.assertIn("can take 20 minutes", report["say"])
        self.assertFalse((host.system / "pirate-writer-tls.service").exists())
        self.assertFalse((host.library / "caddy").exists())
        self.assertEqual(self.joined(host)["public"], report["public"])
        settings = json.loads((host.etc / "public.json").read_bytes())
        self.assertEqual(settings["sites"], [{"id": "club-example-test", "serviceIP": "203.0.113.10", "serviceHash": SITE["serviceHash"],
                                              "feedOwner": OWNER, "allowedOrigins": ["https://" + self.SITE]}])
        for name in (iw.BEE, iw.PROXY):
            unit = (host.system / f"{name}.service").read_text()
            self.assertIn("After=network-online.target pirate-web2-club-example-test.service\n", unit)
            self.assertNotRegex(unit, "(Requires|BindsTo|Wants)=[^\n]*pirate-web2")
            self.assertIn("Slice=piratewriter.slice\n", unit)
        # A site that was wiped and made again has another feed and token.
        with contextlib.redirect_stdout(io.StringIO()):
            osv.command(["--site", str(self.entry(host, feedOwner="b" * 40))], host, iw.Setup, iw.load_choices)
        self.assertEqual(json.loads((host.etc / "public.json").read_bytes())["sites"][0]["feedOwner"], "b" * 40)
        self.assertEqual((host.inits, host.disks), (1, 1))
        host.calls.clear()
        self.install(host)  # The first command again, now with a known site.
        self.assertNotIn("restart", [call[0] for call in host.calls])
        self.stops("site_entry_invalid", lambda: osv.command(["--site", str(self.entry(host, site="other.example.test"))], host, iw.Setup, iw.load_choices))

    def test_the_viewers_leave_the_site_a_quarter_of_the_line(self):
        host, path = Beside(fresh()), Path("/tmp/work/choices.json")
        self.waits(host)
        self.joined(host)
        viewers = json.loads((host.etc / "public.json").read_bytes())["viewerMbit"]
        self.assertEqual(viewers, 335)  # Of 500, with 40 more for Bee itself.
        for change in ({}, {"lineMbit": 99}, {"lineMbit": 100001}, {"lineMbit": "500"}, {"lineMbit": 500.5}, {"lineMbit": True}):
            with self.subTest(change):
                path.write_text(json.dumps({**CHOICES, "site": self.SITE, **change}))
                self.stops("choices_invalid", lambda: iw.load_choices(path))
        for site in ("club.77c", "club.jazleeuw"):  # A Handshake ending may hold digits.
            path.write_text(json.dumps({**CHOICES, "site": site, "lineMbit": 500}))
            self.assertEqual(iw.load_choices(path)["site"], site)
        for site in ("club.7", "club.0x1", "192.0.2.1"):
            path.write_text(json.dumps({**CHOICES, "site": site, "lineMbit": 500}))
            self.stops("choices_invalid", lambda: iw.load_choices(path))
        path.write_text(json.dumps({**CHOICES, "lineMbit": 500}))  # A server of its own has no site to protect.
        self.stops("choices_invalid", lambda: iw.load_choices(path))

    def test_names_left_out_exist_only_inside_the_server(self):
        host, path = Beside(fresh()), Path("/tmp/work/choices.json")
        base = {"gnosisRpcUrl": CHOICES["gnosisRpcUrl"], "site": self.SITE, "lineMbit": 500}
        path.write_text(json.dumps(base))
        for _ in range(2):  # The second run reads the choices that the first one kept.
            with self.assertRaises(wb.Stop) as caught:
                iw.Setup(host, iw.load_choices(path), self.small).main()
            self.assertEqual(caught.exception.report["public"]["swarmNodeUrl"], "https://writer." + self.SITE)
            self.assertEqual(json.loads((host.etc / osv.CHOICES).read_bytes()), base)
            path = host.etc / osv.CHOICES
        self.assertEqual(osv.status(host)["names"], "inside")
        self.joined(host)
        settings = json.loads((host.etc / "public.json").read_bytes())
        self.assertEqual((settings["writerHost"], settings["gatewayHost"]), ("writer." + self.SITE, "gateway." + self.SITE))
        named = Beside(fresh())
        self.waits(named)
        self.assertNotIn("names", osv.status(named))
        path = Path("/tmp/work/choices.json")
        for change in ({"writerHost": "writer.example.test"}, {"gatewayHost": "gateway.example.test"}, {"namesInside": True}):
            with self.subTest(change):
                path.write_text(json.dumps({**base, **change}))
                self.stops("choices_invalid", lambda: iw.load_choices(path))
        path.write_text(json.dumps({"gnosisRpcUrl": CHOICES["gnosisRpcUrl"]}))  # A server of its own has to be found.
        self.stops("choices_invalid", lambda: iw.load_choices(path))

    def test_the_author_account_comes_first_and_never_shares_its_number(self):
        host, path = Beside(fresh()), Path("/tmp/work/choices.json")
        path.write_text(json.dumps({"gnosisRpcUrl": CHOICES["gnosisRpcUrl"], "site": self.SITE, "lineMbit": 500}))
        with self.assertRaises(wb.Stop) as caught:
            iw.Setup(host, iw.load_choices(path), self.small).main()
        self.assertEqual(caught.exception.report["status"], "awaiting_site")
        self.assertEqual(host.accounts[:3], [osv.AUTHOR, iw.BEE, iw.PROXY])
        # An ordinary site never uses the account, so a taken number cannot stop its writer or an update of it.
        ordinary = Beside(fresh())
        for _ in range(2):
            self.waits(ordinary)
        self.assertNotIn(osv.AUTHOR, ordinary.accounts)
        with contextlib.suppress(wb.Stop):  # There is no site here to make a right for. The account still comes first.
            iw.Setup(ordinary, {**CHOICES, "site": self.SITE, "lineMbit": 500}, self.small).reserve_playback(self.SITE, "203.0.113.10", "/tmp/work/no-site")
        self.assertEqual(ordinary.accounts[-1], osv.AUTHOR)
        alone = StandIn(fresh())
        with contextlib.suppress(wb.Stop):
            iw.Setup(alone, dict(CHOICES), self.small).main()
        self.assertNotIn(osv.AUTHOR, alone.accounts)

        users, groups, made = [], [], []
        row = lambda name, uid=986, gid=986, shell="/usr/sbin/nologin": SimpleNamespace(pw_name=name, pw_uid=uid, pw_gid=gid, pw_shell=shell)
        group = lambda name, gid=986: SimpleNamespace(gr_name=name, gr_gid=gid)
        class Accounts(iw.Host):
            def run(self, argv, code, **options):
                made.append(argv)
                users.append(row(argv[-1]))
                groups.append(group(argv[-1]))
        find = lambda rows, key, value: next(r for r in rows if getattr(r, key) == value)
        with mock.patch.object(osv, "pwd", SimpleNamespace(getpwall=lambda: users, getpwnam=lambda n: find(users, "pw_name", n))), \
                mock.patch.object(osv, "grp", SimpleNamespace(getgrall=lambda: groups, getgrgid=lambda n: find(groups, "gr_gid", n))):
            for _ in range(2):
                Accounts("/tmp/work").author_account()
            self.assertEqual(len(made), 1)
            self.assertEqual(made[0][made[0].index("--uid") + 1], "986")
            good = group(osv.AUTHOR)
            for users[:], groups[:] in (([row("docker")], [good]), ([], [group("docker")]), ([row(osv.AUTHOR, uid=985)], [good]),
                                        ([row(osv.AUTHOR, gid=100)], [good]), ([row(osv.AUTHOR, shell="/bin/bash")], [good]),
                                        ([row(osv.AUTHOR), row("other")], [good]), ([row(osv.AUTHOR)], [good, group("other")])):
                with self.subTest([*users, *groups]):
                    self.stops("author_account_taken", Accounts("/tmp/work").author_account)
            self.assertEqual(len(made), 1)

    def test_a_server_that_is_too_small_is_refused_before_a_key_exists(self):
        for change, code in (({"memory": 4 * osv.GIB}, "server_too_small"), ({"free": 26 * osv.GIB - 1}, "disk_space_insufficient")):
            host = Beside(fresh(), **change)
            self.stops(code, lambda: self.install(host))
            self.assertEqual((host.inits, host.disks, host.calls), (0, 0, []))
        self.waits(Beside(fresh(), free=26 * osv.GIB))  # 8 for the writer, 13 and 5 for setup.
        host = Beside(fresh(), free=21 * osv.GIB)  # Enough once the site has taken its own part.
        (host.system / "pirate-web2-club-example-test.service").write_text("")
        self.waits(host)

    def test_a_stop_after_every_write_keeps_one_key(self):
        for n in itertools.count():
            root = fresh()
            host = Beside(root)
            with on(Disk(root, stop_after=n)) as disk:
                try:
                    self.install(host)
                except Crash:
                    pass
                except wb.Stop:
                    break
            key = host.data / "keys/swarm.key"
            before = key.read_bytes() if key.exists() else None
            with self.subTest(after=disk.log[-1:]):
                public = self.waits(host)["public"]
                self.assertEqual(self.joined(host)["public"], public)
                self.finished(root)
                if before is not None:
                    self.assertEqual(key.read_bytes(), before)
        self.assertGreater(n, 60)

    def renewal(self, text):
        """Another release's proxy in a folder of its own, as an upgrade makes it."""
        payload = Path(tempfile.mkdtemp(dir="/tmp/work"))
        for name in ("node", "bee-proxy.mjs", "viewer-pieces.mjs"):
            (payload / name).write_bytes(text if name == "bee-proxy.mjs" else name.encode())
        pins = {**iw.PROGRAMS, "bee-proxy.mjs": hashlib.sha256(text).hexdigest()}
        def run(host):
            with mock.patch.object(iw, "PROGRAMS", pins), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(osv.command(["--programs", str(payload)], host, iw.Setup, iw.load_choices), 0)
        return run

    def keeping(self, host):
        """The installed proxy, kept by the newer installer for the way back."""
        folder = Path(tempfile.mkdtemp(dir="/tmp/work"))
        def run(option):
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(osv.command([option, str(folder)], host, iw.Setup, iw.load_choices), 0)
        run("--keep")
        return folder, lambda host: run("--programs")

    def kept(self, host):
        """Everything except the programs, the proxy's unit and its start record, times and inodes included."""
        own = (str(host.library), str(host.system), str(host.state / f"started-{iw.PROXY}.json"), str(host.state))
        return {path: row for path, row in picture(host.etc.parent.parent).items()
                if not path.startswith(own[:2]) and path not in own[2:] and row[-1] is not None}

    def test_a_new_proxy_changes_nothing_else_and_goes_back_after_a_stop_at_every_write(self):
        new, old = self.renewal(b"another proxy"), self.renewal(b"bee-proxy.mjs")
        for n in itertools.count():
            root = fresh()
            host = Beside(root)
            self.waits(host)
            self.joined(host)
            before, unit = self.kept(host), (host.system / f"{iw.PROXY}.service").read_bytes()
            self.assertTrue(any(path.endswith("keys/swarm.key") for path in before) and any(path.endswith("bee.password") for path in before))
            host.calls.clear()
            with on(Disk(root, stop_after=n)) as disk:
                try:
                    new(host)
                    whole = True
                except Crash:
                    whole = False
            for again, text in ((new, b"another proxy"), (old, b"bee-proxy.mjs")):
                with self.subTest(after=disk.log[-1:], text=text):
                    again(host)
                    self.assertEqual((host.library / "bee-proxy.mjs").read_bytes(), text)
                    self.assertEqual((host.system / f"{iw.PROXY}.service").read_bytes(), unit)
                    self.assertEqual(self.kept(host), before)
            self.assertEqual({call[-1] for call in host.calls if call[0] == "restart"}, {iw.PROXY + ".service"})
            self.assertEqual((host.inits, host.disks), (1, 1))
            if whole:
                break
        self.assertGreater(n, 10)

    def test_an_older_writer_that_knows_no_renewal_comes_back_to_the_byte(self):
        """Its unit and its Python programs differ from what this installer would write."""
        new, crashed = self.renewal(b"another proxy"), 0
        for n in itertools.count():
            root = fresh()
            host = Beside(root)
            self.waits(host)
            self.joined(host)
            unit = host.system / f"{iw.PROXY}.service"
            unit.write_bytes(b"# older\n" + unit.read_bytes())
            for name in osv.OWN_FILES:
                (host.library / name).write_text("# older " + name)
            programs = lambda: {p.name: (p.read_bytes(), p.stat().st_mode) for p in (*host.library.iterdir(), unit)}
            before, others = programs(), self.kept(host)
            folder, back = self.keeping(host)
            new(host)
            self.assertNotEqual(programs(), before)
            host.calls.clear()
            with on(Disk(root, stop_after=n)):
                try:
                    back(host)
                    whole = True
                except Crash:
                    whole, crashed = False, crashed + 1
            back(host)
            self.assertEqual((programs(), self.kept(host)), (before, others))
            self.assertEqual({call[-1] for call in host.calls if call[0] == "restart"}, {iw.PROXY + ".service"})
            if whole:
                break
        self.assertGreater(crashed, 10)
        for spoil in (lambda: (folder / "one_server.py").write_text("changed"), lambda: folder.chmod(0o777), lambda: (folder / "kept.json").write_text("{}")):
            spoil()
            with self.assertRaises(wb.Stop):
                back(host)
            self.assertEqual(programs(), before)
            folder.chmod(0o700)

    def test_a_new_proxy_that_refuses_the_settings_or_is_not_whole_replaces_nothing(self):
        host = Beside(fresh())
        self.waits(host)
        self.stops("writer_not_installed", lambda: self.renewal(b"another proxy")(host))
        self.joined(host)
        before = picture(host.library)
        with mock.patch.object(host, "check_settings", side_effect=wb.Stop("proxy_settings_refused")):
            self.stops("proxy_settings_refused", lambda: self.renewal(b"another proxy")(host))
        with mock.patch.object(iw.Setup, "digest", return_value="0" * 64):
            self.stops("payload_digest_mismatch", lambda: self.renewal(b"another proxy")(host))
        (host.bindings / "batch-bindings.json").unlink()
        self.stops("binding_file_lost", lambda: self.renewal(b"another proxy")(host))
        self.assertEqual(picture(host.library), before)

    def test_a_lost_disk_never_makes_a_second_key(self):
        host = Beside(fresh())
        self.waits(host)
        host.up = False
        (host.data.parent / "pirate-writer-disk/bee.img").unlink()
        self.stops("writer_disk_lost", lambda: self.install(host))
        self.assertEqual((host.inits, host.disks), (1, 1))

    def test_a_writer_keeps_its_kind_of_server(self):
        host = Beside(fresh())
        self.waits(host)
        (self.small / "caddy").write_bytes(b"caddy")
        self.stops("writer_mode_fixed", lambda: iw.Setup(host, dict(CHOICES), self.small).main())
        alone = Beside(fresh())
        iw.Setup(alone, {**CHOICES, "sites": [SITE]}, self.small).main()
        self.stops("writer_mode_fixed", lambda: self.install(alone))
        self.assertEqual(alone.disks, 0)

    def test_status_is_ready_only_when_a_live_could_be_sold(self):
        host, run = Beside(fresh()), Path("/tmp/work/run")
        self.assertEqual(osv.status(host)["status"], "not_installed")
        self.waits(host)
        room = lambda: json.loads((run / "room.json").read_bytes())
        good = {"/readiness": {"status": "ready"}, "/chainstate": {"block": 1000, "chainTip": 1005}, "/peers": {"peers": [{}]}}
        for change, status in (({"/readiness": None}, "starting"), ({"/chainstate": None}, "starting"),
                               ({"/chainstate": {"block": 1000, "chainTip": 201000}}, "synchronizing"),
                               ({"/peers": {"peers": []}}, "no_peers"), ({}, "ready")):
            host.answers = {**good, **change}
            seen = osv.watch(host, run)
            self.assertEqual((seen["status"], room()["full"]), (status, False))
            self.assertNotIn("synthetic-key", json.dumps(seen))
        self.assertTrue(host.rules)
        host.answers = {**good, "/chainstate": {"block": 1000, "chainTip": 201000}}
        self.assertRegex(osv.status(host)["say"], "200000 blocks are left, about 5 more minutes")
        host.answers, host.free, host.rules = good, osv.DISK_LOW - 1, False
        self.assertEqual((osv.watch(host, run)["status"], room()["full"], room()["site"]), ("disk_low", True, self.SITE))
        self.assertTrue(host.rules)  # Another program had emptied the firewall.
        self.assertEqual(stat.S_IMODE((run / "room.json").stat().st_mode), 0o644)
        host.up = False
        self.assertEqual((osv.watch(host, run)["status"], room()["full"]), ("disk_missing", True))

    def test_status_and_watch_check_the_running_proxy_after_a_site_is_admitted(self):
        host, run = Beside(fresh()), Path("/tmp/work/run")
        self.waits(host)
        host.answers = {"/readiness": {"status": "ready"}, "/chainstate": {"block": 1000, "chainTip": 1005}, "/peers": {"peers": [{}]}}
        room = lambda: json.loads((run / "room.json").read_bytes())
        real_watch = osv.watch

        def run_cmd(flag):
            osv.watch = lambda h: real_watch(h, run)
            try:
                return osv.command([flag], host, iw.Setup, iw.load_choices)
            finally:
                osv.watch = real_watch
        # Before the first site is admitted, the proxy does not exist yet and status stays ready.
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(run_cmd("--status"), 0)
        self.assertEqual((osv.watch(host, run)["status"], room()["proxy"]), ("ready", True))

        # An interrupted first admission (sites.json written before started-pirate-writer-proxy.json)
        # still lets repeating setup reach --site and finish admission.
        interrupted = iw.Setup(host, iw.load_choices(host.etc / osv.CHOICES), host.library)
        interrupted.root = (0, 0)
        interrupted.admit(str(self.entry(host)))
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(run_cmd("--status"), 0)
        self.assertEqual(osv.status(host)["status"], "ready")

        self.joined(host)
        self.assertEqual((osv.watch(host, run)["status"], room()["proxy"]), ("ready", True))
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(run_cmd("--status"), 0)

        # Losing sites.json after admission must not look ready, whether the proxy runs or not.
        saved_sites = (host.etc / osv.SITES).read_bytes()
        (host.etc / osv.SITES).unlink()
        seen_missing = osv.watch(host, run)
        self.assertEqual((seen_missing["status"], room()["proxy"]), ("proxy_outdated", False))
        self.assertIn(f"--site /var/lib/pirate-web2-setup/{self.SITE.replace('.', '-')}/requests/writer-site.json", seen_missing["say"])
        self.assertIn("no Live is running and no replay is still being prepared", seen_missing["say"])
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual((run_cmd("--status"), run_cmd("--watch")), (3, 3))
        host.active.discard(iw.PROXY)
        seen_missing_down = osv.watch(host, run)
        self.assertEqual((seen_missing_down["status"], room()["proxy"]), ("proxy_not_running", False))
        self.assertIn(f"--site /var/lib/pirate-web2-setup/{self.SITE.replace('.', '-')}/requests/writer-site.json", seen_missing_down["say"])
        self.assertIn("no Live is running and no replay is still being prepared", seen_missing_down["say"])
        host.active.add(iw.PROXY)
        (host.etc / osv.SITES).write_bytes(saved_sites)

        # Inactive proxy unit, port not listening, or systemd timeout reports proxy_not_running.
        host.active.discard(iw.PROXY)
        seen_down = osv.watch(host, run)
        self.assertEqual((seen_down["status"], room()["proxy"]), ("proxy_not_running", False))
        self.assertIn("no Live is running and no replay is still being prepared", seen_down["say"])
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual((run_cmd("--status"), run_cmd("--watch")), (3, 3))
        host.active.add(iw.PROXY)
        real_listening = host.listening
        host.listening = lambda port: False if port == osv.PROXY_PORT else real_listening(port)
        self.assertEqual((osv.watch(host, run)["status"], room()["proxy"]), ("proxy_not_running", False))
        host.listening = real_listening
        real_systemctl, seen_timeouts = host.systemctl, []
        def stalled(*args, allow=(0,), seconds=120):
            if args[0] == "is-active":
                seen_timeouts.append(seconds)
                raise subprocess.TimeoutExpired(["systemctl", *args], seconds)
            return real_systemctl(*args, allow=allow, seconds=seconds)
        host.systemctl = stalled
        self.assertEqual((osv.watch(host, run)["status"], room()["proxy"]), ("proxy_not_running", False))
        self.assertEqual(seen_timeouts, [5])
        host.systemctl = real_systemctl

        # Interrupted update: new bee-proxy.mjs on disk while started stamp is still old.
        (host.library / "bee-proxy.mjs").write_bytes(b"updated-proxy")
        self.assertEqual((osv.watch(host, run)["status"], room()["proxy"]), ("proxy_outdated", False))
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual((run_cmd("--status"), run_cmd("--watch")), (3, 3))

        # Completing the update restarts the proxy and clears proxy_outdated.
        (self.small / "bee-proxy.mjs").write_bytes(b"updated-proxy")
        iw.PROGRAMS["bee-proxy.mjs"] = hashlib.sha256(b"updated-proxy").hexdigest()
        self.install(host)
        self.assertEqual((osv.watch(host, run)["status"], room()["proxy"]), ("ready", True))
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(run_cmd("--status"), 0)

    def test_the_report_names_a_lost_record_and_comes_before_the_firewall(self):
        host, run = Beside(fresh()), Path("/tmp/work/run")
        self.waits(host)
        host.answers = {"/readiness": {"status": "ready"}, "/chainstate": {"block": 1000, "chainTip": 1005}, "/peers": {"peers": [{}]}}
        report = lambda: json.loads((run / "room.json").read_bytes())
        path = host.bindings / "batch-bindings.json"
        self.assertEqual((osv.watch(host, run)["status"], report()["records"]), ("ready", True))

        def write(data, mode=0o600):
            path.write_bytes(data)
            path.chmod(mode)
        for change in (path.unlink, lambda: write(b"{"), lambda: write(EMPTY, 0o644)):
            change()
            before = picture(host.bindings)
            self.assertEqual((osv.watch(host, run)["status"], report()["records"], report()["full"]), ("records_damaged", False, False))
            self.assertEqual(picture(host.bindings), before)
        write(BOUND)
        self.assertEqual((osv.watch(host, run)["status"], report()["records"]), ("ready", True))

        path.unlink()
        host.rules = False
        host.limit = lambda: wb.require(False, "network_limit_failed")
        (run / "room.json").unlink()
        self.stops("network_limit_failed", lambda: osv.watch(host, run))
        self.assertFalse(report()["records"])

    def test_a_folder_that_takes_no_new_record_is_told_before_anybody_pays(self):
        host, run = Beside(fresh()), Path("/tmp/work/run")
        self.waits(host)
        host.answers = {"/readiness": {"status": "ready"}, "/chainstate": {"block": 1000, "chainTip": 1005}, "/peers": {"peers": [{}]}}
        before = picture(host.bindings)

        class Faulty:
            """The folder's disk refuses one kind of step."""
            def __init__(self, step, code):
                self.step, self.code = step, code

            def __getattr__(self, name):
                def refuse(*args, **options):
                    raise OSError(self.code, os.strerror(self.code))
                return refuse if name == self.step else getattr(os, name)

            def open(self, path, flags, *args, **options):
                if self.step == "create" and flags & os.O_TMPFILE == os.O_TMPFILE:
                    raise OSError(self.code, os.strerror(self.code))
                return os.open(path, flags, *args, **options)

        class Short(Faulty):
            def write(self, fd, data):
                return os.write(fd, data[:100])

        for faulty in (Faulty("create", errno.EROFS), Faulty("write", errno.ENOSPC), Faulty("fsync", errno.EIO), Short("", 0), None):
            osv.os = faulty or os
            try:
                seen = osv.watch(host, run)
            finally:
                osv.os = os
            report = json.loads((run / "room.json").read_bytes())
            self.assertEqual((seen["status"], report["records"]), ("records_not_writable", False) if faulty else ("ready", True))
            self.assertEqual(picture(host.bindings), before)

    def test_the_real_programs_accept_the_units_and_the_rules(self):
        host = Beside(fresh())
        self.waits(host)
        self.joined(host)
        for name in ("bee", "node"):
            (host.library / name).chmod(0o755)
        units = [host.system / name for name in (iw.BEE + ".service", iw.PROXY + ".service", osv.WATCH + ".service", osv.WATCH + ".timer", osv.SLICE)]
        done = subprocess.run(["/usr/bin/systemd-analyze", "verify", "--man=no", *units], capture_output=True, text=True)
        self.assertEqual((done.returncode, done.stderr), (0, ""))
        for _ in range(2):  # Loading them again replaces them.
            subprocess.run(["/usr/sbin/nft", "-f", host.etc / "network.nft"], check=True)
        shown = subprocess.run(["/usr/sbin/nft", "list", "ruleset"], check=True, capture_output=True, text=True).stdout
        self.assertEqual(shown.count("limit rate over 5 mbytes/second"), 2)
        self.assertRegex(shown, r'oifname "lo" tcp dport 1633 meta skuid != [^\n]*reject with tcp reset\n\s*oifname "lo" accept')
        self.assertIn("meta skuid != { 0, 995 } reject", osv.network_rules(996, 995))
        self.left_alone_by_updates(host)


if __name__ == "__main__":
    unittest.main(verbosity=2)
