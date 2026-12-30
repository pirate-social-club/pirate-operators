"""What every part of the upgrade program shares: refusals, digests and safe files."""
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import threading
import time

UID = 1000
SETUP, KEYS = Path("/var/lib/pirate-web2-setup"), Path("/var/lib/pirate-web2-keys")
RECORDS = Path("/var/lib/pirate-web2-upgrade")  # Only root can enter.
SYSTEM, RUNTIME, RUN = Path("/etc/systemd/system"), Path("/run/systemd/system"), Path("/run")
WANTS = SYSTEM / "multi-user.target.wants"
SRV = Path("/srv")  # Every release has its own folder below it.
LOCK = "active-web2-service.json"
SOCKETS = ("pin", "speech")  # A clean stop removes these.
KEPT_SOCKETS = ("telegram", "dance-renderer")  # The release never removes these. Dead ones refuse connections.
DOCKER, DOCKER_SOCKET = "/usr/bin/docker", "/run/docker.sock"
PYTHON = "/usr/bin/python3"
MAX = 16 * 1024 ** 2  # The release's own limit for a private record.
UNSAFE = re.compile(r"""[\s"'`$%;&|<>\\*?\[\]{}()\x00-\x1f\x7f]""")  # web2-host-provision.ts
MOUNTS = Path("/proc/self/mountinfo")
SPACE_LEFT = 2 * 1024 ** 3  # For the running site on every disk, as in web2-upgrade-space.ts.
TEMPORARY_LEFT = 32 * 1024 ** 2  # The same for a disk that holds only temporary files, often a part of the memory.
SPACE_MARGIN = 512 * 1024 ** 2  # The release checks again after the stop. It must not refuse what was accepted here.
STEP, STEP_FILES = 64 * 1024 ** 2, 200  # What is deleted before the disk gets time for the site.
HEX, IMAGE = re.compile("[0-9a-f]{64}"), re.compile("sha256:[0-9a-f]{64}")
RESTING = ("ready", "done", "rolled_back", "superseded")


class Stop(Exception):
    def __init__(self, reason, status=1, **facts):
        super().__init__(reason)
        self.reason, self.status, self.facts = reason, status, facts


def require(ok, reason, status=1, **facts):
    if not ok:
        raise Stop(reason, status, **facts)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb", opener=lambda p, f: os.open(p, f | os.O_NOFOLLOW)) as f:
        while chunk := f.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def digest(data):
    return hashlib.sha256(data if isinstance(data, bytes) else data.encode()).hexdigest()


def plain_path(value):
    return isinstance(value, str) and os.path.isabs(value) and os.path.normpath(value) == value and not UNSAFE.search(value)


def same(a, b):
    """As JSON, where true is not 1 and false is not 0."""
    return json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True)


