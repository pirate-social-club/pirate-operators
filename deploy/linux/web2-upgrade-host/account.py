"""The only code that touches files where the service account can write. It runs
as that account, so a planted link leads to nothing the account could not reach
by itself. Root checks every answer."""
import ctypes
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import socket
import stat
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # Isolated Python leaves it out.
from base import UID, Stop, require, sha256, sync_dir, write  # noqa: E402


def private(path):
    """A folder of this account that nobody else can enter, made if it is missing."""
    if not os.path.lexists(path):
        if not os.path.lexists(path.parent):
            private(path.parent)
        path.mkdir(mode=0o700)
        sync_dir(path.parent)
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and path.resolve() == path and info.st_uid == UID and stat.S_IMODE(info.st_mode) == 0o700,
            "directory_unsafe", path=str(path))


def regular(path):
    """Never follows a link and never waits for a pipe."""
    f = os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb")
    if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
        f.close()
        raise Stop("file_unsafe", path=str(path))
    return f


def folder_bytes(folder):
    """The running service can remove a journal between the two reads."""
    total = 0
    with os.scandir(folder) as rows:
        for row in rows:
            try:
                total += folder_bytes(row.path) if row.is_dir(follow_symlinks=False) else row.stat(follow_symlinks=False).st_size
            except FileNotFoundError:
                pass
    return total


def in_use(path):
    """False only if nothing is there, or a socket that refuses connections. Any
    doubt counts as in use, and only a real socket is ever connected to. Removes
    nothing."""
    try:
        if stat.S_ISSOCK(os.lstat(path).st_mode):
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
                s.settimeout(2)
                s.connect(path)
    except (FileNotFoundError, ConnectionRefusedError):
        return False
    except OSError:
        pass
    return True


def pinned_chunks(source, pin):
    h = hashlib.sha256()
    while chunk := source.read(1024 * 1024):
        h.update(chunk)
        yield chunk
    require(h.hexdigest() == pin, "release_file_changed")


def files(args):
    """The only code that opens, makes or moves anything where the service account
    can write. It runs as that account, so a planted link leads to nothing that
    the account could not reach by itself."""
    action, *args = args
    path = Path(args[0])
    if action == "mkdir":
        private(path)
    elif action == "exists":
        return json.dumps([p for p in args if os.path.lexists(p)]).encode()
    elif action == "in_use":
        return json.dumps([p for p in args if in_use(p)]).encode()
    elif action == "size":
        return str(folder_bytes(path)).encode()
    elif action == "get":
        with regular(path) as f:
            found = f.read(int(args[1]) + 1)
        require(len(found) <= int(args[1]), "file_too_large", path=str(path))
        return found
    elif action == "put":
        private(path.parent)
        try:
            with regular(path) as f:
                for _ in pinned_chunks(f, args[1]):
                    pass
            return b""  # Complete since an earlier run.
        except (OSError, Stop):
            pass
        with os.fdopen(os.dup(int(args[2])), "rb") if len(args) == 3 else sys.stdin.buffer as source:
            write(path, pinned_chunks(source, args[1]))
    elif action == "forget":
        path.unlink(missing_ok=True)
    elif action == "aside":  # Only a file that is not complete JSON.
        if os.path.lexists(path):
            with regular(path) as f:
                found = f.read()
            try:
                json.loads(found)
            except ValueError:
                os.replace(path, args[1])
                sync_dir(path.parent)
                return b"moved"
    else:
        raise Stop("usage")
    return b""


def child(action, inbox, pin, receiver_pin):
    """Uses the checked functions of the shipped receiver."""
    inbox = Path(inbox)
    file = inbox / "web2-release-shipment-cli.py"
    require(sha256(file) == receiver_pin, "receiver_changed")
    spec = importlib.util.spec_from_file_location("receiver", file)
    r = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(r)
    m, body, expected, _files, image = r.verify(inbox, pin)
    inputs = (inbox / r.ARCHIVE, body["files"], m["fileModesDigest"])
    derived = image["derivedManifest"]
    result = {"root": body["root"], "imageId": expected["Id"], "planDirectory": m["oci"]["planDirectory"],
              "sourceHead": m["sourceHead"], "derivedManifest": derived["digest"] if derived else None}
    if action == "verify":
        r.release_tar(*inputs)
        return result
    r.verify_inspect(json.loads(sys.stdin.buffer.read()), expected, image)
    root = r.canonical(body["root"])
    r.private_dir(root.parent)
    layout = r.release_tar(*inputs)
    if not os.path.lexists(root):
        # The same sequence as the receiver's own import.
        stage = Path(tempfile.mkdtemp(prefix=".shipment-", dir=root.parent))
        r.private_dir(stage)
        fd = r.open_sync_target(stage)
        try:
            require(r.release_tar(*inputs, stage) == layout, "release_changed_during_copy")
            r.walk(stage, body["files"], layout)
            r.sync_filesystem(fd, stage)
        finally:
            os.close(fd)
        rename = ctypes.CDLL(None, use_errno=True).renameat2
        require(rename(-100, os.fsencode(stage), -100, os.fsencode(root), 1) == 0, "release_promotion_refused")
        r.sync_dir(root.parent)
    r.walk(root, body["files"], layout)
    return result


def main(args):
    require(os.getuid() == UID and sys.flags.isolated, "service_account_required")
    os.umask(0o077)
    if args[0] in ("verify", "place"):
        return json.dumps(child(*args)).encode()
    return files(args)


if __name__ == "__main__":
    try:
        sys.stdout.buffer.write(main(sys.argv[1:]))
    except Stop as stop:
        print(json.dumps({"error": stop.reason, **stop.facts}), file=sys.stderr)
        sys.exit(1)
