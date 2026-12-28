"""Both sides of private Live on real folders. Only systemd, the installer's own work
and Node's rendering are stand-ins; each has its own test. Failure ways:
 1. A stop at any effect leaves a mix that neither direction finishes.
 2. The way back keeps a new file, or the old site opens with the new pins.
 3. A key, a right, the wallet, the storage record or another setting changes.
 4. A file that the release does not list becomes a program of root or the author.
 5. Unchanged programs are touched all the same, or a site without private Live is.
 6. A second upgrade or a repeated setup refuses what the first one left.
 7. The clean-up takes a side that is still needed.
"""
import contextlib
import io
import json
import os
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

LINUX = Path(__file__).resolve().parents[2] / "deploy/linux"
sys.path.insert(0, str(LINUX / "web2-upgrade-host"))
import account  # noqa: E402
import base  # noqa: E402
import live  # noqa: E402

SITE = "site-1"


class Cut(BaseException):
    """The power fails."""


class Server:
    """A site that setup installed from release 1."""
    def __init__(self, top):
        self.top, self.count, self.cut, self.after, self.trace = Path(top), 0, None, False, []
        self.lib, self.etc, self.system, self.setup, self.writer, self.state = (
            self.top / n for n in ("opt/author", "etc/author", "etc/system", "setup", "opt/writer", "srv/state"))
        self.sockets = "started"
        for folder in (self.lib, self.etc / SITE, self.system, self.setup / SITE, self.writer, self.state / "private-playback"):
            folder.mkdir(parents=True, mode=0o755)
        (self.state / "private-playback").chmod(0o700)
        self.secrets = [self.top / "secret" / n for n in ("node-key", "right", "wallet", "storage.json", "choices.json")]
        self.secrets += [self.state / "private-playback/token", self.etc / SITE / "other.json"]
        for path in self.secrets:
            path.parent.mkdir(exist_ok=True)
            path.write_text("never opened: " + path.name)
            path.chmod(0o600)
        files = self.release("1")
        for name in live.WRITER_FILES:
            (self.writer / name).write_bytes(files[live.WRITER + name])
        for name in self.listed(files):
            path = self.lib / SITE / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(files[name])
            path.chmod(0o755 if name == live.NODE else 0o644)
        pins = {name: base.digest(data) for name, data in files.items()}
        shared = {"policy": {"installationId": SITE}, "trust": "trust", "identities": {"hostname": "x"},
                  "writerFiles": {n: pins[live.WRITER + n] for n in live.WRITER_FILES}}
        data = {live.READER: json.dumps(shared), live.AUTHOR: json.dumps({**shared, "uid": 986, "site": {"id": "x"},
                "bootstrap": {"files": pins, "artifactDigest": "0x1"}, "files": {n: pins[n] for n in self.listed(files)}})}
        pair = units(None, None, *(base.digest(data[n].encode()) for n in (live.READER, live.AUTHOR)))
        data.update({n: json.dumps(p) for n, p in zip(live.UNITS.values(), pair)})
        stage = self.setup / SITE / "public/host-abc"
        stage.mkdir(parents=True)
        for name, text in data.items():
            (stage / name).write_text(text)
            (stage / name).chmod(0o600)
        self.write_side(data)
        self.row = {"host": str(stage), "files": {n: base.digest(t.encode()) for n, t in data.items()}}
        (self.setup / SITE / "steps.json").write_text(json.dumps({"prepare": {"host": str(stage)}, "playback": {**self.row, "digest": "d"}, "ready": True}))

    def write_side(self, data):
        (self.etc / SITE / live.AUTHOR).write_text(data[live.AUTHOR])
        (self.state / "private-playback" / live.READER).write_text(data[live.READER])
        (self.state / "private-playback" / live.READER).chmod(0o600)
        for stem, name in live.UNITS.items():
            for suffix, key in ((".socket", "socket"), ("@.service", "service")):
                (self.system / (stem + suffix)).write_text(json.loads(data[name])[key])

    def listed(self, files):
        return json.loads(files[live.LIST])

    def release(self, version, writer=None, extra=()):
        """The files of one release, and its folder as the download leaves it."""
        names = [live.NODE, *sorted(live.PROGRAMS), "source/shared.ts", f"source/only-{version}.ts"]
        files = {name: f"{name} of {version}".encode() for name in [*names, live.ROOM, "source/backend.ts"]}
        files.update({live.WRITER + n: f"{n} of {writer or version}".encode() for n in live.WRITER_FILES})
        files.update({name: b"outside" for name in extra if name != "not/listed"})
        files[live.LIST] = json.dumps(sorted([*names, *extra])).encode()
        folder = self.top / "releases" / version
        folder.mkdir(parents=True, exist_ok=True)
        body = {"files": {n: base.digest(d) for n, d in files.items()}, "artifactDigest": "0x" + version, "root": "/srv/" + version}
        (folder / "bootstrap-body.json").write_text(json.dumps(body))
        self.tar(folder, files)
        return files

    def tar(self, folder, files):
        with tarfile.open(folder / "release-primary.tar", "w") as archive:
            for name, data in files.items():
                info = tarfile.TarInfo("release/" + name)
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))

    @contextlib.contextmanager
    def world(self):
        real = os.rename
        with contextlib.ExitStack() as stack:
            for module, key, value in (
                    (live, "SETUP", self.setup), (live, "SYSTEM", self.system), (live, "AUTHOR_LIB", self.lib), (live, "AUTHOR_ETC", self.etc),
                    (live, "units", units), (account, "UID", os.getuid()), (base, "UID", os.getuid()), (os, "fsync", lambda _: None),
                    (os, "sync", lambda: None), (base.time, "sleep", lambda _: None),
                    (live, "write", lambda *a: self.effect("write " + Path(a[0]).name, lambda: base.write(*a))),
                    (live, "rename", lambda *a: self.effect("rename", lambda: real(*a)))):
                stack.enter_context(mock.patch.object(module, key, value))
            yield

    def effect(self, name, change):
        self.count += 1
        self.trace.append(name)
        if self.count == self.cut and not self.after:
            raise Cut(name)
        change()
        if self.count == self.cut:
            raise Cut(name)

    def installed(self):
        """What runs, byte for byte, with the side that the records name."""
        found = {}
        for folder in (self.lib / SITE, self.etc, self.system, self.writer, self.state):
            for path in sorted(folder.rglob("*")):
                if path.is_file():
                    found[str(path.relative_to(self.top))] = (path.stat().st_mode & 0o777, path.read_bytes())
        with self.world():
            found["record"] = {k: live.running(Host(self, "x"))[k] for k in ("host", "files")}
        return found