def canonical_digest(value):
    """As in profile-canonical.ts: keys in UTF-16 order and no spaces."""
    def ordered(v):
        if isinstance(v, dict):
            return {k: ordered(v[k]) for k in sorted(v, key=lambda k: k.encode("utf-16-be"))}
        return [ordered(x) for x in v] if isinstance(v, list) else v
    return hashlib.sha256(json.dumps(ordered(value), ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def disk(path):
    """The disk that holds this path, which may not exist yet, and what an ordinary
    account may still write there."""
    path = Path(path)
    while True:
        try:
            return os.stat(path).st_dev, shutil.disk_usage(path).free
        except FileNotFoundError:  # Any other error is no answer.
            if path == path.parent:
                raise
        path = path.parent


def discard_mounts(folders):
    """Where the disks of these folders are mounted with `discard`. As setup does it
    in web2-host-setup/host.py. Only for a warning, so no answer is none."""
    try:
        devices = {disk(folder)[0] for folder in folders}
        rows = [line.partition(" - ") for line in MOUNTS.read_text(errors="replace").splitlines()]
    except OSError:
        return []
    wanted, found = {f"{os.major(device)}:{os.minor(device)}" for device in devices}, []
    for left, _, right in rows:
        fields, options = left.split(), right.split()
        if len(fields) > 5 and len(options) > 2 and fields[2] in wanted and "discard" in f"{fields[5]},{options[2]}".split(","):
            found.append(fields[4])
            wanted.remove(fields[2])  # A disk can be mounted more than once.
    return found


def require_space(needs, margin=0, temporary=()):
    """`needs` and `temporary` give (folder, bytes) pairs. Folders on one disk
    share its space."""
    disks = {}
    for folder, size, left in (*((*row, SPACE_LEFT + margin) for row in needs), *((*row, TEMPORARY_LEFT) for row in temporary)):
        try:
            device, free = disk(folder)
        except OSError:
            raise Stop("disk_space_unknown", folder=str(folder),
                       next="The free space there cannot be read. Nothing was stopped or changed.") from None
        row = disks.setdefault(device, {"folders": [], "freeBytes": free, "requiredBytes": left})
        if str(folder) not in row["folders"]:
            row["folders"].append(str(folder))
        row["requiredBytes"] += size
    short = [{**row, "missingBytes": row["requiredBytes"] - row["freeBytes"]} for row in disks.values()
             if row["freeBytes"] < row["requiredBytes"]]
    room = ", ".join(f"{-(-row['missingBytes'] * 10 // 1024 ** 3) / 10} GiB on the disk of {row['folders'][0]}" for row in short)
    require(not short, "disk_space_insufficient", disks=short,
            next=f"Not enough disk space for the upgrade. Nothing was stopped or changed. Free or add at least {room}, "
                 "then repeat the command. Do not delete files of the site or of this upgrade.")
    say(check="disk_space", disks=list(disks.values()))


def utc(milliseconds):
    return datetime.fromtimestamp(milliseconds / 1000, timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")


def say(**row):
    # A lost terminal must not stop the switch halfway. The receipts remain.
    try:
        print(json.dumps(row), flush=True)
    except OSError:
        pass


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write(path, data, mode=0o600):
    """Replace a file so that a power loss leaves the old or the new bytes. `data`
    is text, bytes, or chunks from a generator, which can still refuse at its end."""
    path = Path(path)
    temporary = path.with_name(f".{path.name}.write")
    temporary.unlink(missing_ok=True)  # From a run that was killed.
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "wb") as f:
            for chunk in [data.encode()] if isinstance(data, str) else [data] if isinstance(data, bytes) else data:
                f.write(chunk)
            os.fchmod(f.fileno(), mode)
            f.flush()
            os.fsync(f.fileno())
        os.replace(temporary, path)
        sync_dir(path.parent)
    except BaseException:
        temporary.unlink(missing_ok=True)
        raise


def remove(path):
    """Delete a file or a folder in small steps, each written to the disk before the
    next. A disk with `discard` clears what is deleted at once, and one large piece
    can stall it for the site. Follows no link. False if nothing was there."""
    path = Path(path)
    if not os.path.lexists(path):
        return False
    freed, count = 0, 0
    def rest(fd):
        nonlocal freed, count
        began = time.monotonic()
        os.fsync(fd)
        time.sleep(max(0.05, time.monotonic() - began))
        freed = count = 0
    def unlink(name, above):
        nonlocal freed, count
        info = os.stat(name, dir_fd=above, follow_symlinks=False)
        if stat.S_ISREG(info.st_mode) and info.st_size > STEP and info.st_nlink == 1:
            reading = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=above)
            os.fchmod(reading, 0o600)
            os.close(reading)
            fd = os.open(name, os.O_WRONLY | os.O_NOFOLLOW, dir_fd=above)
            try:
                for size in range(info.st_size - STEP, 0, -STEP):
                    os.ftruncate(fd, size)
                    rest(fd)
            finally:
                os.close(fd)
        os.unlink(name, dir_fd=above)
        freed, count = freed + min(info.st_size, STEP), count + 1
        if freed >= STEP or count >= STEP_FILES:
            rest(above)
    above = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        if not stat.S_ISDIR(path.lstat().st_mode):
            unlink(path.name, above)
        else:
            for *_, fd in os.fwalk(path):
                os.fchmod(fd, 0o700)  # A release is read-only.
            for _, folders, names, fd in os.fwalk(path, topdown=False):
                for name in names:
                    unlink(name, fd)
                for name in folders:  # A link to a folder is one of them.
                    if stat.S_ISLNK(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode):
                        os.unlink(name, dir_fd=fd)
                    else:
                        os.rmdir(name, dir_fd=fd)
            os.rmdir(path)
        os.fsync(above)
    finally:
        os.close(above)
    return True


def bounded(argv, limit, input=None, timeout=None, **options):
    """`subprocess.run` that keeps at most `limit` + 1 bytes of each stream. It
    reads on and drops the rest, so much output neither fills the memory nor
    stops a program halfway. After Ctrl-C the program is gone, not only killed."""
    kept, pipes, readers = (bytearray(), bytearray()), [os.pipe(), os.pipe()], []
    def drain(fd, data):
        with os.fdopen(fd, "rb", buffering=0) as f:
            while chunk := f.read(65536):
                data += chunk[:limit + 1 - len(data)]
    for (reading, _), data in zip(pipes, kept):
        readers.append(threading.Thread(target=drain, args=(reading, data), daemon=True))
        readers[-1].start()
    try:
        with subprocess.Popen(argv, stdout=pipes[0][1], stderr=pipes[1][1],
                              **({} if input is None else {"stdin": subprocess.PIPE}), **options) as program:
            try:
                program.communicate(input, timeout)
            except BaseException:
                if options.get("start_new_session"):
                    try:
                        os.killpg(program.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                try:
                    program.kill()
                except ProcessLookupError:
                    pass
                program.wait()
                raise
            code = program.returncode
    finally:
        for _, writing in pipes:
            os.close(writing)
    for reader in readers:
        reader.join(10)  # A process that outlives the program can keep the pipe open.
    return (code, *map(bytes, kept))


def give(folder):
    """An empty private folder for the service account, inside a folder that only
    root can change. So nobody can swap it between the two calls."""
    above = folder.parent.lstat()
    require(stat.S_ISDIR(above.st_mode) and folder.parent.resolve() == folder.parent and above.st_uid == os.geteuid()
            and not above.st_mode & 0o022, "directory_unsafe", path=str(folder.parent))
    if not os.path.lexists(folder):
        folder.mkdir(mode=0o700)
    info = folder.lstat()
    # A crash between the two calls leaves an empty folder that root owns.
    if stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() != UID and not any(folder.iterdir()):
        os.chown(folder, UID, UID)
        info = folder.lstat()
    require(stat.S_ISDIR(info.st_mode) and folder.resolve() == folder and info.st_uid == UID and stat.S_IMODE(info.st_mode) == 0o700,
            "directory_unsafe", path=str(folder))
    sync_dir(folder.parent)
