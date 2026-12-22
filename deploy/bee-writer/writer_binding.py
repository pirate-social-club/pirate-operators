"""Private files, and the one-time creation of the proxy's binding file."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import time

MIB = 1024 ** 2
BINDINGS, STAGED = "batch-bindings.json", "batch-bindings.json.install"
SCHEMA, MARKER_SCHEMA = "pirate.bee-proxy-batch-bindings/1", "pirate.bee-writer-binding-file/1"
EMPTY = b'{"schema":"pirate.bee-proxy-batch-bindings/1","bindings":{}}'
MARKER = "binding-file.json"
RECOVERY = "README.md, section 'Lost or damaged binding file'"
READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


class Stop(Exception):
    """A refusal or a normal pause. Its text is always safe to print."""
    def __init__(self, code, status=1, **detail):
        super().__init__(code)
        self.report = {"status" if status == 3 else "error": code, **detail}
        self.status = status


def require(ok, code, **detail):
    if not ok:
        raise Stop(code, **detail)


def compact(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def strict_json(data, code):
    """Whitespace apart, the text must be what the value prints as. This exposes repeated keys."""
    try:
        text = data.decode()
        value = json.loads(text)
        require(re.sub(r"\s", "", text) == compact(value), code)
        return value
    except (ValueError, RecursionError):
        raise Stop(code)


def valid_bindings(data, retained=()):
    """The same rules as parseBindings in bee-proxy.mjs."""
    try:
        doc = strict_json(data, "invalid")
        if type(doc) is not dict or set(doc) != {"schema", "bindings"} or doc["schema"] != SCHEMA:
            return False
        for batch, row in doc["bindings"].items():
            at = row["boundAtUtc"]
            if (not re.fullmatch("[0-9a-f]{64}", batch) or batch in retained or set(row) != {"site", "feedOwner", "boundAtUtc"}
                    or not re.fullmatch("[a-z0-9][a-z0-9-]{0,53}", row["site"])
                    or not re.fullmatch("(?!0+$)[0-9a-f]{40}", row["feedOwner"])
                    or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", at)):
                return False
            time.strptime(at[:19], "%Y-%m-%dT%H:%M:%S")
            if at[17:19] > "59":
                return False
        return True
    except (Stop, AttributeError, KeyError, TypeError, ValueError):
        return False


class Files:
    """Private files. Each write is synced, and so is the directory that names it."""
    def directory(self, path, ids, mode):
        """Open a directory that we or `ids` own. Make it if it is missing. The caller closes it."""
        if not os.path.lexists(path):
            os.mkdir(path, 0o700)
        try:
            fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except OSError:
            raise Stop("directory_unsafe", path=str(path))
        info = os.fstat(fd)
        if info.st_uid not in (os.geteuid(), ids[0]) or os.path.realpath(path) != str(path):
            os.close(fd)
            raise Stop("directory_unsafe", path=str(path))
        if (info.st_uid, info.st_gid) != ids or stat.S_IMODE(info.st_mode) != mode:
            os.fchown(fd, *ids)
            os.fchmod(fd, mode)
            os.fsync(fd)
        # An earlier run may have stopped before this sync, so do not skip it.
        parent = os.open(Path(path).parent, os.O_RDONLY | os.O_DIRECTORY)
        os.fsync(parent)
        os.close(parent)
        return fd

    def create(self, at, name, chunks, mode, ids):
        """A new file, complete and synced. Never opens an existing one."""
        digest = hashlib.sha256()
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=at)
        try:
            for chunk in chunks:
                digest.update(chunk)
                while chunk:
                    chunk = chunk[os.write(fd, chunk):]
            os.fchown(fd, *ids)
            os.fchmod(fd, mode)
            os.fsync(fd)
        finally:
            os.close(fd)
        return digest.hexdigest()

    def replace(self, at, name, chunks, mode=0o600, ids=(0, 0), pin=None):
        """Replace whole or not at all. Only for files in a directory that is ours alone."""
        temporary = f".{name}.new"
        if temporary in os.listdir(at):
            os.unlink(temporary, dir_fd=at)
        digest = self.create(at, temporary, chunks, mode, ids)
        require(pin is None or digest == pin, "payload_digest_mismatch", file=name)
        os.rename(temporary, name, src_dir_fd=at, dst_dir_fd=at)
        os.fsync(at)

    def read(self, at, name, ids, mode, limit=MIB, links=1):
        """The contents of a sound private file, or None for one that is not."""
        try:
            fd = os.open(name, READ, dir_fd=at)
        except OSError:
            return None
        with open(fd, "rb") as f:
            info = os.fstat(fd)
            sound = (stat.S_ISREG(info.st_mode) and (info.st_uid, info.st_gid) == ids and stat.S_IMODE(info.st_mode) == mode
                     and info.st_nlink == links and info.st_size <= limit)
            return f.read() if sound else None


class BindingFile(Files):
    """The proxy refuses a missing binding file and never makes one, because an
    empty file in place of a lost one lets another site claim a paid batch. A
    marker outside the file's directory tells a first installation from a loss.

    | Marker   | Binding file           | Result                          |
    | none     | none                   | make both                       |
    | creating | none, or exactly empty | finish the first installation   |
    | created  | valid                  | leave it alone                  |
    | created  | missing or invalid     | stop                            |
    | none     | present                | stop, its history is unknown    |

    `h.state` and `h.bindings` are the two directories, `state` is the open first
    one, `root` and `proxy` are their owners, and `c` holds the choices.
    """
    def marker(self):
        if MARKER not in os.listdir(self.state):
            return None
        data = self.read(self.state, MARKER, self.root, 0o600)
        for state in ("creating", "created"):
            if data == compact({"schema": MARKER_SCHEMA, "state": state}).encode():
                return state
        raise Stop("binding_marker_invalid", recovery=RECOVERY)

    def mark(self, state):
        self.replace(self.state, MARKER, [compact({"schema": MARKER_SCHEMA, "state": state}).encode()], 0o600, self.root)

    def binding_file(self):
        state, path = self.marker(), self.h.bindings
        if state == "created":
            return self.binding_kept(path)
        plain = os.path.isdir(path) and not os.path.islink(path)
        found = set(os.listdir(path)) if plain else {"."} if os.path.lexists(path) else set()
        if state is None:
            # Any file here is older than this installation. Never adopt or replace it.
            require(not found, "binding_file_history_unknown", path=str(path), recovery=RECOVERY)
            self.mark("creating")
        # Nothing but the two names that this step makes. The proxy has not run yet.
        require(found <= {BINDINGS, STAGED}, "binding_file_history_unknown", path=str(path), recovery=RECOVERY)
        at = self.directory(path, self.proxy, 0o700)
        try:
            if BINDINGS in found:
                # Stopped between the link and the removal of the staged name: one file, two names.
                links = 2 if STAGED in found and os.path.samefile(path / BINDINGS, path / STAGED) else 1
                require(self.read(at, BINDINGS, self.proxy, 0o600, links=links) == EMPTY, "binding_file_not_empty",
                        path=str(path / BINDINGS), recovery=RECOVERY)
                if STAGED in found:
                    os.unlink(STAGED, dir_fd=at)
            else:
                if STAGED in found:
                    os.unlink(STAGED, dir_fd=at)  # Perhaps cut short. It never had the real name.
                self.create(at, STAGED, [EMPTY], 0o600, self.proxy)
                try:
                    os.link(STAGED, BINDINGS, src_dir_fd=at, dst_dir_fd=at, follow_symlinks=False)  # Fails if the name exists.
                except FileExistsError:
                    raise Stop("binding_file_history_unknown", path=str(path), recovery=RECOVERY)
                os.unlink(STAGED, dir_fd=at)
            os.fsync(at)
        finally:
            os.close(at)
        self.mark("created")

    def binding_kept(self, path):
        """Read only. After the first installation nothing here writes the file."""
        try:
            at = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except OSError:
            raise Stop("binding_file_lost", path=str(path / BINDINGS), recovery=RECOVERY)
        try:
            info = os.fstat(at)
            sound = info.st_uid == self.proxy[0] and stat.S_IMODE(info.st_mode) == 0o700 and os.path.realpath(path) == str(path)
            data = self.read(at, BINDINGS, self.proxy, 0o600) if sound else None
            missing = BINDINGS not in os.listdir(at)
        finally:
            os.close(at)
        require(not missing, "binding_file_lost", path=str(path / BINDINGS), recovery=RECOVERY)
        require(data is not None and valid_bindings(data, self.c.get("retainedBatches", ())), "binding_file_invalid",
                path=str(path / BINDINGS), recovery=RECOVERY)
