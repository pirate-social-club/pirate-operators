"""Run the real receiver with one fault at the system call boundary.

Usage: python3 -I -B web2-importer-faults.py RECEIVER FAULT ROOT EVENTS ARGS...
Nothing in the receiver is replaced. Only libc calls, os.fsync and os.fchmod are
wrapped, so its own error handling decides the outcome. EVENTS receives one JSON
line per call, written before the next step so it survives SIGKILL.
"""
import ctypes
import errno
import importlib.util
import json
import os
from pathlib import Path
import signal
import stat
import sys

receiver, fault, root, events, *args = sys.argv[1:]
root = Path(root)
real_cdll, real_fsync, real_fchmod, real_uname = ctypes.CDLL, os.fsync, os.fchmod, os.uname
log = os.open(events, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_APPEND, 0o600)


def record(call, **detail):
    # What another process could find at the release path at this moment.
    row = {"call": call, "published": os.path.lexists(root), **detail}
    os.write(log, (json.dumps(row) + "\n").encode())


def reach(point):
    if fault == "kill-" + point:
        os.kill(os.getpid(), signal.SIGKILL)


def target(fd):
    return os.readlink("/proc/self/fd/" + str(fd))


def fail(code):
    ctypes.set_errno(code)
    return -1


class Libc:
    def __init__(self, *a, **k):
        self.real = real_cdll(*a, **k)

    def __getattr__(self, name):
        if name == "syncfs" and fault == "syncfs-missing":
            raise AttributeError(name)
        return {"syncfs": self.syncfs, "renameat2": self.renameat2}[name]

    def syncfs(self, fd):
        stage = Path(target(fd))
        inventory = [p for p in stage.rglob("*") if p.is_file()]
        record("syncfs", path=str(stage), files=len(inventory),
               sealed=all(stat.S_IMODE(p.stat().st_mode) & 0o222 == 0 for p in [stage, *stage.rglob("*")]),
               parentMode=stat.S_IMODE(stage.parent.stat().st_mode))
        reach("before-syncfs")
        if fault.startswith("syncfs-"):
            return fail(getattr(errno, fault[7:]))
        result = self.real.syncfs(fd)
        reach("after-syncfs")
        return result

    def renameat2(self, *a):
        record("rename", source=os.fsdecode(a[1]), target=os.fsdecode(a[3]))
        if fault == "rename-EIO":
            return fail(errno.EIO)
        result = self.real.renameat2(*a)
        reach("after-rename")
        return result


def fsync(fd):
    path = target(fd)
    record("fsync", path=path)
    if fault == "parent-fsync-EIO" and path == str(root.parent) and os.path.lexists(root):
        raise OSError(errno.EIO, os.strerror(errno.EIO))
    real_fsync(fd)


def fchmod(fd, mode):
    held = {os.path.realpath("/proc/self/fd/" + n) for n in os.listdir("/proc/self/fd")}
    record("extract", path=target(fd), syncTargetOpen=any(
        Path(p).parent == root.parent and Path(p).name.startswith(".shipment-") for p in held))
    if fault == "corrupt-stage":
        os.pwrite(fd, b"X", 0)  # after the receiver hashed what it wrote
    real_fchmod(fd, mode)
    reach("extract")


ctypes.CDLL, os.fsync, os.fchmod = Libc, fsync, fchmod
if fault == "old-kernel":
    os.uname = lambda: os.uname_result((*real_uname()[:2], "5.4.0-1-generic", *real_uname()[3:]))
sys.argv = [receiver, *args]
spec = importlib.util.spec_from_file_location("receiver", receiver)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
try:
    module.main()
except Exception as error:
    print(json.dumps({"error": type(error).__name__, "errno": getattr(error, "errno", None), "message": str(error)}),
          file=sys.stderr)
    sys.exit(1)
