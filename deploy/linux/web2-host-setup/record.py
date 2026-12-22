"""Private files, the record of finished steps, and the release's own commands."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import stat
import tempfile
import threading

from web2_host_setup_base import require

RECEIVER = "web2-release-shipment-cli.py"


class Record:
    def __init__(self, host, choices, approve=None, key=None):
        self.h, self.c, self.approve, self.key = host, choices, approve, key
        self.id = choices["hostname"].replace(".", "-")
        self.root = host.setup / self.id
        self.inbox, self.keys = self.root / "inbox", host.keys / self.id
        self.library = host.library / self.id
        self.run_dir = host.runtime / ("pirate-" + hashlib.sha256(self.id.encode()).hexdigest()[:12])
        self.units = {"web": f"pirate-web2-{self.id}.service", "agent": f"pirate-web2-agent-{self.id}.service"}
        self.done, self.lock = {}, threading.Lock()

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
        except BaseException:
            Path(temporary).unlink(missing_ok=True)
            raise

    def request(self, name, value):
        path = self.root / "requests" / (name + ".json")
        self.write(path, json.dumps(value), owned=True)
        return str(path)

    def step(self, name, action):
        if name not in self.done:
            print(json.dumps({"step": name}), flush=True)
            self.save(name, action())
        return self.done[name]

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

    def node(self, script, *args, installed=False, allow=(0,), feed=None):
        prefix, linux = self.h.tools(self.release if installed else Path(self.done["tools"]))
        status, text = self.h.run([*prefix, str(linux / script), *map(str, args)], user=True, allow=allow, feed=feed)
        return (status, text) if len(allow) > 1 else json.loads(text)

    def docker(self, *args, **options):
        return self.h.root([self.h.docker, "--host", "unix://" + self.h.socket, *args], **options)

    def receiver(self, action, *args):
        return self.h.run(["/usr/bin/python3", "-I", "-B", str(self.inbox / RECEIVER), action, str(self.inbox),
                           self.c["shipment"]["sha256"], *map(str, args)], user=True, seconds=3600)
