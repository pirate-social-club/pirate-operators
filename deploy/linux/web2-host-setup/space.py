"""Refuse before the host changes if a filesystem is too small for the install."""
import hashlib
import json
import os
from pathlib import Path
import stat
import tempfile

from web2_host_setup_base import MIB, require
from web2_host_setup_download import download, https
from web2_host_setup_record import RECEIVER, Record
from web2_host_setup_room import GIB, RESERVE

FILES = {"release-primary.tar", "image.tar", "release-build-manifest.json", "bootstrap-body.json", RECEIVER}


def shipment_index(raw):
    index = json.loads(raw)
    require(index.get("schema") == "pirate.web2-release-shipment/1" and set(index["files"]) == FILES, "shipment_kind_unsupported")
    for name, row in index["files"].items():
        require(type(row) is dict and type(row.get("size")) is int and row["size"] >= 0, "shipment_size_mismatch", file=name)
    return index


def checked_file(f, name, pin, size):
    if size is None:
        raw = f.read(16 * MIB + 1)
        require(len(raw) <= 16 * MIB and hashlib.sha256(raw).hexdigest() == pin, "shipment_digest_mismatch", file=name)
        return raw
    require(os.fstat(f.fileno()).st_size == size, "shipment_size_mismatch", file=name)
    require(hashlib.file_digest(f, "sha256").hexdigest() == pin, "shipment_digest_mismatch", file=name)


def staged_file(folder, present, name, pin, size=None):
    target = folder / name
    # The service can change entries after handoff. Read the index
    # from the same descriptor whose bytes match the supplied pin.
    fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with open(fd, "rb") as f:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                and os.path.samestat(info, present[name]),
                "shipment_file_unsafe", file=name)
        return checked_file(f, name, pin, size)


def words(size):
    return f"{size / GIB:.1f} GiB" if size >= GIB else f"{size / MIB:.0f} MiB"


class SpaceSteps(Record):
    def shipment_inventory(self, create=False):
        """Only shipment may create the private download folder."""
        ship, incoming = self.c["shipment"], self.root / "incoming"
        partial = self.root / "incoming.partial"
        found = [path for path in (partial, incoming, self.inbox) if os.path.lexists(path)]
        require(len(found) <= 1, "shipment_conflict")
        folder = found[0] if found else partial
        if not found:
            if not create:
                return folder, {}, False
            folder.mkdir(mode=0o700)
        collecting, moved = folder == partial, folder == self.inbox
        root, who = os.geteuid(), self.h.identity()
        service = (who.get("user", root), who.get("group", os.getegid()))
        info = folder.lstat()
        device = self.root.stat().st_dev
        handed = moved or info.st_uid != root
        require(stat.S_ISDIR(info.st_mode) and info.st_dev == device and stat.S_IMODE(info.st_mode) == 0o700
                and (not handed or (not collecting and (info.st_uid, info.st_gid) == service)),
                "directory_unsafe", path=str(folder))

        # Only the private download directory can be incomplete. The first
        # transferred file might be gone, leaving no trace of its owner.
        expected = FILES | {"shipment.json"}
        present = {p.name: p.lstat() for p in folder.iterdir()}
        parts = {name + ".part" for name in expected - present.keys()} if "url" in ship else set()
        require(present.keys() <= expected | parts if collecting else present.keys() == expected, "shipment_files_changed")
        for name, row in present.items():
            owned = (row.st_uid, row.st_gid) == service and stat.S_IMODE(row.st_mode) == 0o600
            require(stat.S_ISREG(row.st_mode) and row.st_dev == device and row.st_nlink == 1
                    and ((not collecting and owned) or (not handed and row.st_uid == root)), "shipment_file_unsafe", file=name)
        return folder, present, handed

    def shipment_space(self, raw, files):
        """Charge only final files still to write. A .part can restart from zero."""
        if "shipment" in self.done:
            return 0
        remaining = len(raw) + sum(row["size"] for row in files.values())
        if "choices" not in self.done:
            return remaining  # Initial check, before the setup lock and journal.
        folder, present, _ = self.shipment_inventory()
        if "shipment.json" in present:
            staged_file(folder, present, "shipment.json", self.c["shipment"]["sha256"])
            remaining -= len(raw)
        for name, row in files.items():
            if name in present:
                staged_file(folder, present, name, row["sha256"], row["size"])
                remaining -= row["size"]
        return remaining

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
        raw = self.document("shipment.json", self.c["shipment"]["sha256"])
        files = shipment_index(raw)["files"]
        def read(name):
            return json.loads(self.document(name, files[name]["sha256"], files[name]["size"]))
        release, plans = read("bootstrap-body.json")["root"], read("release-build-manifest.json")["oci"]["planDirectory"]
        archive, image = files["release-primary.tar"]["size"], files["image.tar"]["size"]
        def left(step, size):
            return 0 if step in self.done else size
        needs = [
            ((self.root,), self.shipment_space(raw, files) + left("tools", archive)),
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
