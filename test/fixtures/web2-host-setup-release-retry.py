"""Exercise only the shipment step and its on-disk record, without a release or host."""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch

parts = Path(__file__).resolve().parents[2] / "deploy/linux/web2-host-setup"
for part in ("base", "download", "record", "room", "space", "release"):
    name = "web2_host_setup_" + part
    spec = importlib.util.spec_from_file_location(name, parts / (part + ".py"))
    module = sys.modules[name] = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

from web2_host_setup_base import Stop
from web2_host_setup_release import ReleaseSteps

source, setup, stop, scenario = sys.argv[1:]
service = os.geteuid() + 1
url = "https://shipment.invalid/files"


class Interrupted(Exception):
    pass


class Machine:
    def __init__(self, root):
        self.setup = self.library = self.keys = self.runtime = root
        self.owners = {}
        self.interrupt = True

    def identity(self):
        return {"user": service, "group": service}

    def own(self, path):
        if self.interrupt and stop == "validated":
            raise Interrupted
        self.owners[path.stat().st_ino] = service
        if self.interrupt and stop == ("directory" if path.is_dir() else "file"):
            raise Interrupted

    def owner(self, info):
        # Simulate chown by inode so the transfer survives a real rename.
        uid = self.owners.get(info.st_ino)
        if uid is None:
            return info
        row = list(info)
        row[4:6] = [uid, uid]
        return os.stat_result(row)


class Setup(ReleaseSteps):
    def save(self, name, result):
        if self.h.interrupt and name == "shipment" and stop == "move":
            raise Interrupted
        return super().save(name, result)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def exercise(base, change):
    files = {name: name.encode() for name in ("bootstrap-body.json", "release-build-manifest.json",
             "web2-release-shipment-cli.py", "image.tar", "release-primary.tar")}
    files["shipment.json"] = json.dumps({"schema": "pirate.web2-release-shipment/1", "files": {
        name: {"sha256": digest(data), "size": len(data)} for name, data in files.items()}}).encode()
    pin = digest(files["shipment.json"])
    for name, data in files.items():
        (base / name).write_bytes(data)

    last = "release-primary.tar"
    if stop == "fetch" and source == "directory":
        (base / last).unlink()

    class Source:
        def open(self, request, timeout):
            name = request.full_url.split("/")[-1]
            assert request.full_url == f"{url}/{name}"
            if host.interrupt and stop == "fetch" and name == last:
                raise Interrupted
            return io.BytesIO(files[name])

    choices = {"hostname": "site.example", "shipment": {"sha256": pin, source: url if source == "url" else str(base)}}
    if setup == "return":
        choices["returning"] = {"directory": str(base / "opened"), "copySha256": "a" * 64}
    host = Machine(base)
    first = Setup(host, choices)
    first.root.mkdir()
    first.save("choices", {"shipment": pin})
    steps = first.root / "steps.json"
    incoming = first.root / "incoming"
    folder = first.inbox if stop == "move" else incoming
    real_stat, real_fstat = os.stat, os.fstat
    with (patch("os.stat", lambda *a, **kw: host.owner(real_stat(*a, **kw))),
          patch("os.fstat", lambda fd: host.owner(real_fstat(fd))),
          patch("urllib.request.build_opener", return_value=Source())):
        try:
            first.step("shipment", first.shipment)
            raise AssertionError("missed interruption")
        except Stop as error:
            assert stop == "fetch" and source == "directory" and str(error) == "shipment_file_missing"
            (base / last).write_bytes(files[last])
        except Interrupted:
            pass
        host.interrupt = False
        assert json.loads(steps.read_bytes()) == {"choices": {"shipment": pin}}
        staged = files.copy()
        if stop == "fetch":
            staged.pop(last)
            folder, = (p for p in first.root.iterdir() if p.is_dir())
        assert {p.name: p.read_bytes() for p in folder.iterdir()} == staged
        if stop == "validated":
            assert not host.owners
        if change == "lost":
            if stop == "file":
                transferred, = (p for p in folder.iterdir() if p.stat().st_uid == service)
                transferred.unlink()
            else:
                (folder / last).unlink()
        original = folder.stat().st_ino
        target = folder / "image.tar"
        if change == "bytes":
            target.write_bytes(b"Image.tar")
        if change == "index":
            (folder / "shipment.json").write_bytes(b"{}")
        if change == "pin":
            choices["shipment"]["sha256"] = "0" * 64
        if change == "missing":
            next(p for p in folder.iterdir() if stop != "file" or p.stat().st_uid != service).unlink()
        if change == "extra":
            (folder / "unknown").write_bytes(b"keep")
        if change in ("symlink", "hardlink"):
            target.unlink()
            if change == "symlink":
                target.symlink_to(base / target.name)
            else:
                target.hardlink_to(base / target.name)
        if change == "foreign":
            host.owners[target.stat().st_ino] = service + 1
        if change == "owner":
            host.owners[original] = service + 1
        if change == "file-mode":
            next(p for p in folder.iterdir() if p.stat().st_uid == service).chmod(0o644)
        if change == "permissions":
            folder.chmod(0o755)
        if change == "both":
            (incoming if stop == "move" else first.inbox).mkdir()
        if change == "redirect":
            folder.rename(base / "other")
            folder.symlink_to(base / "other")

        def snapshot():
            def entry(path):
                info = path.lstat()
                return info.st_ino, info.st_mode, info.st_uid, path.read_bytes() if path.is_file() else None
            return {p: entry(p) for p in base.rglob("*") if p.name != "timing.jsonl"}

        before = snapshot()
        again = Setup(host, choices)
        again.done = json.loads(steps.read_bytes())
        try:
            result = again.step("shipment", again.shipment)
        except Stop as error:
            if change == "lost":
                assert str(error) == "shipment_files_changed"
            if change == "intact":
                raise
            assert snapshot() == before, change
            return
        assert change == "intact", change
        assert result == pin and json.loads(steps.read_bytes())["shipment"] == pin
        assert not incoming.exists() and again.inbox.stat().st_ino == original
        assert {p.name: p.read_bytes() for p in again.inbox.iterdir()} == files
        for path in [again.inbox, *again.inbox.iterdir()]:
            assert path.stat().st_uid == service
            assert path.stat().st_mode & 0o7777 == (0o700 if path.is_dir() else 0o600)
            if path.is_file() and path.name in staged:
                assert path.stat().st_ino == before[folder / path.name][0]


for change in ([scenario] if scenario in ("intact", "lost") else ["bytes", "index", "pin", "missing", "extra", "symlink",
               "hardlink", "foreign", "owner", "file-mode", "permissions", "both", "redirect"]):
    with tempfile.TemporaryDirectory() as work:
        exercise(Path(work), change)
