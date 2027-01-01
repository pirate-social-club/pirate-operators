#!/usr/bin/python3 -IB
"""Bring one release to this server, without an account or a token.

    /usr/bin/python3 -I -B release-download.py COMMIT SHIPMENT_SHA256 FOLDER

For a fresh installation, use a private folder you own. The default system
folder requires root. Check this program against DOWNLOAD_SHA256 first.
Use COMMIT and SHIPMENT_SHA256 from the reviewed repository README. The digest covers
the list of the files, and the list covers every file. So nobody who can edit that
page can make this program accept other files. Repeat the same command after a
broken line: it goes on where it stopped. A folder that is complete needs no network.

`community-upgrade` uses this same file. It needs only the Python standard library.
"""
import errno
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import ssl
import stat
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

RELEASES = "https://github.com/pirate-social-club/pirate-operators/releases/download/release-"
HOME = Path("/srv/pirate-downloads")
INDEX = "shipment.json"
FILES = {"release-primary.tar", "image.tar", "release-build-manifest.json", "bootstrap-body.json", "web2-release-shipment-cli.py"}
MIB = 1024 ** 2
SPACE_LEFT = 2048 * MIB  # For the running site, as in base.py. The upgrade refuses below it.
WAIT = 60  # Seconds without an answer.
TRIES = 8  # In a row, without one new byte.
DISK = {errno.ENOSPC, errno.EDQUOT, errno.EROFS, errno.EACCES, errno.EPERM, errno.EFBIG}
AGAIN = "Repeat the same command. It goes on where it stopped."


class Refused(Exception):
    def __init__(self, code, **detail):
        super().__init__(code)
        self.code, self.detail = code, detail


def say(**row):
    try:
        print(json.dumps(row), flush=True)
    except OSError:
        pass  # The terminal is gone. The download goes on.


