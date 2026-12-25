"""Files, records and commands. Root never opens, makes or changes a file where
the service account can write. That account does it itself, in account.py, and
answers over a pipe."""
import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import shlex
import stat
import subprocess
import time

from base import (
    DOCKER, DOCKER_SOCKET, MAX, PYTHON, RECORDS, SETUP, UID, Stop, bounded, digest, give, plain_path, require, say, write,
)
from updates import Updates


LOGS = 3  # Of each action.


class Machine:
    updates = Updates()

    def __init__(self, site, release, command=(), repeat=None):
        """`release` is the digest of its shipment. `command` repeats the boot unit; `repeat` keeps the caller's options."""
        self.id, self.release, self.command = site, release, command
        self.repeat_command = command if repeat is None else repeat
        self.state = RECORDS / site / release[:16]
        self.work = SETUP / site / "upgrades" / release[:16]
        self.done, self.home, self.facts, self.locks, self.private = {}, "/", None, [], []

    # Records that only root can change.
    def open(self):
        """Three locks. The first is never passed on, and only root can open its
        file, so nothing the service account does can release it while this
        process lives. The upgrade and rollback tools inherit the other two, which
        keep a repeat out while such a tool outlives this process. All are per
        installation, so two deliveries exclude each other. The last is the one
        that host setup and the backup command take."""
        require((SETUP / self.id).is_dir() and not (SETUP / self.id).is_symlink(), "installation_unknown")
        self.own(RECORDS, self.state.parent)
        self.lock(self.state.parent / "runner.lock", "upgrade_already_running", self.private)
        self.lock(self.state.parent / "lock", "upgrade_already_running", self.locks)
        self.lock(SETUP / self.id / "lock", "setup_or_backup_running", self.locks)
        self.own(self.state)
        # Host setup keeps SETUP/<id> for root (web2-host-setup-cli.py). Only
        # the first folder is made there. The service account makes all below it.
        give(self.work.parent)
        self.folder(self.work)
        file = self.state / "steps.json"
        self.done = json.loads(file.read_bytes()) if file.exists() else {}
        for other in self.state.parent.glob("*/steps.json"):
            if other == file:
                continue
            row = json.loads(other.read_bytes())
            stage = row.get("stage", "ready")
            require(stage in ("ready", "done", "rolled_back") or (stage == "forward" and self.past_journal(row)),
                    "another_upgrade_is_unfinished", release=other.parent.name, next="Finish it first: repeat its command.")

    def past_journal(self, row):
        """A prior upgrade that crossed the switch and removed its journal."""
        binding = (row.get("facts") or {}).get("bindingDirectory")
        if row.get("stage") not in ("forward", "done") or not plain_path(binding):
            return False
        plans = Path(binding)
        done = plans / "web2-upgrade-completed.json"
        return self.present(done, plans / "web2-upgrade-journal.json", plans / "web2-restore-journal.json") == [done]

    def after_upgrade(self, root):
        """Whether a prior upgrade installed `root` and finished past its journal."""
        file = self.state / "steps.json"
        for other in self.state.parent.glob("*/steps.json"):
            if other == file:
                continue
            row = json.loads(other.read_bytes())
            if (row.get("place") or {}).get("root") == root and self.past_journal(row):
                return True
        return False

    def own(self, *folders):
        """Root's own records. The service account cannot enter them."""
        for path in folders:
            path.mkdir(mode=0o700, exist_ok=True)
            info = path.lstat()
            require(stat.S_ISDIR(info.st_mode) and path.resolve() == path and info.st_uid == os.geteuid()
                    and stat.S_IMODE(info.st_mode) == 0o700, "directory_unsafe", path=str(path))

    # Everything where the service account can write.
    def as_service(self, args, data=b"", fds=(), limit=65536, seconds=120):
        """Run account.py as the service account. Its answer is not trusted."""
        return self.run([PYTHON, "-I", "-B", Path(__file__).with_name("account.py"), *args], user=True, feed=data, fds=fds,
                        limit=limit, seconds=seconds).stdout

    def folder(self, path):
        self.as_service(["mkdir", path])

    def put(self, path, data):
        data = data if isinstance(data, bytes) else data.encode()
        self.as_service(["put", path, digest(data)], data)
        return digest(data)

    def put_file(self, path, source, pin):
        """Root opens its own file. The service account reads it through that."""
        fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            self.as_service(["put", path, pin, fd], fds=(fd,), seconds=3600)
        finally:
            os.close(fd)

    def get(self, path, pin=None, reason="service_file_unusable"):
        """One read gives the bytes that are both checked and used."""
        try:
            data = self.as_service(["get", path, MAX], limit=MAX)
        except Stop:
            raise Stop(reason, file=str(path)) from None
        require(pin is None or digest(data) == pin, reason, file=str(path))
        return data

    def present(self, *paths, how="exists"):
        """Those of the paths that exist, links included. With "in_use", without
        dead sockets."""
        found = json.loads(self.as_service([how, *paths]))
        return [p for p in paths if str(p) in found]

    def user(self):
        return pwd.getpwuid(UID).pw_name

    def repeat(self):
        """The exact command for a person's next run."""
        return shlex.join(["sudo", *self.repeat_command]) if self.repeat_command else ""

    def lock(self, path, reason, kept):
        """A tool that inherits the lock cannot write to its file. It could still
        release the lock, because flock belongs to the shared open file."""
        os.close(os.open(path, os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600))
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            os.close(fd)
            raise Stop(reason) from None
        kept.append(fd)

    def unlock(self):
        self.updates.release()
        for kept in (self.locks, self.private):
            while kept:
                os.close(kept.pop())

    def save(self, name, value):
        self.done[name] = value
        write(self.state / "steps.json", json.dumps(self.done))
        return value

    def step(self, name, action):
        if name not in self.done:
            say(step=name)
            self.save(name, action())
        return self.done[name]

    def run(self, argv, user=False, feed=None, docker_group=False, check=True, log=None, share_locks=False, fds=(), limit=MAX, seconds=None):
        began = time.time()
        who = {"user": UID, "group": UID, "extra_groups": [os.stat(DOCKER_SOCKET).st_gid] if docker_group else []} if user else {}
        name = os.path.basename(str(argv[0]))
        try:
            code, out, err = bounded([str(a) for a in argv], limit, cwd="/", timeout=seconds,
                                     **({"stdin": subprocess.DEVNULL} if feed is None else {"input": feed}),
                                     env={"HOME": self.home if user else "/root", "PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C.UTF-8"},
                                     umask=0o077 if user else 0o022, start_new_session=True,
                                     pass_fds=[*(self.locks if share_locks else ()), *fds], **who)
        except subprocess.TimeoutExpired:
            raise Stop("command_timed_out", command=name, seconds=seconds) from None
        done = subprocess.CompletedProcess(argv, code, out, err)
        row = {"argv": [str(a) for a in argv], "asServiceUser": user, "exit": code, "startedAt": round(began, 3),
               "seconds": round(time.time() - began, 3), "stdoutSha256": digest(out), "stderrSha256": digest(err),
               **({"digestsCoverOnlyTheStart": True} if max(len(out), len(err)) > limit else {})}
        receipts = self.state / "receipts.jsonl"
        if receipts.exists() and receipts.stat().st_size > MAX:
            os.replace(receipts, self.state / "receipts-before.jsonl")
        with open(receipts, "a", opener=lambda p, f: os.open(p, f | os.O_NOFOLLOW, 0o600)) as f:
            f.write(json.dumps(row) + "\n")
            f.flush()
            os.fsync(f.fileno())
        if log:
            write(self.state / f"{log}-{int(began)}.log", done.stdout + b"\n--- stderr\n" + done.stderr)
            # The boot unit can repeat this for days.
            for old in sorted(self.state.glob(f"{log}-[0-9]*.log"), key=lambda p: int(p.stem.rpartition("-")[2]))[:-LOGS]:
                old.unlink()
        if check and code:
            found = re.search(rb'"(?:error|code)": ?"([a-z][a-z0-9_]{2,96})"', err)
            raise Stop("command_failed", command=name, exit=code, **({"code": found[1].decode()} if found else {}))
        require(len(out) <= limit, "output_too_large", command=name)
        return done

    def release_tool(self, script, *args, **options):
        root = Path(self.done["place"]["root"])
        node = [root / "toolchain/node", "--import", root / "toolchain/node_modules/tsx/dist/loader.mjs"]
        file = script if str(script).startswith("/") else root / "source/deploy/linux" / script
        return self.run([*node, file, *args], user=True, **options)

    def helper(self, action, **request):
        try:
            out = self.release_tool("web2-upgrade-host-facts.ts", action, feed=json.dumps(request).encode())
        except KeyboardInterrupt:
            self.clear_copies()  # The program was killed, perhaps while it copied the database.
            raise
        return json.loads(out.stdout)

    def clear_copies(self):
        """What a killed look at the database left. It would take the space that the
        next one needs. An earlier release or web2-host-inspect.ts leaves it in /tmp."""
        self.as_service(["clear_copies", "/tmp", *([self.facts["maintenanceDirectory"]] if self.facts else [])])

    def docker(self, *args, **options):
        return self.run([DOCKER, "--host", "unix://" + DOCKER_SOCKET, *args], **options)

    def docker_folders(self):
        """Where Docker writes images, the main one last. As dockerFolders in web2-upgrade-space.ts."""
        info = json.loads(self.docker("info", "--format", "{{json .}}").stdout)
        root = info.get("DockerRootDir")
        root = root if isinstance(root, str) and plain_path(root) else "/var/lib/docker"
        return [root] if info.get("Driver") == "overlay2" else [root, "/var/lib/containerd"]