def units(root, policy, reader, author):
    return [{"socket": f"{stem} socket", "service": f"{stem} {pin}"} for stem, pin in (("reader", reader), ("author", author))]


class Host:
    def __init__(self, server, version):
        self.s, self.id, self.release = server, SITE, (version.encode().hex() * 64)[:64]
        self.folder_ = server.top / "releases" / version
        self.done = {"facts": {"hostnameMode": "hns-primary", "writer": "here", "stateRoot": str(server.state)}}
        if self.folder_.exists():
            body = (self.folder_ / "bootstrap-body.json").read_bytes()
            self.done["release"] = {"files": {"bootstrap-body.json": {"sha256": base.digest(body)}}}

    def again(self):
        """A new process reads the record from the disk."""
        self.done = json.loads(json.dumps(self.done))

    def save(self, name, value):
        def change():
            self.done[name] = value
        self.s.effect("save " + name, change)

    def as_service(self, args, data=b"", **_):
        with mock.patch("sys.stdin", mock.Mock(buffer=io.BytesIO(data))):
            return account.files([str(a) for a in args])

    def get(self, path, pin=None, reason="service_file_unusable"):
        data = Path(path).read_bytes()
        base.require(pin is None or base.digest(data) == pin, reason)
        return data

    def folder(self, path): self.as_service(["mkdir", path])
    def put(self, path, data):
        data = data if isinstance(data, bytes) else data.encode()
        self.s.effect("put " + Path(path).name, lambda: self.as_service(["put", path, base.digest(data)], data))

    def systemctl(self, action, *units):
        def change():
            self.s.sockets = {"stop": "stopped", "start": "started"}.get(action, self.s.sockets)
        self.s.effect("systemctl " + action, change)

    def run(self, argv, seconds=None):
        python, isolated, bytecode, program, mode, folder = argv
        assert Path(program) == live.home(self) / "writer-new/install-writer.py" and (isolated, bytecode) == ("-I", "-B")
        if mode == "--keep":
            for name in live.WRITER_FILES:
                (folder / name).write_bytes((self.s.writer / name).read_bytes())
            return
        assert mode == "--programs" and self.s.sockets == "stopped", "programs changed below a running author"
        for name in live.WRITER_FILES:
            self.s.effect("writer " + name, lambda: base.write(self.s.writer / name, (folder / name).read_bytes(), 0o664 & ~os.umask(os.umask(0o022))))

    def prepare(self):
        self.done["live"] = live.prepare(self, self.folder_)
        return self.done["live"]


