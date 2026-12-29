"""The binding command, run as processes of its own on the servers of web2-writer-playback-site.py.

    web2-writer-playback-bind.py drive BASE

The same machine is stood in for, and everything else is the real installer program. On top of that a command
here may be killed beside one rename. WRITER_TEST names it.
"""
from concurrent.futures import ThreadPoolExecutor
import importlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
site = importlib.import_module("web2-writer-playback-site")
site.__file__ = __file__  # So that its commands start here.

SERVICE, PLAYBACK = (site.hashlib.sha256(text.encode() * 3).hexdigest() for text in ("fixture-service-", "fixture-playback-"))
PROXY = "pirate-writer-proxy.service"
# Every durable step of a first binding, in order. The process dies just before or just after the rename.
CUTS = [(file, when) for file in ("playback-bound.json", "sites.json", "public.json", PROXY, "started-pirate-writer-proxy.json")
        for when in ("before", "after")]


def writer(base, program, locked, *args):
    sys.path.insert(0, program)
    import one_server
    told = json.loads(os.environ.get("WRITER_TEST", "{}"))
    real_command, real_rename = one_server.command, os.rename

    def command(args, host, setup, load):
        if args == ["--status"]:  # The real answer, without the check for root.
            print(json.dumps(one_server.status(host)))
            return 3
        return real_command(args, host, setup, load)

    def rename(source, target, **folders):
        if told.get("cut") == [target, "before"]:
            os.kill(os.getpid(), signal.SIGKILL)
        real_rename(source, target, **folders)
        if told.get("cut") == [target, "after"]:
            os.kill(os.getpid(), signal.SIGKILL)
    one_server.command, os.rename = command, rename
    real_reservation = one_server.PlaybackReservation

    class Reservation(real_reservation):
        def __init__(self, writer, *rest):
            super().__init__(writer, *rest)
            host, stop = type(writer.h), told.get("stop")  # A cause that the operator removes before the next run.
            if stop == "settings":
                def refused(self, argv, ids): raise one_server.Stop("proxy_settings_refused")
                host.check_settings = refused
            if stop == "port":
                real_listening = host.listening
                host.listening = lambda self, port: port == one_server.PROXY_PORT or real_listening(self, port)
    one_server.PlaybackReservation = Reservation
    site.writer(base, program, locked, *args)


class Server(site.Server):
    def __init__(self, base, name):
        super().__init__(base, name)
        root = self.base / "server"
        self.program, self.machine = root / "opt/pirate-writer", self.base / "machine"
        self.author = root / "var/lib/pirate-live-author/site-example/token"
        self.reader = root / "site/private-playback/token"
        self.rows = []

    def bind(self, name="bind", site_name=site.SITE, ip=site.IP, service=SERVICE, owner="0x" + "a" * 40, **more):
        return self.run(name, ["--bind-playback", site_name, ip, self.base / "server/site", service, owner], **more)

    def run(self, name, args, locked=(), **told):
        """One command, how it ended, all that it said, and whether it changed anything at all."""
        locked = [[given, list(map(str, words)), *map(str, rest)] for given, words, *rest in locked]
        before = site.picture(self.base)
        done = subprocess.run([sys.executable, "-I", "-B", __file__, "writer", str(self.base), str(self.program), json.dumps(locked),
                               *map(str, args)], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60,
                              env={**os.environ, "WRITER_TEST": json.dumps(told)})
        lines = (done.stdout or done.stderr).splitlines()
        try:
            said = json.loads(lines[-1]) if lines else {}
        except ValueError:
            raise AssertionError(f"{name}: {done.stderr}") from None
        code = said.get("error") or said.get("status") or ("bound" if "privateWriter" in said else "reserved" if said else "killed")
        self.rows.append(dict(name=name, exit=done.returncode, said=code, unchanged=site.picture(self.base) == before))
        met = self.base / "meanwhile.json"
        if met.exists():
            self.rows += [{**row, "name": f"{row['name']} during {name}"} for row in json.loads(met.read_bytes())]
            met.unlink()
        return said

    def restarts(self):
        return (self.machine / "asked").read_text().splitlines().count("restart " + PROXY)

    def changed(self, file, text, name, **values):
        """One refusal with other contents in one file, which then gets its own back."""
        kept = file.read_bytes() if file.exists() else None
        if text is None:
            file.unlink(missing_ok=True)
        else:
            file.write_text(text)
        self.bind(name, **values)
        if kept is None:
            file.unlink(missing_ok=True)
        else:
            file.write_bytes(kept)


