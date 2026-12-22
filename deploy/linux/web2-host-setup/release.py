"""Steps that need only the shipment: verify it, load the image, make folders."""
import json
import os
from pathlib import Path
import shutil
import socket
import stat
import tarfile
import tempfile

from web2_host_setup_base import ID, MIB, Stop, require, sha256
from web2_host_setup_download import download, https
from web2_host_setup_record import RECEIVER, Record

FILES = {"release-primary.tar", "image.tar", "release-build-manifest.json", "bootstrap-body.json", RECEIVER}
DRAWING_SCHEMA = "sql/0032_drawing_sender.sql"  # Only in a release built for a drawing sender.
CADDY_URL = "https://github.com/caddyserver/caddy/releases/download/v2.11.9/caddy_2.11.9_linux_amd64.tar.gz"
CADDY_TAR = "5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb"
CADDY = "a563843e11cbce39c557bd429ebb787d56f49d51d9bbb3292cd9b36b37a60cdf"
BASE_INSPECT = ("{" + ",".join('"%s":{{json .%s}}' % row for row in (
    ("Id", "Id"), ("Os", "Os"), ("Architecture", "Architecture"), ("User", "Config.User"),
    ("Entrypoint", "Config.Entrypoint"), ("Cmd", "Config.Cmd"))) + "}")


