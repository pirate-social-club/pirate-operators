"""Private files, the record of finished steps, and the release's own commands."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tempfile
import threading
import time

from web2_host_setup_base import require, settle

RECEIVER = "web2-release-shipment-cli.py"
# The only two forms that are read from a command's error output: the receiver's
# own parts, and the end of one check of the whole installed release.
PART = re.compile(rb'^\{"part":"([a-z_]{2,40})","elapsedMs":([0-9]{1,9})\}$', re.M)
TREE = re.compile(rb'^\{"event":"installed-artifact-verification",[^\n]*"phase":"end",[^\n]*"elapsedMs":([0-9]{1,9})[.,]', re.M)

# From signing to `ready`, these run in one process with one check of the installed
# release. web2-host-session-cli.ts says why that is enough and refuses all others.
SESSION = {"web2-host-issuer-cli.ts": ("sign",), "web2-host-provision-cli.ts": ("verify-shutdown", "provision"),
           "web2-host-agent-cli.ts": ("emit-unit", "verify-unit")}


class Record:
    def __init__(self, host, choices, approve=None, key=None):
        self.h, self.c, self.approve, self.key = host, choices, approve, key
        self.id = choices["hostname"].replace(".", "-")
        self.root = host.setup / self.id
        self.inbox, self.keys = self.root / "inbox", host.keys / self.id
        self.library = host.library / self.id
        self.run_dir = host.runtime / ("pirate-" + hashlib.sha256(self.id.encode()).hexdigest()[:12])
        self.units = {"web": f"pirate-web2-{self.id}.service", "agent": f"pirate-web2-agent-{self.id}.service"}
        self.done, self.lock, self.here = {}, threading.Lock(), threading.local()
        self.checked = False  # Whether this run knows that the recognition key fits the composed file.
        self.session = None  # Never recorded, so a continued setup checks the release again.

    def brought(self, kind):
        """A name that came back from a copy, with the key that it needs."""
        return self.done.get("returned", {}).get("names", {}).get(kind)

    def ens_choice(self):
        """Joins the fixed choices only when the policy is prepared."""
        fields = ("ensName", "ensKey", "ensRpcUrl")
        given, back = {k: self.c[k] for k in fields if k in self.c}, self.brought("ens")
        if back and back["ensName"] and "ensMirrorAdmissionFile" not in self.c and given.get("ensName", back["ensName"]) == back["ensName"]:
            return {**{k: back[k] for k in fields if k in back}, **given}
        chosen = self.done.get("names", {}).get("ens")
        selection = given or ({"ensName": chosen} if chosen else None)
        if selection and "hostnameMode" in self.c and "returning" not in self.c:
            selection["hostnameMode"] = self.c["hostnameMode"]
        return selection

    def redirect(self):
        """The certificate and records of the Handshake name, from a copy, the choices file or the names page."""
        if self.brought("hns"):
            return self.brought("hns")["primary" if "hostnameMode" in self.c else "redirect"]
        return self.done["identities"]["redirect"] if {"hnsHostname", "hostnameMode"} & self.c.keys() else self.done.get("names", {}).get("redirect")

    def directory(self, path, private=True, mode=None):
        """Private folders belong to the service account, all others to root."""
        path, mode = Path(path), mode or (0o700 if private else 0o755)
        for parent in reversed(path.parents):
            if not parent.exists():
                parent.mkdir(mode=0o755)
                parent.chmod(0o755)
        if not os.path.lexists(path):
            path.mkdir(mode=0o700)
            if private:
                self.h.own(path)
            else:
                path.chmod(mode)
        info = path.lstat()
        owner = self.h.identity().get("user", os.geteuid()) if private else os.geteuid()
        require(stat.S_ISDIR(info.st_mode) and path.resolve() == path and info.st_uid == owner
                and stat.S_IMODE(info.st_mode) == mode, "directory_unsafe", path=str(path))
        return path

    def write(self, path, data, mode=0o600, owned=False):
        fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=".write-")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data if type(data) is bytes else data.encode())
                f.flush()
                os.fchmod(f.fileno(), mode)
                os.fsync(f.fileno())
            if owned:
                self.h.own(temporary)
            os.replace(temporary, path)
            if path == self.root / "steps.json" and self.done.keys() & {"playback_intent", "member", "member_input", "returned"}:
                # The next command can publish its own durable evidence.
                self.sync_steps()
        except BaseException:
            Path(temporary).unlink(missing_ok=True)
            raise

    def sync_steps(self):
        directory = os.open(self.root, os.O_DIRECTORY | os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)

    def request(self, name, value):
        path = self.root / "requests" / (name + ".json")
        self.write(path, json.dumps(value), owned=True)
        return str(path)

    def step(self, name, action):
        if name not in self.done:
            print(json.dumps({"step": name}), flush=True)
            began, self.here.step = time.monotonic(), name
            try:
                result = action()
                settle(self.root)
                self.save(name, result)
            finally:
                self.here.step = None
            self.timing(name, began)
        return self.done[name]

    def timing(self, name, began):
        """Only a fixed step name and two numbers. Callers parse both output
        streams, so this has its own file. Its loss never fails a done step."""
        now = time.monotonic()
        self.note("timing.jsonl", [{"step": name, "monotonicMs": round(now * 1000), "elapsedMs": round((now - began) * 1000)}])

    def parts(self, command, began, heard):
        """What one command of the release took, and the parts it reported. Only
        fixed names and numbers. `step` is null for work between the steps."""
        now, step = time.monotonic(), getattr(self.here, "step", None)
        found = [(m[1].decode(), int(m[2])) for m in PART.finditer(heard)] + [("tree_check", int(m[1])) for m in TREE.finditer(heard)]
        self.note("timing-parts.jsonl", [
            {"step": step, "command": command, "part": part, "monotonicMs": round(now * 1000), "elapsedMs": elapsed}
            for part, elapsed in [*found, ("command", round((now - began) * 1000))]])

    def note(self, name, rows):
        with self.lock:
            try:
                fd = os.open(self.root / name, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
                with open(fd, "wb") as f:
                    f.write("".join(json.dumps(row) + "\n" for row in rows).encode())
            except OSError:
                pass

    def measured(self, command, argv, **options):
        """Run one command of the release as the service account."""
        began, heard = time.monotonic(), []
        done = self.h.run(argv, user=True, heard=heard.append, **options)
        self.parts(command, began, b"".join(heard))
        return done

    def save(self, name, result):
        with self.lock:
            self.done[name] = result
            self.write(self.root / "steps.json", json.dumps(self.done))
        return result

    def together(self, *names):
        """Overlap independent steps. Let each finish, then report a failure."""
        with ThreadPoolExecutor(len(names)) as pool:
            running = [pool.submit(self.step, name, getattr(self, name)) for name in names]
        for step in running:
            step.result()

    def node(self, script, *args, installed=False, allow=(0,), feed=None, seconds=900):
        args = [*map(str, args)]
        prefix, linux = self.h.tools(self.release if installed else Path(self.done["tools"]))
        action = args[args.index("--action") + 1] if "--action" in args else None
        if installed and action in SESSION.get(script, ()):
            if self.session is None:
                self.session = self.h.converse([*prefix, str(linux / "web2-host-session-cli.ts")])
            began = time.monotonic()
            text, heard = self.h.exchange(self.session, script, args)
            self.parts(script, began, heard)
            return json.loads(text)
        status, text = self.measured(script, [*prefix, str(linux / script), *args], allow=allow, feed=feed, seconds=seconds)
        return (status, text) if len(allow) > 1 else json.loads(text)

    def end_session(self):
        child, self.session = self.session, None
        if child is not None:
            self.h.hang_up(child)

    def docker(self, *args, **options):
        return self.h.root([self.h.docker, "--host", "unix://" + self.h.socket, *args], **options)

    def receiver(self, action, *args):
        return self.measured(RECEIVER, ["/usr/bin/python3", "-I", "-B", str(self.inbox / RECEIVER), action, str(self.inbox),
                                        self.c["shipment"]["sha256"], *map(str, args)], seconds=3600)