def refused(base):
    s = Server(base, "refused")
    s.bind("not reserved")
    s.run(*s.reserve)
    s.bind("other site", site_name="other.example")
    s.bind("other address", ip="192.0.2.2")
    s.bind("other service", service="8" * 64)
    s.bind("roles swapped", service=PLAYBACK)
    for name, owner in (("zero owner", "0x" + "0" * 40), ("bare owner", "a" * 40)):
        s.bind(name, owner=owner)
    s.changed(s.author, None, "service missing")
    s.changed(s.reader, None, "playback missing")
    s.changed(s.reader, "another-playback-" * 3, "playback changed")
    s.changed(s.reader, s.author.read_text(), "equal rights")
    s.changed(s.state / "playback-pair.json", "{", "reservation damaged")
    for file in (s.etc / "sites.json", s.etc / "public.json"):
        s.changed(file, "[]", file.name + " present")
    return s.rows, s.admitted()


def bound(base):
    s, out = Server(base, "bound"), {}
    s.run(*s.reserve)
    other = ["--bind-playback", site.SITE, site.IP, s.base / "server/site", SERVICE, "0x" + "b" * 40]
    out["first"] = s.bind(locked=[s.site(), s.reserve, s.install, ("other", other)])
    out["again"] = s.bind("again")
    out["admitted"] = s.admitted()
    s.run("other owner", other)
    s.run(*s.site())
    s.run(*s.reserve)
    s.run(*s.install[:2])
    out["kept"], out["restarts"] = s.admitted(), [s.restarts()]
    rights = [s.author.read_bytes(), s.reader.read_bytes()]
    out["shown"] = [str(file) for file in sorted((s.base / "server").rglob("*")) if file.is_file()
                    and file not in (s.author, s.reader) and any(right in file.read_bytes() for right in rights)]

    sites, public = s.etc / "sites.json", s.etc / "public.json"
    record = s.state / "playback-bound.json"
    row = s.admitted()[0] or [{}]
    for file, name in ((sites, "row"), (record, "record")):
        s.changed(file, "{", name + " damaged")
    s.changed(sites, json.dumps([{**row[0], "playbackHash": "4" * 64}]), "other right in the list")
    s.changed(sites, json.dumps([{k: v for k, v in row[0].items() if k != "playbackHash"}]), "ordinary row in the list")

    # The list is lost while the proxy runs, and then while it does not.
    sites.unlink(missing_ok=True)
    out["lost"] = s.run("status, list lost", ["--status"]).get("say", "")
    s.run("site, list lost", s.site()[1])
    out["restored"] = [s.bind("restore"), s.admitted()]
    if sites.exists():
        sites.chmod(0o600)
    s.bind("restored by hand")
    out["mode"] = sites.stat().st_mode & 0o777 if sites.exists() else None
    s.bind("readable again")
    out["restarts"].append(s.restarts())
    sites.unlink(missing_ok=True)
    (s.machine / PROXY).unlink(missing_ok=True)
    out["down"] = s.run("status, list lost and proxy down", ["--status"]).get("say", "")
    s.bind("restore, proxy down")
    out["stopped"] = s.run("status, proxy down", ["--status"]).get("say", "")
    out["restarts"].append(s.restarts())
    s.run(*s.install[:2])
    s.bind("proxy back")
    out["restarts"].append(s.restarts())

    # Bytes that the proxy did not start from: reported, never a reason to restart it under a Live.
    public.write_bytes(public.read_bytes() + b"\n" if public.exists() else b"{}")
    s.bind("proxy outdated")
    out["restarts"].append(s.restarts())
    out["rows"] = s.rows
    return out