class HttpsOnly(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if urllib.parse.urlsplit(newurl).scheme != "https":
            raise Refused("download_redirect_refused")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(MIB):
            h.update(chunk)
    return h.hexdigest()


def length(path):
    return path.stat().st_size if path.exists() else 0


def receive(opener, url, part, size, name):
    """One request. It adds to what is there, if the server allows that."""
    have = length(part)
    request = urllib.request.Request(url, headers={"User-Agent": "release-download", **({"Range": f"bytes={have}-"} if have else {})})
    with opener.open(request, timeout=WAIT) as reply, open(part, "ab" if have and reply.status == 206 else "wb") as out:
        told = time.monotonic()
        while chunk := reply.read(MIB):
            if out.tell() + len(chunk) > size:
                raise Refused("release_file_changed", file=name, next="The file is larger than the release says. Do not use this download.")
            out.write(chunk)
            if time.monotonic() - told > 10:
                told = time.monotonic()
                say(status="downloading", file=name, percent=100 * out.tell() // size)
        if reply.length:  # The line broke, and Python does not say so.
            raise ConnectionError("short")


def room(folder, size):
    """Before the first byte. The site keeps its reserve during a download too."""
    free = shutil.disk_usage(folder).free
    if free < size + SPACE_LEFT:
        raise Refused("disk_space_insufficient", path=str(folder), freeBytes=free, requiredBytes=size + SPACE_LEFT, next=AGAIN)


def fetch(opener, url, target, pin, size=None):
    """The digest decides, not the server. Without a size, the file is a small list."""
    part, name = target.with_name(target.name + ".part"), target.name
    limit = MIB if size is None else size
    if size is None or length(part) > size:
        part.unlink(missing_ok=True)
    idle = 0
    while size is None or length(part) < size or not part.exists():
        before = length(part)
        try:
            receive(opener, url, part, limit, name)
            if size is None or length(part) == size:
                break
        except (OSError, http.client.HTTPException) as error:
            if isinstance(error, urllib.error.HTTPError) and error.code == 404:
                raise Refused("release_not_found", file=name, next="Compare the commit with the one that you were given.") from None
            # A TLS error has numbers of its own, and its 1 is not EPERM.
            if isinstance(error, OSError) and not isinstance(error, ssl.SSLError) and error.errno in DISK:
                raise Refused("download_not_saved", file=name, cause=errno.errorcode[error.errno], next=AGAIN) from None
            cause = getattr(error, "code", None) or type(getattr(error, "reason", error)).__name__
            if size is None:
                part.unlink(missing_ok=True)
        else:
            cause = "short"
        idle = 0 if length(part) > before else idle + 1
        if idle == TRIES:
            raise Refused("download_interrupted", file=name, cause=cause, next=AGAIN)
        time.sleep(min(30, 2 ** idle))
    if sha256(part) != pin:
        part.unlink()
        raise Refused("release_digest_mismatch" if name == INDEX else "release_file_changed", file=name,
                      next="Compare the commit and the digest with what you were given. If both are right, do not use this download.")
    with open(part, "rb") as f:
        os.fsync(f.fileno())
    os.replace(part, target)


def private(folder):
    """Nobody else may change what root is about to use."""
    info = folder.lstat()
    if not stat.S_ISDIR(info.st_mode) or folder.resolve() != folder or info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise Refused("download_folder_unsafe", path=str(folder), next="Use a folder that only you can change, and no link.")


def release(commit, digest, folder=None):
    """The folder with the six files, each checked against the digest."""
    if folder is None:
        HOME.mkdir(mode=0o755, exist_ok=True)
        private(HOME)
        folder = HOME / commit
    folder.mkdir(mode=0o755, exist_ok=True)
    private(folder)
    lock = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
    try:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise Refused("download_already_running", path=str(folder)) from None
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), HttpsOnly(),
                                             urllib.request.HTTPSHandler(context=ssl.create_default_context()))
        base, index = f"{RELEASES}{commit}/", folder / INDEX
        if not index.exists():
            room(folder, MIB)
            fetch(opener, base + INDEX, index, digest)
        elif sha256(index) != digest:
            raise Refused("folder_has_another_release", path=str(folder), next="Compare the digest with the one that you were given, or use a new folder.")
        listed = json.loads(index.read_bytes())
        if listed.get("schema") != "pirate.web2-release-shipment/1" or set(listed["files"]) != FILES:
            raise Refused("release_kind_unsupported")
        missing = {name: row for name, row in listed["files"].items()
                   if not (length(folder / name) == row["size"] and sha256(folder / name) == row["sha256"])}
        left = sum(max(0, row["size"] - length(folder / (name + ".part"))) for name, row in missing.items())
        if missing:
            room(folder, left)
        for name, row in sorted(missing.items(), key=lambda item: item[1]["size"]):
            say(status="downloading", file=name, bytes=row["size"])
            fetch(opener, base + name, folder / name, row["sha256"], row["size"])
        os.fsync(lock)
    finally:
        os.close(lock)
    say(status="release_ready", folder=str(folder), digest=digest)
    return folder


def main(argv):
    if len(argv) not in (2, 3) or not re.fullmatch("[0-9a-f]{40}", argv[0]) or not re.fullmatch("[0-9a-f]{64}", argv[1]):
        print(json.dumps({"error": "usage", "usage": "release-download.py COMMIT RELEASE_DIGEST [FOLDER]"}), file=sys.stderr)
        return 1
    os.umask(0o022)
    try:
        release(argv[0], argv[1], Path(os.path.abspath(argv[2])) if len(argv) == 3 else None)
        return 0
    except Refused as refused:
        print(json.dumps({"error": refused.code, **refused.detail}), file=sys.stderr)
    except OSError as error:
        print(json.dumps({"error": "download_failed", "cause": errno.errorcode.get(error.errno, type(error).__name__), "path": error.filename}), file=sys.stderr)
    except KeyboardInterrupt:
        print(json.dumps({"error": "download_interrupted", "next": AGAIN}), file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