class ReleaseSteps(Record):
    def shipment(self):
        # Only this program can write here until every digest has matched.
        ship, incoming = self.c["shipment"], self.root / "incoming"
        incoming.mkdir(mode=0o700, exist_ok=True)
        info = incoming.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid(), "directory_unsafe", path=str(incoming))
        def take(name, pin, size=None):
            target = incoming / name
            if target.is_file() and not target.is_symlink() and sha256(target) == pin:
                return target
            if "url" in ship:
                download(f"{https(ship['url'])}/{name}", target, pin, size)
            else:
                source = Path(ship["directory"]) / name
                require(source.is_file() and not source.is_symlink(), "shipment_file_missing", file=name)
                shutil.copyfile(source, target)
                require(sha256(target) == pin, "shipment_digest_mismatch", file=name)
            return target
        index = json.loads(take("shipment.json", ship["sha256"]).read_bytes())
        require(index.get("schema") == "pirate.web2-release-shipment/1" and set(index["files"]) == FILES, "shipment_kind_unsupported")
        total = sum(row["size"] for row in index["files"].values())
        # Inbox, stored image, unpacked tools and installed release, then 2 GB.
        require(shutil.disk_usage(self.root).free > 3 * total + 2 * 1024 ** 3, "disk_space_insufficient")
        for name, row in index["files"].items():
            take(name, row["sha256"], row["size"])
        for name in (*FILES, "shipment.json"):
            (incoming / name).chmod(0o600)
            self.h.own(incoming / name)
        self.h.own(incoming)
        os.rename(incoming, self.inbox)
        return ship["sha256"]

    def verify(self):
        _, text = self.receiver("verify")
        body = json.loads((self.inbox / "bootstrap-body.json").read_bytes())
        # This program must be the one that the reviewed release contains.
        require(all(body["files"].get(path) == digest for path, digest in self.program().items()),
                "setup_program_not_from_this_release")
        # The migration is a build choice, so the source alone does not prove it.
        require(not self.c["drawingSender"] or DRAWING_SCHEMA in body["files"], "host_setup_drawing_sender_unsupported_by_release")
        plans = json.loads((self.inbox / "release-build-manifest.json").read_bytes())["oci"]["planDirectory"]
        return {**json.loads(text), "release": body["root"], "plans": plans}

    def tools(self):
        target = Path(tempfile.mkdtemp(prefix="tools-", dir=self.root))
        self.h.own(target)
        self.h.run(["/usr/bin/tar", "--no-same-owner", "-xf", str(self.inbox / "release-primary.tar"), "-C", str(target),
                    "release/source", "release/toolchain", "release/migration-plan.json"], user=True)
        return str(target / "release")

    def engine(self):
        if not os.path.exists(self.h.docker):
            require(self.c["installDocker"], "docker_missing")
            self.h.root(["/usr/bin/apt-get", "update"])
            self.h.root(["/usr/bin/apt-get", "install", "--yes", "--no-install-recommends", "docker.io"], seconds=1800)
        self.h.root(["/usr/bin/systemctl", "enable", "--now", "docker.service"])
        info = os.lstat(self.h.socket)
        require(os.path.realpath(self.h.socket) == self.h.socket and stat.S_ISSOCK(info.st_mode) and info.st_gid != 0
                and stat.S_IMODE(info.st_mode) == 0o660, "docker_socket_unsafe")
        require(os.path.realpath(self.h.docker) == self.h.docker, "docker_path_not_canonical")
        row = json.loads(self.docker("info", "--format", "{{json .}}")[1])
        require(row["Name"] == socket.gethostname() and row["OSType"] == "linux", "docker_is_not_this_host")
        return {"daemonId": row["ID"], "gid": info.st_gid, "Driver": row["Driver"], "DriverStatus": row["DriverStatus"]}

    def image(self):
        store, verified = self.done["engine"], self.done["verify"]
        containerd = any(row == ["driver-type", "io.containerd.snapshotter.v1"] for row in store["DriverStatus"] or [])
        ref = verified.get("derivedManifest") if containerd else verified["imageId"]
        require(ref, "docker_image_store_unsupported")
        status, _ = self.docker("image", "inspect", "--format", "{{.Id}}", ref, allow=(0, 1))
        if status:
            self.docker("image", "load", "--input", str(self.inbox / "image.tar"), seconds=3600)
        view = json.loads(self.docker("image", "inspect", "--format", BASE_INSPECT, ref)[1])
        if containerd:
            row, = json.loads(self.docker("image", "inspect", ref)[1])
            view.update(Driver=store["Driver"], DriverStatus=store["DriverStatus"], Descriptor={k: row["Descriptor"][k] for k in
                        ("mediaType", "digest", "size")}, RootFS={k: row["RootFS"][k] for k in ("Type", "Layers")})
        # The receiver compares this with the verified shipment during import.
        path = self.request("inspect", view)
        return {"id": view["Id"], "inspect": path, "sha256": sha256(path), "containerd": containerd}

    def caddy(self):
        target = self.directory(self.library, private=False) / "caddy"
        if os.path.lexists(target):
            info = target.lstat()
            require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_nlink == 1
                    and (info.st_mode & 0o7022) == 0,
                    "caddy_file_unsafe", path=str(target))
            if sha256(target) == CADDY:
                if stat.S_IMODE(info.st_mode) != 0o755:
                    target.chmod(0o755)
                return str(target)
        with tempfile.TemporaryDirectory(dir=self.root) as work:
            binary = Path(work) / "caddy"
            if "caddy" in self.c:
                self.copy_caddy(self.c["caddy"], binary)
            else:
                archive = Path(work) / "caddy.tar.gz"
                download(CADDY_URL, archive, CADDY_TAR, limit=128 * MIB)
                with tarfile.open(archive, "r:gz") as tar, open(binary, "wb") as out:
                    shutil.copyfileobj(tar.extractfile("caddy"), out)
            require(sha256(binary) == CADDY, "caddy_digest_mismatch")
            self.write(target, binary.read_bytes(), 0o755)
        return str(target)

    def copy_caddy(self, source, binary):
        # Root opens a path that the operator chose. Follow no link, and do not
        # wait on a pipe or a device.
        try:
            f = open(source, "rb", opener=lambda path, flags: os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK))
        except OSError:
            raise Stop("caddy_file_unsafe", path=source)
        with f, open(binary, "wb") as out:
            require(stat.S_ISREG(os.fstat(f.fileno()).st_mode), "caddy_file_unsafe", path=source)
            shutil.copyfileobj(f, out)

    def clear(self):
        # A separate step, so an interrupted folder step can continue.
        require(not os.path.lexists(self.state) or not any(self.state.iterdir()), "state_directory_not_empty", path=str(self.state))
        require(not os.path.lexists(self.release), "release_already_installed", path=str(self.release))
        for port in (80, 443, *self.c["ports"].values()):
            require(self.h.port_free(port), "port_in_use", port=port)
        # With a Handshake name, the release gives Caddy no capability.
        require("hnsHostname" not in self.c or not self.h.low_ports_restricted(), "hns_unprivileged_ports_required")
        require(Path(self.done["verify"]["plans"]) == self.state / "plans", "release_plan_directory_unsupported")
        return True

    def folders(self):
        for name in ("", "plans", "inputs", "admission", "maintenance", "resources", "output", "docker-config", "native", "ingress-data",
                     "control", "wizard", "pairing", "provision", "service", "service/service-secrets", "data", "data/db", "data/objects",
                     "data/jobs", "data/scheduler", "data/readiness", "data/operator", "data/dance-renderer"):
            self.directory(self.state / name)
        self.directory(self.release.parent)
        for name in ("", "roles", "agent", "agent/socket", "agent/control", "agent/handoff", "signed", "drawing",
                     *(["redirect"] if "hnsHostname" in self.c else [])):
            self.directory(self.keys / name)
        self.write(self.state / "inputs/ingress-ca.pem", b"".join(Path(p).read_bytes() for p in self.h.roots), owned=True)
        entry = self.h.tmpfiles / f"pirate-web2-{self.id}.conf"
        self.write(entry, f"d {self.run_dir} 0700 {self.c['serviceUser']} {ID} -\n", 0o644)
        self.h.root(["/usr/bin/systemd-tmpfiles", "--create", str(entry)])
        return True
