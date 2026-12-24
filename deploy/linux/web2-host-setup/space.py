"""Refuse before the host changes if a filesystem is too small for the install."""
import hashlib
import json
import os
from pathlib import Path
import tempfile

from web2_host_setup_base import MIB, require
from web2_host_setup_download import download, https
from web2_host_setup_record import RECEIVER, Record

FILES = {"release-primary.tar", "image.tar", "release-build-manifest.json", "bootstrap-body.json", RECEIVER}
GIB = 1024 ** 3
# Left free on each filesystem after the install: the 9 GiB that videos leave for
# upgrades (packages/community-media/room.ts), and room for the first of them.
RESERVE = 13 * GIB


def shipment_index(raw):
    index = json.loads(raw)
    require(index.get("schema") == "pirate.web2-release-shipment/1" and set(index["files"]) == FILES, "shipment_kind_unsupported")
    return index


def words(size):
    return f"{size / GIB:.1f} GiB" if size >= GIB else f"{size / MIB:.0f} MiB"


class SpaceSteps(Record):
    def document(self, name, pin, size=None):
        """One small shipment file, without keeping a copy on the host."""
        ship = self.c["shipment"]
        if "shipment" not in self.done and "url" in ship:
            with tempfile.TemporaryDirectory() as work:
                target = Path(work) / name
                download(f"{https(ship['url'])}/{name}", target, pin, size)
                return target.read_bytes()
        source = (self.inbox if "shipment" in self.done else Path(ship["directory"])) / name
        require(source.is_file() and not source.is_symlink(), "shipment_file_missing", file=name)
        raw = source.read_bytes()
        require(hashlib.sha256(raw).hexdigest() == pin, "shipment_digest_mismatch", file=name)
        return raw

    def docker_folders(self):
        """Where images go. Before Docker is installed, only its defaults are known."""
        row = {}
        if Path(self.h.docker).exists():
            _, text = self.docker("info", "--format", "{{json .}}", allow=(0, 1))
            try:
                row = json.loads(text) or {}
            except ValueError:
                pass  # Docker is stopped. The `engine` step starts it.
        folder = row.get("DockerRootDir") or self.h.docker_data
        # The containerd store keeps images outside Docker's own folder.
        return (folder,) if row.get("Driver") == "overlay2" else (folder, self.h.containerd_data)

    def opened_size(self):
        """What an opened copy adds: it stays until its content is in place."""
        if "returning" not in self.c:
            return 0
        return sum((Path(folder) / name).lstat().st_size for folder, _, names in os.walk(self.c["returning"]["directory"]) for name in names)

    def space(self):
        """Print free and required space for each filesystem, then refuse if one
        is short. Folders on one filesystem share it, so their needs add up."""
        if "install" in self.done:
            return  # The large writes are over.
        files = shipment_index(self.document("shipment.json", self.c["shipment"]["sha256"]))["files"]
        def read(name):
            return json.loads(self.document(name, files[name]["sha256"], files[name]["size"]))
        release, plans = read("bootstrap-body.json")["root"], read("release-build-manifest.json")["oci"]["planDirectory"]
        archive, image = files["release-primary.tar"]["size"], files["image.tar"]["size"]
        def left(step, size):
            return 0 if step in self.done else size
        needs = [
            ((self.root,), left("shipment", sum(row["size"] for row in files.values())) + left("tools", archive)),
            ((release,), archive),
            ((Path(plans).parent,), left("returned", self.opened_size())), ((self.keys,), 0), ((self.library,), 0),
            # Docker can hold the image packed and unpacked.
            (self.docker_folders(), left("image", 2 * image)),
        ]
        found = {}
        for folders, size in needs:
            charged = set()
            for folder in folders:
                device, free = self.h.space(folder)
                row = found.setdefault(device, {"folders": [], "free": free, "required": RESERVE})
                row["folders"].append(str(folder))
                if device not in charged:
                    row["required"] += size
                charged.add(device)
        mounts = self.h.discard_mounts(found)
        if mounts:
            print(json.dumps({
                "warning": "With discard, deleting files can stall database writes and take the site offline.",
                "mounts": mounts,
                "fstrimTimer": self.h.trim_timer(),
                "remedy": "Remove only discard from the options for the listed mounts in /etc/fstab, then reboot during maintenance.",
            }), flush=True)
        mounts = self.h.updates.boot_mounts()
        if mounts:
            print(json.dumps({
                "warning": "After a power cut this server may not start far enough for a login, because it insists on these mounts.",
                "mounts": mounts,
                "remedy": "Add nofail,x-systemd.device-timeout=10s to their options in /etc/fstab, as the server guide describes.",
            }), flush=True)
        short = []
        for row in found.values():
            text = f"{', '.join(row['folders'])}: {words(row['free'])} free, {words(row['required'])} required"
            print(json.dumps({"space": text}), flush=True)
            if row["free"] < row["required"]:
                short.append(f"{text}, {words(row['required'] - row['free'])} short")
        require(not short, "disk_space_insufficient", filesystems=short,
                remedy="Free or add space on each filesystem listed, then run the same command again. This run started no step.")
