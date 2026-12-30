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
    DOCKER, DOCKER_SOCKET, MAX, PYTHON, RECORDS, RESTING, SETUP, SYSTEM, UID, Stop, bounded, digest, give, plain_path, require, say, write,
)
from updates import Updates


LOGS = 3  # Of each action.
# Time limits against hanging forever: 3600s for DB-copying helpers, 900s for
# private-playback (verifies an entire release tree), 300s for the rest.
HELPER_DEFAULT_WAIT = 300
HELPER_WAIT = {
    "live-work": 3600,
    "reward-payments": 3600,
    "private-playback": 900,
}


class Machine:
    updates = Updates()

    def __init__(self, site, release, command=(), repeat=None, continuing=False):
        """`release` is the digest of its shipment. `command` repeats the boot unit; `repeat` keeps the caller's options."""
        self.id, self.release, self.command, self.continuing = site, release, command, continuing
        self.repeat_command = command if repeat is None else repeat
        self.state = RECORDS / site / release[:16]
        self.work = SETUP / site / "upgrades" / release[:16]
        self.done, self.home, self.facts, self.locks, self.private, self.takeover = {}, "/", None, [], [], []
        self._wrote_running = False

    # Records that only root can change.
    def open(self, take_over=True):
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
        self.set_running("preparing")
        self.own(self.state)
        file = self.state / "steps.json"
        self.done = json.loads(file.read_bytes()) if file.exists() else {}
        self.require_current_generation(exact=(self.done.get("stage") in ("forward", "done")))
        self.takeover = []
        for other in self.state.parent.glob("*/steps.json"):
            if other == file:
                continue
            row = json.loads(other.read_bytes())
            stage = row.get("stage", "ready")
            if stage in RESTING and not (stage == "ready" and row.get("stopped")):
                continue
            if take_over and stage == "forward" and self.can_take_over(row):
                self.takeover.append((other, row))
                continue
            other_repeat = self.other_repeat(other.parent.name, row)
            raise Stop("another_upgrade_is_unfinished", release=other.parent.name,
                       next="Finish it first: repeat its command.", **({"repeat": other_repeat} if other_repeat else {}))
        # Host setup keeps SETUP/<id> for root (web2-host-setup-cli.py). Only
        # the first folder is made there. The service account makes all below it.
        give(self.work.parent)
        self.folder(self.work)

    def other_repeat(self, prefix, row):
        """The command that really repeats another unfinished upgrade, if known."""
        cmd = row.get("command")
        if isinstance(cmd, list) and cmd and all(isinstance(part, str) for part in cmd):
            return shlex.join(["sudo", *cmd])
        try:
            text = self.read_unit(self.boot_unit())
        except (Stop, OSError, AttributeError):
            return None
        for line in text.splitlines():
            if line.startswith("ExecStart=") and prefix in line:
                try:
                    parts = [part for part in shlex.split(line.partition("=")[2]) if part != "--continue"]
                except ValueError:
                    return None
                if parts:
                    return shlex.join(["sudo", *parts])
        return None

    def retire_superseded(self):
        """Close any stuck forward release durably once this release has armed itself."""
        if not self.takeover:
            return
        self.retire_boot_unit()
        for other, row in self.takeover:
            write(other, json.dumps({**row, "stage": "superseded", "supersededBy": self.release}))
        self.takeover = []

    def retire_boot_unit(self):
        pass

    def check_takeover_current(self):
        """Refuse if a forward release that this preparation saw has finished in between."""
        for prefix in self.done.get("supersedes") or ():
            path = self.state.parent / prefix / "steps.json"
            if not path.exists():
                continue
            row = json.loads(path.read_bytes())
            stage = row.get("stage", "ready")
            if stage == "forward" or (stage == "superseded" and row.get("supersededBy") == self.release):
                continue
            self.done.pop("supersedes", None)
            self.drop("facts")
            self.save("attempt", self.attempt())
            raise Stop("installed_site_changed",
                       next="The earlier upgrade finished in between. Nothing was stopped. Repeat the command to prepare again.")

    def completed_generation(self, binding):
        """Generation named by web2-upgrade-completed.json, None if absent, -1 if unreadable."""
        if not plain_path(binding):
            return -1
        done = Path(binding) / "web2-upgrade-completed.json"
        if not self.present(done):
            return None
        try:
            generation = json.loads(self.get(done)).get("generation")
        except (Stop, ValueError, AttributeError):
            return -1
        return generation if type(generation) is int and generation >= 2 else -1

    def past_journal(self, row):
        """A prior upgrade whose completed record names its own next generation and whose journals are gone."""
        facts = row.get("facts") or {}
        binding, target = facts.get("bindingDirectory"), facts.get("nextGeneration")
        if row.get("stage") not in ("forward", "done", "superseded") or not plain_path(binding) or type(target) is not int:
            return False
        plans = Path(binding)
        done = plans / "web2-upgrade-completed.json"
        if self.present(done, plans / "web2-upgrade-journal.json", plans / "web2-restore-journal.json") != [done]:
            return False
        return self.completed_generation(binding) == target

    def can_take_over(self, row):
        """Whether a stuck forward upgrade already wrote its new units and completed its generation."""
        new = (row.get("plan") or {}).get("new")
        units = (f"pirate-web2-{self.id}.service", f"pirate-web2-agent-{self.id}.service")
        if not self.past_journal(row) or not isinstance(new, dict) or not all(isinstance(new.get(u), str) for u in units):
            return False
        try:
            return all(self.read_unit(u) == new[u] for u in units)
        except Stop:
            return False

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

    def require_current_generation(self, exact=False):
        """Refuse if this record is superseded or belongs to an older generation than the site."""
        require(self.stage() != "superseded", "upgrade_superseded", by=self.done.get("supersededBy"),
                next="A newer release took over from this upgrade. Nothing was changed. Use the newer release.")
        facts = self.done.get("facts") or {}
        target = facts.get("nextGeneration")
        if type(target) is not int:
            return
        present = self.completed_generation(facts.get("bindingDirectory"))
        ok = (present == target) if exact else (target == 2 if present is None else target in (present, present + 1))
        require(ok, "upgrade_generation_outdated", targetGeneration=target, installedGeneration=present,
                next="This upgrade is for an older generation than the site runs now. Nothing was changed.")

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

    def running_file(self):
        return self.state.parent / "running.json"

    def set_running(self, phase, read_this_file=None):
        if not self.private:
            return
        row = {"phase": phase, "pid": os.getpid(), "release": self.release[:16],
               **({"readThisFile": str(read_this_file)} if read_this_file else {})}
        write(self.running_file(), json.dumps(row))
        self._wrote_running = True

    def running_detail(self, runner_free=False):
        info = {}
        try:
            raw = json.loads(Machine.running_file(self).read_bytes())
            if isinstance(raw, dict):
                info = raw
        except (OSError, ValueError):
            pass
        switching = runner_free or info.get("phase") == "switching" or os.path.lexists(SYSTEM / f"community-upgrade-{self.id}.service")
        if not switching:
            for other in self.state.parent.glob("*/steps.json"):
                try:
                    row = json.loads(other.read_bytes())
                except (OSError, ValueError):
                    continue
                stage = row.get("stage", "ready")
                if stage not in RESTING or (stage == "ready" and row.get("stopped")):
                    switching = True
                    break
        if switching:
            return {"phase": "switching",
                    "next": f"The switch has begun and goes on by itself; the site may be down until it finishes. "
                            f"Wait for it to end, or watch it with: journalctl -fu community-upgrade-{self.id}.service"}
        phase = info.get("phase")
        pid = info.get("pid") if type(info.get("pid")) is int and info.get("pid") > 1 else None
        access = info.get("readThisFile") if isinstance(info.get("readThisFile"), str) and info.get("readThisFile") else None
        stop_hint = f"press Ctrl-C in that terminal (or run: sudo kill -INT {pid})" if pid else "press Ctrl-C in that terminal"
        if phase in ("awaiting_owner_approval", "awaiting_names"):
            what = "owner's approval" if phase == "awaiting_owner_approval" else "the owner to choose names"
            open_hint = f"Open the link in {access}, or " if access else ""
            return {"phase": phase, **({"readThisFile": access} if access else {}), **({"pid": pid} if pid else {}),
                    "next": f"Another upgrade is waiting for {what}; nothing has been stopped yet. {open_hint}{stop_hint} to end the wait and free the locks."}
        if phase == "preparing":
            return {"phase": "preparing", **({"pid": pid} if pid else {}),
                    "next": f"Another upgrade is still preparing before stopping the site; nothing has been stopped yet. Wait for it, or {stop_hint} to stop it and free the locks."}
        return {"phase": "unknown",
                "next": f"Another upgrade holds the lock, and no switch has begun yet. Check its terminal or run: sudo systemctl status community-upgrade-{self.id}.service."}

    def lock(self, path, reason, kept):
        """A tool that inherits the lock cannot write to its file. It could still
        release the lock, because flock belongs to the shared open file."""
        os.close(os.open(path, os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600))
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            os.close(fd)
            if reason == "upgrade_already_running":
                raise Stop(reason, **Machine.running_detail(self, runner_free=(path.name == "lock"))) from None
            raise Stop(reason) from None
        kept.append(fd)

    def unlock(self):
        self.updates.release()
        if getattr(self, "_wrote_running", False):
            self._wrote_running = False
            try:
                Machine.running_file(self).unlink(missing_ok=True)
            except OSError:
                pass
        for kept in (self.locks, self.private):
            while kept:
                os.close(kept.pop())

    def save(self, name, value):
        if self.command and "command" not in self.done:
            self.done["command"] = list(self.command)
        if name == "facts":
            if self.takeover:
                self.done["supersedes"] = [other.parent.name for other, _ in self.takeover]
            else:
                self.done.pop("supersedes", None)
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
        seconds = HELPER_WAIT.get(action, HELPER_DEFAULT_WAIT)
        try:
            out = self.release_tool("web2-upgrade-host-facts.ts", action, feed=json.dumps(request).encode(), seconds=seconds)
        except KeyboardInterrupt:
            self.clear_copies()  # The program was killed, perhaps while it copied the database.
            raise
        except Stop as error:
            if error.reason == "command_timed_out":
                error.facts.setdefault("action", action)
                try:
                    self.clear_copies()
                except Stop as cleanup:
                    say(warning="clear_copies_failed", reason=cleanup.reason)
            raise
        return json.loads(out.stdout)

    def clear_copies(self):
        """What a killed look at the database left. It would take the space that the
        next one needs. An earlier release or web2-host-inspect.ts leaves it in /tmp."""
        out = self.as_service(["clear_copies", "/tmp", *([self.facts["maintenanceDirectory"]] if self.facts else [])])
        try:
            row = json.loads(out) if out else {}
        except ValueError:
            row = {}
        count = row.get("count", 0) if isinstance(row, dict) else 0
        if count:
            say(warning="clear_copies_failed", count=count, paths=row.get("paths", []))

    def docker(self, *args, **options):
        return self.run([DOCKER, "--host", "unix://" + DOCKER_SOCKET, *args], **options)

    def docker_folders(self):
        """Where Docker writes images, the main one last. As dockerFolders in web2-upgrade-space.ts."""
        info = json.loads(self.docker("info", "--format", "{{json .}}").stdout)
        root = info.get("DockerRootDir")
        root = root if isinstance(root, str) and plain_path(root) else "/var/lib/docker"
        return [root] if info.get("Driver") == "overlay2" else [root, "/var/lib/containerd"]
