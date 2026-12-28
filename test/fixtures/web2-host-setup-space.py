"""Run the launcher's space check before shipment, including after a lost step."""
import hashlib
import importlib.util
import io
import json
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

source, stage, check = sys.argv[1:]
url = "https://shipment.invalid/files"
reserve = 13 * 1024 ** 3
archive, image = 4096, 8192
last = "web2-release-shipment-cli.py"


class Interrupted(Exception):
    pass


class Machine:
    def __init__(self, base):
        self.setup = self.library = self.keys = self.runtime = base / "site"
        self.docker = base / "no-docker"
        self.docker_data, self.containerd_data = base / "docker", base / "containerd"
        self.updates = self
        self.interrupt = True

    def space(self, path):
        if stage == "incoming" and not Path(path).is_relative_to(self.setup):
            return 2, self.other
        return 1, self.free

    def discard_mounts(self, devices):
        return []

    def boot_mounts(self):
        return []

    def identity(self):
        return {}

    def own(self, path):
        if self.interrupt and stage == "incoming":
            raise Interrupted


class Setup(ReleaseSteps):
    def save(self, name, result):
        if self.h.interrupt and name == "shipment" and stage == "inbox":
            raise Interrupted
        return super().save(name, result)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def exercise(base):
    files = {
        "bootstrap-body.json": json.dumps({"root": str(base / "release")}).encode(),
        "release-build-manifest.json": json.dumps({"oci": {"planDirectory": str(base / "state/plans")}}).encode(),
        "release-primary.tar": b"a" * archive, "image.tar": b"i" * image, last: b"receiver",
    }
    files["shipment.json"] = json.dumps({"schema": "pirate.web2-release-shipment/1", "files": {
        name: {"size": len(data), "sha256": digest(data)} for name, data in files.items()}}).encode()
    for name, data in files.items():
        (base / name).write_bytes(data)
    pin = digest(files["shipment.json"])
    choices = {"hostname": "site.example", "shipment": {"sha256": pin, source: url if source == "url" else str(base)}}
    host = Machine(base)

    class Source:
        def open(self, request, timeout):
            name = request.full_url.split("/")[-1]
            assert request.full_url == f"{url}/{name}"
            if host.interrupt and stage == "incoming.partial" and name == last:
                raise Interrupted
            return io.BytesIO(files[name])

    # Tools stay on the setup volume. Release and image share a second volume
    # in the incoming case. Each volume needs its own reserve.
    host.other = reserve + archive + 2 * image
    host.free = reserve + archive + sum(map(len, files.values()))
    if stage != "incoming":
        host.free += archive + 2 * image
    with patch("urllib.request.build_opener", return_value=Source()):
        first = Setup(host, choices)
        first.space()
        assert not first.root.exists()
        first.root.mkdir(parents=True)
        first.step("choices", lambda: {"shipment": pin})
        journal = first.root / "steps.json"
        saved = journal.read_bytes()
        if stage == "incoming.partial" and source == "directory":
            (base / last).unlink()
        try:
            first.step("shipment", first.shipment)
            raise AssertionError("missed interruption")
        except Stop as error:
            assert stage == "incoming.partial" and source == "directory" and str(error) == "shipment_file_missing"
            (base / last).write_bytes(files[last])
        except Interrupted:
            pass
        host.interrupt = False
        folder = first.root / stage
        staged = files.copy()
        if stage == "incoming.partial":
            del staged[last]
        assert journal.read_bytes() == saved
        assert {p.name: p.read_bytes() for p in folder.iterdir()} == staged
        retained = sum(map(len, staged.values()))
        host.free -= retained

        target = folder / "image.tar"
        if check == "short":
            host.free -= 1
        elif check == "other":
            host.free += retained
            host.other -= 1
        elif check == "link":
            target.unlink()
            target.symlink_to(base / target.name)
        elif check == "digest":
            target.write_bytes(b"x" * image)
        elif check == "part":
            target.write_bytes(b"?" * (image // 2))
            target.rename(folder / "image.tar.part")
            host.free += image // 2

        def snapshot(directory):
            return {p.name: (p.lstat().st_ino, p.lstat().st_mode, p.read_bytes()) for p in directory.iterdir()}

        before = snapshot(folder)
        again = Setup(host, choices)
        again.done = json.loads(journal.read_bytes())
        try:
            again.space()
        except Stop as error:
            assert journal.read_bytes() == saved and snapshot(folder) == before
            if check == "intact":
                error.add_note(f"{stage} retained {retained} bytes, {host.free} bytes free on setup volume")
                raise
            if check in ("short", "other"):
                assert str(error) == "disk_space_insufficient"
                if check == "other":
                    row, = error.report["filesystems"]
                    assert str(host.docker_data) in row
            else:
                assert str(error) in ("disk_space_insufficient", "shipment_file_unsafe", "shipment_digest_mismatch",
                                      "shipment_files_changed")
            return
        assert check == "intact", f"space check accepted {check}"
        assert again.step("shipment", again.shipment) == pin
        assert json.loads(journal.read_bytes())["shipment"] == pin
        assert {p.name: p.read_bytes() for p in again.inbox.iterdir()} == files
        after = snapshot(again.inbox)
        assert all(after[name][0] == row[0] for name, row in before.items())


with tempfile.TemporaryDirectory() as work:
    exercise(Path(work))
