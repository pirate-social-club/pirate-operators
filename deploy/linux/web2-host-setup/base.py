"""Refusals and digests that every part of host setup shares."""
import ctypes
import hashlib
import os

ID = 1000  # The receiver accepts only images that run as 1000:1000.
MIB = 1024 ** 2


class Stop(Exception):
    """A refusal or a normal pause. Its text is always safe to print."""
    def __init__(self, code, status=1, **detail):
        super().__init__(code)
        self.report = {"status" if status == 3 else "error": code, **detail}
        self.status = status


def require(ok, code, **detail):
    if not ok:
        raise Stop(code, **detail)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(MIB):
            h.update(chunk)
    return h.hexdigest()


def settle(path):
    """Put the finished work of a step on the disk before the step counts as done. A power
    cut could otherwise leave the record and lose the files. Covers the filesystem of `path`."""
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        if ctypes.CDLL(None, use_errno=True).syncfs(fd):
            raise OSError(ctypes.get_errno(), "syncfs")
    finally:
        os.close(fd)
