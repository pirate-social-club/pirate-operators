"""Install the two programs of private Live on folders of this test. Ways this can fail:
1. A stop at any point leaves something that a second run cannot finish, or finishes differently.
2. The author's copy takes a file that the reviewed release does not have, or misses one.
3. A changed program, setting or unit is found only after the site has started.
4. Setup replaces a unit of something else, or root writes where the service account chose.
5. A socket that does not listen lets the Wizard start.
6. The server cannot start a unit, and setup says nothing before the review.
7. The author refuses this server, and setup still says that it is ready.
"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socket
import stat
import sys
import tempfile
import threading

spec = importlib.util.spec_from_file_location("setup", "deploy/linux/web2-host-setup-cli.py")
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)
part = sys.modules["web2_host_setup_private"]
part.print = lambda *args, **options: None
sys.modules["web2_host_setup_record"].print = part.print
part.UNITS = tuple((stem, name, account if account == 986 else 1000) for stem, name, account in part.UNITS)


class Cut(BaseException):
    """The process is gone. No later line of setup may run."""


class Host:
    drop_in = ""
    listens = True
    starts = 0
    answer = b'{"id":1,"nonce":"n","result":"installed"}'

    def author(self, listener):
        """What stands behind the socket: one framed answer, or a closed connection."""
        while True:
            try:
                connection, _ = listener.accept()
            except OSError:
                return
            with connection:
                size = int.from_bytes(connection.recv(4), "big")
                self.asked.append(json.loads(connection.recv(size)) if size else None)
                if self.answer:
                    connection.sendall(len(self.answer).to_bytes(4, "big") + self.answer)

    def __init__(self, root):
        for name in ("setup", "keys", "library", "runtime", "system", "author_programs", "author_etc"):
            setattr(self, name, root / name)
        self.left, self.sockets, self.fragments, self.tried, self.asked = None, [], {}, [], []

    def effect(self):
        if self.left is not None:
            if self.left == 0:
                raise Cut
            self.left -= 1

    def identity(self): return {}
    def own(self, path): pass
    def root(self, argv, **options): return self.run(argv, **options)

    def run(self, argv, user=False, feed=None, allow=(0,)):
        self.effect()
        if argv[0] == "/usr/bin/python3":
            assert user  # Root never writes into the folder of the service account.
            done = setup.subprocess.run(argv, input=feed, umask=0o077)
            assert done.returncode == 0
            return 0, ""
        if argv[0] == "/usr/bin/systemd-run":
            self.tried.append(argv)
            assert self.starts in allow
            return self.starts, ""
        assert argv[0] == "/usr/bin/systemctl" and not user
        if argv[1] == "add-wants":
            wants = self.system / (argv[2] + ".wants")
            wants.mkdir(exist_ok=True)
            for name in argv[3:]:
                if not os.path.lexists(wants / name):
                    os.symlink(self.system / name, wants / name)
        elif argv[1] == "start":
            for name in argv[2:]:
                path = (self.system / name).read_text().split("ListenStream=")[1].splitlines()[0]
                if self.listens and not os.path.lexists(path):
                    Path(path).parent.mkdir(parents=True, exist_ok=True)
                    s = socket.socket(socket.AF_UNIX)
                    s.bind(path)
                    os.chmod(path, 0o600)
                    s.listen()
                    threading.Thread(target=self.author, args=(s,), daemon=True).start()
                    self.sockets.append(s)
        elif argv[1] == "show":
            name = argv[3].replace("@setup.", "@.")
            return 0, f"FragmentPath={self.system / name}\nNeedDaemonReload=no\nDropInPaths={self.drop_in}\n"
        elif argv[1] == "is-active":
            return 0, "active\n"
        else:
            assert argv[1:] == ["daemon-reload"], argv
        return 0, ""


def put(path, data, mode=0o644):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    path.chmod(mode)
    return hashlib.sha256(data).hexdigest()


def site(root, extra={}):
    host = Host(root)
    host.system.mkdir(parents=True)
    host.system.chmod(0o755)
    release, staged, state = root / "release", root / "staged", root / "state"
    files = {name: put(release / name, name.encode(), mode) for name, mode in (
        ("toolchain/node", 0o555), ("source/deploy/bee-writer/private-live-author.ts", 0o444), ("source/package.json", 0o644))}
    put(release / "source/unused.ts", b"unused")
    (state / "private-playback").mkdir(parents=True)
    put(state / "private-playback/token", b"right", 0o600)
    pins = {"private-author.json": put(staged / "private-author.json", json.dumps({"files": {**files, **extra}}).encode()),
            "private-live.json": put(staged / "private-live.json", b"{}")}
    for stem, name, account in part.UNITS:
        pins[name] = put(staged / name, json.dumps({"socket": f"[Socket]\nListenStream={root}/run/{stem}/a.sock\n",
                                                    "service": f"[Service]\nUser={account}\nInaccessiblePaths=/later\nRestrictNamespaces=mnt pid\n"
                                                               f"ExecStart=!/usr/bin/unshare --pid /usr/bin/setpriv --reuid={account} "
                                                               "/release/toolchain/node /release/x.ts --installed\n"}).encode())
    current = resume(host)
    current.done["playback"] = {"host": str(staged), "files": pins}
    host.setup.mkdir()
    current.root.mkdir()
    return current


def resume(host):
    """The next run of the same command. It knows only the journal."""
    current = setup.Setup(host, {"hostname": "site.example"})
    current.release, current.state = host.setup.parent / "release", host.setup.parent / "state"
    journal = current.root / "steps.json"
    if journal.exists():
        current.done = json.loads(journal.read_bytes())
    return current


def snapshot(root):
    found = {}
    for folder, dirs, names in os.walk(root):
        for name in dirs + names:
            path = Path(folder, name)
            info, key = path.lstat(), str(path.relative_to(root))
            if key in ("setup/site-example/timing.jsonl", "setup/site-example/steps.json"):
                continue
            data = path.read_bytes() if stat.S_ISREG(info.st_mode) else os.readlink(path) if path.is_symlink() else None
            found[key] = (oct(info.st_mode), data if data is None or type(data) is bytes else data.replace(str(root), ""))
    return {k: (m, d.replace(str(root).encode(), b"") if type(d) is bytes else d) for k, (m, d) in found.items()}


def refused(current, code, action="private_ready"):
    try:
        getattr(current, action)()
    except setup.Stop as stop:
        assert str(stop) == code, (str(stop), code, stop.report)
        return stop.report
    raise AssertionError("expected " + code)


def cuts(folder):
    whole = site(folder / "whole")
    whole.private_live()
    whole.private_ready()
    expected = snapshot(folder / "whole")
    assert "unused.ts" not in " ".join(k for k in expected if k.startswith("author_programs"))
    hosts = [whole.h]
    real = {name: getattr(os, name) for name in ("replace", "rename")}
    settle, copy = part.settle, part.PrivateLiveSteps.copy
    count = 0
    while True:
        root = folder / f"c{count}"
        current = site(root)
        host = current.h
        hosts.append(host)
        current.save("choices", {})  # So that the journal exists before the first cut.
        host.left = count

        def counted(action):
            def wrapped(*args):
                host.effect()
                result = action(*args)
                host.effect()  # Done, but not yet recorded.
                return result
            return wrapped
        os.replace, os.rename = counted(real["replace"]), counted(real["rename"])
        part.settle, part.PrivateLiveSteps.copy = counted(settle), counted(copy)
        try:
            current.private_live()
            finished = True
        except Cut:
            finished = False
        finally:
            os.replace, os.rename = real["replace"], real["rename"]
            part.settle, part.PrivateLiveSteps.copy = settle, copy
        host.left = None
        again = resume(host)
        again.private_live()
        again.private_ready()
        left = {k: v for k, v in snapshot(root).items() if "/.write-" not in k}
        assert left == expected, (count, {k for k in left.keys() | expected.keys() if left.get(k) != expected.get(k)})
        for s in host.sockets:
            s.close()
        if finished:
            return count
        count += 1


def changes(folder):
    current = site(folder / "changed")
    current.private_live()
    host, root = current.h, folder / "changed"
    program = host.author_programs / current.id
    module = program / "source/deploy/bee-writer/private-live-author.ts"
    unit, setting = host.system / "pirate-live-author@.service", host.author_etc / current.id / "private-author.json"
    reader, other = root / "state/private-playback/private-live.json", root / "other"
    put(other, reader.read_bytes(), 0o600)
    for path in (module, program / "toolchain/node", unit, setting, reader):
        mode, data = stat.S_IMODE(path.stat().st_mode), path.read_bytes()
        for change in (lambda: put(path, data + b" ", mode), lambda: path.chmod(0o666), path.unlink,
                       lambda: (path.unlink(), os.symlink(other, path)), lambda: (path.unlink(), os.link(other, path))):
            change()
            refused(resume(host), part.CHANGED)
            path.unlink(missing_ok=True)
            put(path, data, mode)
        resume(host).private_ready()
    put(program / "source/node_modules/x.js", b"")
    refused(resume(host), part.CHANGED)
    shutil.rmtree(program / "source/node_modules")
    module.parent.chmod(0o777)
    refused(resume(host), part.CHANGED)
    module.parent.chmod(0o755)
    host.drop_in = "/etc/systemd/system/pirate-live-author@.service.d/x.conf"
    refused(resume(host), part.CHANGED)
    host.drop_in, host.listens = "", False
    os.unlink(root / "run/pirate-live-author/a.sock")
    refused(resume(host), "private_live_socket_not_ready")
    host.listens = True
    resume(host).private_ready()
    assert host.asked == [{"id": 1, "nonce": "", "command": "check", "args": None}]  # Never beside a running site.
    # The files of the review count, never what the service account wrote later.
    put(root / "staged/private-author-units.json", b"{}")
    refused(resume(host), "private_live_preparation_changed")

    current = site(folder / "release")
    put(current.release / "source/package.json", b"changed", 0o644)
    refused(current, "installed_release_changed", "private_live")
    assert not (current.h.author_programs / current.id).exists() and "author_program" not in current.done
    put(current.release / "source/package.json", b"source/package.json", 0o644)
    current.private_live()
    assert not list(current.h.author_programs.glob("*.new"))
    current = site(folder / "escape", {"../../escaped": "0" * 64})
    refused(current, "private_live_preparation_changed", "private_live")
    current = site(folder / "taken")
    put(current.h.system / "pirate-live.socket", b"[Socket]\n")
    refused(current, "unit_name_in_use", "private_live")
    assert (current.h.system / "pirate-live.socket").read_bytes() == b"[Socket]\n"


def starts(folder):
    """The exact start line and limits of both staged units, with a check in the place of the program."""
    current = site(folder / "starts")
    host = current.h
    current.private_start()
    assert len(host.tried) == 2
    for argv, (_, _, account) in zip(host.tried, part.UNITS):
        assert argv[5:10] == ["--property=RestrictNamespaces=mnt pid", "/usr/bin/unshare", "--pid", "/usr/bin/setpriv", f"--reuid={account}"], argv
        assert argv[10] == "/usr/bin/python3" and argv[-1] == str(account) and "--installed" not in argv
    # The check itself has to refuse a process that kept the namespace of this test.
    assert setup.subprocess.run(host.tried[0][10:]).returncode == 1
    for host.starts in (1, 203, 226):
        refused(current, "private_live_unsupported", "private_start")
    assert not list(host.system.iterdir())


def refuses(folder):
    """The author's answer decides, not the socket. Setup goes on once the author agrees."""
    current = site(folder / "refuses")
    host = current.h
    good = host.answer
    for host.answer in (b"", b"{}", b"[]", b"nothing", good.replace(b"installed", b"other")):
        stopped = refused(resume(host) if "private_sockets" in current.done else current, "private_live_author_refused", "private_live")
        assert "private_author" not in json.loads((current.root / "steps.json").read_bytes())
        # Live is a fixed choice by now, so a repeat alone is no way out.
        assert all(part in stopped["next"] for part in ("new or emptied server", "systemctl status pirate-writer-proxy.service", "journalctl")), stopped
    host.answer = good
    resume(host).private_live()


os.umask(0o022)
# A socket path has at most 107 bytes, so not the runner's own temporary folder.
with tempfile.TemporaryDirectory(dir="/tmp", prefix="live-") as temporary:
    stops = cuts(Path(temporary).resolve())
    changes(Path(temporary).resolve())
    starts(Path(temporary).resolve())
    refuses(Path(temporary).resolve())
print(json.dumps({"stops": stops}))