class PrivateLive(unittest.TestCase):
    def setUp(self):
        self.place = tempfile.TemporaryDirectory()
        self.addCleanup(self.place.cleanup)
        os.umask(0o022)

    def server(self, name="a"):
        s = Server(Path(self.place.name).resolve() / name)
        s.release("2")
        return s

    def modeless(self, found):
        return {k: v[1] if isinstance(v, tuple) else v for k, v in found.items()}

    def upgraded(self, s, version="2"):
        with s.world():
            h = Host(s, version)
            assert h.prepare()
            live.place(h, "new")
        return h

    def test_forward_and_back_change_only_the_programs(self):
        s = self.server()
        secret = {p: (p.read_bytes(), os.stat(p)) for p in s.secrets}
        before = s.installed()
        h = self.upgraded(s)
        after = s.installed()
        self.assertEqual((s.lib / SITE / "source/only-2.ts").read_bytes(), b"source/only-2.ts of 2")
        self.assertFalse((s.lib / SITE / "source/only-1.ts").exists())
        for name in live.WRITER_FILES:
            self.assertEqual((s.writer / name).read_bytes(), f"{name} of 2".encode())
        old, new = (json.loads(found[f"etc/author/{SITE}/{live.AUTHOR}"][1]) for found in (before, after))
        self.assertEqual({k for k in new if new[k] != old.get(k)}, {"writerFiles", "bootstrap", "files", "approved"})
        self.assertEqual(new["approved"], "0x2")
        old, new = (json.loads(found[f"srv/state/private-playback/{live.READER}"][1]) for found in (before, after))
        self.assertEqual({k for k in new if new[k] != old.get(k)}, {"writerFiles"})
        # Setup compares its own row with what it composes again.
        record = json.loads((s.setup / SITE / "steps.json").read_bytes())
        self.assertEqual((record["playback"], record["ready"]), ({**s.row, "digest": "d"}, True))
        self.assertEqual(s.sockets, "started")
        with s.world():
            live.place(h, "old")
        self.assertEqual(self.modeless(s.installed()), self.modeless(before))
        for path, (data, info) in secret.items():
            now = os.stat(path)
            self.assertEqual((path.read_bytes(), now.st_ino, now.st_mtime_ns, now.st_mode), (data, info.st_ino, info.st_mtime_ns, info.st_mode), path)

    def test_a_cut_at_any_effect_goes_either_way(self):
        s = self.server("count")
        old = self.modeless(s.installed())
        with s.world():
            h = Host(s, "2")
            h.prepare()
            s.count = 0
            live.place(h, "new")
            effects, new = s.count, self.modeless(s.installed())
            s.count = 0
            live.place(h, "old")
            self.assertEqual(s.count, effects)
        self.assertGreater(effects, 15)
        strip = lambda found, s: json.loads(json.dumps(found, default=lambda b: b.decode()).replace(str(s.top), ""))
        old, new = strip(old, s), strip(new, s)
        for first in ("new", "old"):
            for after in (False, True):
                for cut in range(1, effects + 1):
                    for then in ("new", "old"):
                        with self.subTest(first=first, after=after, cut=cut, then=then), tempfile.TemporaryDirectory(dir=self.place.name) as folder:
                            s = Server(Path(folder).resolve() / "s")
                            s.release("2")
                            with s.world():
                                h = Host(s, "2")
                                h.prepare()
                                if first == "old":
                                    live.place(h, "new")
                                s.count, s.cut, s.after = 0, cut, after
                                with self.assertRaises(Cut):
                                    live.place(h, first)
                                s.cut = None
                                s.sockets = "started"  # By the restart, whatever stands there.
                                h.again()
                                live.place(h, then)
                                self.assertEqual((h.done["livePlaced"] if "livePlaced" in h.done else "old", s.sockets), (then, "started"))
                            self.assertEqual(strip(self.modeless(s.installed()), s), new if then == "new" else old)

    def test_the_same_programs_and_other_sites_stay_untouched(self):
        s = self.server()
        before = s.installed()
        with s.world():
            same = Host(s, "1")
            self.assertIsNone(same.prepare())
            for facts in ({"hostnameMode": "hns-primary", "writer": None}, {"hostnameMode": "hns-primary", "writer": "elsewhere"}, {"writer": "here"}, {}):
                other = Host(s, "2")
                other.done["facts"] = facts
                self.assertIsNone(other.prepare())
                s.count = 0
                for side in ("new", "old"):
                    live.place(other, side)
                live.clear(other)
            for side in ("new", "old"):
                live.place(same, side)
        self.assertEqual((s.count, s.installed(), os.listdir(s.lib)), (0, before, [SITE]))

    def test_a_new_author_alone_leaves_the_writer(self):
        s = self.server()
        s.release("3", writer="1")
        writer = {n: os.stat(s.writer / n).st_ino for n in live.WRITER_FILES}
        h = self.upgraded(s, "3")
        self.assertFalse(h.done["live"]["writer"])
        self.assertEqual({n: os.stat(s.writer / n).st_ino for n in live.WRITER_FILES}, writer)

    def test_a_second_upgrade_starts_from_the_first(self):
        s = self.server()
        first = self.upgraded(s)
        first.done["stage"] = "done"
        with s.world():
            live.clear(first)
        self.assertEqual(os.listdir(s.lib), [SITE])
        middle = self.modeless(s.installed())
        s.release("3")
        second = self.upgraded(s, "3")
        self.assertEqual((s.writer / "bee-proxy.mjs").read_bytes(), b"bee-proxy.mjs of 3")
        with s.world():
            live.place(second, "old")
            self.assertEqual(self.modeless(s.installed()), middle)
            live.place(second, "new")
            second.done["stage"] = "done"
            live.clear(second)
            kept = live.running(second)
            self.assertEqual([str(p) for p in live.stages(second).iterdir()], [kept["host"]])
            for name, pin in kept["files"].items():
                second.get(Path(kept["host"]) / name, pin)

    def test_the_clean_up_keeps_a_side_that_waits(self):
        s = self.server()
        with s.world():
            h = Host(s, "2")
            h.prepare()
            for stage in ("ready", "held", "forward", "back", "rolled_back"):
                h.done["stage"] = stage
                live.clear(h)
            live.place(h, "new")
            live.place(h, "old")

    def test_only_listed_files_become_programs(self):
        def changed(s, files): files["source/shared.ts"] = b"other"
        def writer(s, files): files[live.WRITER + "install-writer.py"] = b"other"
        def names(s, files): files[live.LIST] = json.dumps(["source/backend.ts"]).encode()
        def missing(s, files): del files["source/only-2.ts"]
        for number, spoil in enumerate((changed, writer, names, missing)):
            with self.subTest(spoil=spoil.__name__):
                s = self.server(str(number))
                files, before = s.release("2"), s.installed()
                spoil(s, files)
                s.tar(s.top / "releases/2", files)
                with s.world(), self.assertRaises(base.Stop) as stop:
                    Host(s, "2").prepare()
                self.assertEqual(stop.exception.reason, "release_file_changed")
                self.assertEqual(s.installed(), before)
        for number, name in enumerate(("../outside", "source/../../outside", "/etc/outside", "source//x", "not/listed")):
            with self.subTest(name=name):
                s = self.server("path" + str(number))
                s.release("2", extra=[name])
                with s.world(), self.assertRaises(base.Stop) as stop:
                    Host(s, "2").prepare()
                self.assertEqual(stop.exception.reason, "private_live_programs_missing")
        s = self.server("body")
        with s.world():
            h = Host(s, "2")
            h.done["release"]["files"]["bootstrap-body.json"]["sha256"] = "0" * 64
            with self.assertRaises(base.Stop):
                h.prepare()

    def test_a_changed_side_is_refused_before_anything_stops(self):
        for side in ("old", "new"):
            s = self.server(side)
            with s.world():
                h = Host(s, "2")
                h.prepare()
                if side == "old":
                    live.place(h, "new")
                Path(h.done["live"][side]["host"], live.AUTHOR).write_text("{}")
                s.trace.clear()
                with self.assertRaises(base.Stop):
                    live.place(h, side)
                self.assertEqual(s.trace, [])


if __name__ == "__main__":
    unittest.main()
