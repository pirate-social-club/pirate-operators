"""Refusals and digests that every part of host setup shares."""
import hashlib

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