def cut(base, at):
    file, when = at
    s = Server(base, f"cut-{file}-{when}")
    s.run(*s.reserve)
    s.bind("cut", cut=at)
    s.run("status", ["--status"])  # Setup reads this before it repeats the binding.
    s.run(*s.site())
    if at != ("playback-bound.json", "before"):  # Until then no owner is chosen.
        s.bind("other owner", owner="0x" + "b" * 40)
    said = s.bind("retry")
    return dict(at=" ".join(at), rows=s.rows[1:], said=said, admitted=s.admitted(), again=s.bind("again"),
                last=s.rows[-1], restarts=s.restarts())


def stopped(base):
    """Stops that are not a kill, other commands between the bound record and the row, and lost records."""
    out = {}
    for cause in ("settings", "port"):
        s = Server(base, "stopped-" + cause)
        s.run(*s.reserve)
        s.bind("stopped", stop=cause)
        s.run(*s.site())
        s.bind("other owner", owner="0x" + "b" * 40)
        s.bind("retry")
        s.bind("again")
        out[cause] = [s.rows, s.admitted(), s.restarts()]

    s = Server(base, "between")
    s.run(*s.reserve)
    s.bind("cut", cut=("playback-bound.json", "after"))
    s.run(*s.install[:2])
    s.run(*s.reserve)
    s.bind("retry")
    out["between"] = [s.rows, s.admitted(), s.restarts()]

    s = Server(base, "lost")
    s.run(*s.reserve)
    s.bind()
    (s.state / "started-pirate-writer-proxy.json").unlink(missing_ok=True)
    s.bind("start record lost")
    pair = s.state / "playback-pair.json"
    kept = pair.read_bytes()
    pair.unlink()
    s.bind("reservation lost")
    s.run(*s.reserve)
    pair.write_bytes(kept)
    s.bind("reservation restored")
    out["lost"] = [s.rows, s.admitted(), s.restarts()]
    return out


def made(base):
    """No right was delivered. The writer makes both, once, and a stop beside either name loses nothing."""
    out = {}
    for at in (None, "before", "after"):
        s = Server(base, f"made-{at}")
        for file in (s.author, s.reader):
            site.shutil.rmtree(file.parent)
        s.author.parent.parent.rmdir()
        if at:
            s.run("cut", s.reserve[1], cut=("token", at))
        kept = s.author.read_bytes() if s.author.exists() else None
        first = s.run(*s.reserve)
        rights = [file.read_bytes() for file in (s.author, s.reader)]
        again = s.run(*s.reserve)
        digests = [site.hashlib.sha256(right).hexdigest() for right in rights]
        s.changed(s.author, None, "service missing", service=digests[0])
        s.author.unlink(missing_ok=True)
        s.run(*s.reserve)  # The pair is reserved, so a lost right is never made again.
        lost = not s.author.exists()
        s.author.write_bytes(rights[0])
        s.author.chmod(0o600)
        s.bind(service=digests[0])
        out[str(at)] = dict(
            rows=s.rows, same=first == again and digests == [first.get("serviceHash"), first.get("playbackHash")], lost=lost,
            kept=kept in (None, rights[0]), sizes=[len(right) for right in rights], leftover=[p.name for f in (s.author, s.reader)
            for p in f.parent.iterdir() if p != f],
            modes=[oct(p.stat().st_mode & 0o777) for f in (s.author, s.reader) for p in (f, f.parent)])
    return out


def ordinary(base):
    s = Server(base, "ordinary")
    s.run(*s.site())
    (s.etc / "sites.json").unlink()
    return s.run("status", ["--status"])["say"]


def drive(base):
    os.umask(0o077)
    with ThreadPoolExecutor(4) as pool:
        cuts = [pool.submit(cut, base, at) for at in CUTS]
        others = [pool.submit(job, base) for job in (refused, bound, ordinary, stopped, made)]
        print(json.dumps(dict(zip(("refused", "bound", "ordinary", "stopped", "made"), (job.result() for job in others)),
                              cuts=[job.result() for job in cuts])))


if __name__ == "__main__":
    role, base, *rest = sys.argv[1:]
    drive(Path(base)) if role == "drive" else writer(Path(base), *rest)
