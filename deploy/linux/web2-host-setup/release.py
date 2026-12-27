"""Steps that need only the shipment: verify it, load the image, make folders."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import socket
import stat
import tarfile
import tempfile
import time

from web2_host_setup_base import ID, MIB, Stop, require, sha256
from web2_host_setup_download import download, https
from web2_host_setup_space import FILES, SpaceSteps, shipment_index

DRAWING_SCHEMA = "sql/0032_drawing_sender.sql"  # Only in a release built for a drawing sender.
CADDY_URL = "https://github.com/caddyserver/caddy/releases/download/v2.11.9/caddy_2.11.9_linux_amd64.tar.gz"
CADDY_TAR = "5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb"
CADDY = "a563843e11cbce39c557bd429ebb787d56f49d51d9bbb3292cd9b36b37a60cdf"
# Every release of one community can name the same state folder, and so can two
# communities. This file in it says which setup the folder belongs to.
OWNER, OWNER_SCHEMA = "installation-owner.json", "pirate.web2-state-owner/1"
OWNER_LIMIT = 512
# This file in an unpacked folder says that setup made it and may remove it.
MARKER, MARKER_SCHEMA = ".pirate-stage-marker.json", "pirate.stage-marker/1"
TOOLS_PREFIX, TOOLS_KIND = "tools-", "host-setup-tools"
# Each of these can replace the Docker client or restart its daemon.
RUNTIME = ("docker.io", "docker-ce", "docker-ce-cli", "containerd", "containerd.io", "runc")
BASE_INSPECT = ("{" + ",".join('"%s":{{json .%s}}' % row for row in (
    ("Id", "Id"), ("Os", "Os"), ("Architecture", "Architecture"), ("User", "Config.User"),
    ("Entrypoint", "Config.Entrypoint"), ("Cmd", "Config.Cmd"))) + "}")
# Nothing else is read, because another container's settings can hold secrets.
MOUNTS = '{"Id":{{json .Id}},"Name":{{json .Name}},"Mounts":{{json .Mounts}}}'


def mark_stage(stage):
    body = {"schema": MARKER_SCHEMA, "kind": TOOLS_KIND, "directory": stage.name, "owner": os.geteuid(),
            "pid": os.getpid(), "createdAt": int(time.time())}
    fd = os.open(stage / MARKER, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    with open(fd, "wb") as f:
        os.fchmod(fd, 0o600)
        f.write(json.dumps(body).encode() + b"\n")


def stage_marked(path):
    """The service account can write in the folder, but only root can make a
    file that root owns. Anything unexpected means the folder is not ours."""
    try:
        folder = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        return False
    try:
        fd = os.open(MARKER, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=folder)
        with open(fd, "rb") as f:
            info = os.fstat(fd)
            if not (stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_nlink == 1
                    and stat.S_IMODE(info.st_mode) == 0o600 and info.st_size <= 1024):
                return False
            row = json.loads(f.read(1024))
    except (OSError, ValueError):
        return False
    finally:
        os.close(folder)
    return (type(row) is dict and set(row) == {"schema", "kind", "directory", "owner", "pid", "createdAt"}
            and (row["schema"], row["kind"], row["directory"]) == (MARKER_SCHEMA, TOOLS_KIND, path.name)
            and row["owner"] == os.geteuid() and type(row["pid"]) is int and type(row["createdAt"]) is int)


def remove_stage(path):
    # By descriptor, because the service account could swap a folder for a link.
    folder = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        for _, _, _, fd in os.fwalk(".", dir_fd=folder):
            os.chmod(".", 0o700, dir_fd=fd)
        # The marker goes last, so an interrupted removal can be finished later.
        for name in sorted(os.listdir(folder), key=lambda name: name == MARKER):
            if stat.S_ISDIR(os.stat(name, dir_fd=folder, follow_symlinks=False).st_mode):
                shutil.rmtree(name, dir_fd=folder)
            else:
                os.unlink(name, dir_fd=folder)
    finally:
        os.close(folder)
    path.rmdir()


class ReleaseSteps(SpaceSteps):
    def shipment(self):
        ship, incoming = self.c["shipment"], self.root / "incoming"
        partial = self.root / "incoming.partial"
        found = [path for path in (partial, incoming, self.inbox) if os.path.lexists(path)]
        require(len(found) <= 1, "shipment_conflict")
        folder = found[0] if found else partial
        if not found:
            folder.mkdir(mode=0o700)
        collecting, moved = folder == partial, folder == self.inbox
        root, who = os.geteuid(), self.h.identity()
        service = (who.get("user", root), who.get("group", os.getegid()))
        info = folder.lstat()
        handed = moved or info.st_uid != root
        require(stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o700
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
            require(stat.S_ISREG(row.st_mode) and row.st_nlink == 1
                    and ((not collecting and owned) or (not handed and row.st_uid == root)), "shipment_file_unsafe", file=name)

        def checked(f, name, pin, size):
            if size is None:
                raw = f.read(16 * MIB + 1)
                require(len(raw) <= 16 * MIB and hashlib.sha256(raw).hexdigest() == pin, "shipment_digest_mismatch", file=name)
                return raw
            require(os.fstat(f.fileno()).st_size == size, "shipment_size_mismatch", file=name)
            require(hashlib.file_digest(f, "sha256").hexdigest() == pin, "shipment_digest_mismatch", file=name)

        def take(name, pin, size=None):
            target = folder / name
            if name not in present:
                if "url" in ship:
                    download(f"{https(ship['url'])}/{name}", target, pin, size)
                    return target.read_bytes() if size is None else None
                source = Path(ship["directory"]) / name
                require(source.is_file() and not source.is_symlink(), "shipment_file_missing", file=name)
                # A stopped copy must not leave a partial file under a final name.
                fd = os.open(folder, os.O_TMPFILE | os.O_RDWR, 0o600)
                with os.fdopen(fd, "w+b") as out, source.open("rb") as src:
                    shutil.copyfileobj(src, out, MIB)
                    out.seek(0)
                    result = checked(out, name, pin, size)
                    os.link(f"/proc/self/fd/{fd}", target, src_dir_fd=fd, follow_symlinks=True)
                    return result
            # The service can change entries after handoff. Read the index
            # from the same descriptor whose bytes match the supplied pin.
            fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with open(fd, "rb") as f:
                info = os.fstat(fd)
                require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                        and os.path.samestat(info, present[name]),
                        "shipment_file_unsafe", file=name)
                return checked(f, name, pin, size)

        index = shipment_index(take("shipment.json", ship["sha256"]))
        for name, row in index["files"].items():
            take(name, row["sha256"], row["size"])
        if collecting:
            # Publish the complete inventory atomically before changing any owner.
            os.rename(partial, incoming)
            folder = incoming
        if not handed:
            parent = os.open(self.root, os.O_DIRECTORY | os.O_RDONLY)
            try:
                os.fsync(parent)
            finally:
                os.close(parent)
            for name in (*FILES, "shipment.json"):
                if name in present and present[name].st_uid != root:
                    continue
                (folder / name).chmod(0o600)
                self.h.own(folder / name)
            self.h.own(folder)
        if not moved:
            os.rename(folder, self.inbox)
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
        # This step runs only while no finished tools folder is recorded, and
        # with the setup lock, so a marked folder here is an interrupted one.
        for name in sorted(os.listdir(self.root)):
            if name.startswith(TOOLS_PREFIX) and stage_marked(self.root / name):
                remove_stage(self.root / name)
        target = Path(tempfile.mkdtemp(prefix=TOOLS_PREFIX, dir=self.root))
        mark_stage(target)
        self.h.own(target)
        self.h.run(["/usr/bin/tar", "--no-same-owner", "-xf", str(self.inbox / "release-primary.tar"), "-C", str(target),
                    "release/source", "release/toolchain", "release/migration-plan.json"], user=True)
        return str(target / "release")

    def engine(self):
        held = []
        if not os.path.exists(self.h.docker):
            require(self.c["installDocker"], "docker_missing")
            self.h.root(["/usr/bin/apt-get", "update"])
            before = self.packages(*RUNTIME)
            self.h.root(["/usr/bin/apt-get", "install", "--yes", "--no-install-recommends", "docker.io"], seconds=1800)
            # Only what this installation added. Everything that was here before stays the operator's.
            held = sorted(self.packages(*RUNTIME) - before)
            if held:
                self.h.root(["/usr/bin/apt-mark", "hold", *held])
                print(json.dumps({"dockerPackagesHeld": held}), flush=True)
        self.docker_held()
        self.h.root(["/usr/bin/systemctl", "enable", "--now", "docker.service"])
        info = os.lstat(self.h.socket)
        require(os.path.realpath(self.h.socket) == self.h.socket and stat.S_ISSOCK(info.st_mode) and info.st_gid != 0
                and stat.S_IMODE(info.st_mode) == 0o660, "docker_socket_unsafe")
        require(os.path.realpath(self.h.docker) == self.h.docker, "docker_path_not_canonical")
        row = json.loads(self.docker("info", "--format", "{{json .}}")[1])
        require(row["Name"] == socket.gethostname() and row["OSType"] == "linux", "docker_is_not_this_host")
        return {"daemonId": row["ID"], "gid": info.st_gid, "Driver": row["Driver"], "DriverStatus": row["DriverStatus"],
                "held": held}

    def packages(self, *names):
        """Those of the names that are installed."""
        # Status 1 only means that some of the names are not installed.
        _, text = self.h.root(["/usr/bin/dpkg-query", "--show", "--showformat=${Package} ${db:Status-Status}\\n", *names], allow=(0, 1))
        return {row[0] for row in map(str.split, text.splitlines()) if len(row) == 2 and row[1] not in ("not-installed", "config-files")}

    def docker_held(self):
        """The signed policy accepts one exact Docker client. An automatic
        update would replace it, and the service could not start again. This
        only reads. Setup holds only packages that it installed itself."""
        if not os.path.exists("/usr/bin/dpkg-query"):
            return  # No Debian packages, so nothing here updates them.
        installed = self.packages("unattended-upgrades", *RUNTIME)
        if "unattended-upgrades" not in installed or not self.updates_active():
            return
        _, text = self.h.root(["/usr/bin/dpkg", "-S", self.h.docker], allow=(0, 1))
        owners = set()
        for row in text.splitlines():
            names, _, path = row.rpartition(": ")
            if path == self.h.docker and re.fullmatch(r"[a-z0-9][a-z0-9+.:-]*(, [a-z0-9][a-z0-9+.:-]*)*", names):
                owners.update(name.removesuffix(":amd64") for name in names.split(", "))
        # A diversion or a copy without a package leaves no name to hold.
        require(owners and "diversion by" not in text, "docker_package_owner_unknown", path=self.h.docker,
                remedy="Use a Docker client that a package manages, from docker.io or docker-ce-cli. Verify its owner with: "
                       "dpkg -S " + self.h.docker + ". Leave unattended-upgrades on for the other packages.")
        held = {name.removesuffix(":amd64") for name in self.h.root(["/usr/bin/apt-mark", "showhold"])[1].split()}
        loose = sorted((owners | installed & set(RUNTIME)) - held)
        require(not loose, "docker_packages_not_held", packages=loose, remedy="sudo apt-mark hold " + " ".join(loose))

    def updates_active(self):
        """Automatic updates are off only if APT or systemd says so."""
        text = self.h.root(["/usr/bin/apt-config", "dump"])[1]
        periodic = {name.lower(): value for name, value in re.findall(r'(?im)^APT::Periodic::([a-z-]+) "(.*)";$', text)}
        if periodic.get("enable", "1") == "0" or periodic.get("unattended-upgrade", "0") in ("", "0"):
            return False
        timer = "apt-daily-upgrade.timer"
        enabled = self.h.root(["/usr/bin/systemctl", "is-enabled", timer], allow=(0, 1, 4))[1].strip()
        active = self.h.root(["/usr/bin/systemctl", "is-active", timer], allow=(0, 3, 4))[1].strip()
        return not (enabled in ("disabled", "masked", "masked-runtime", "not-found", "") and active == "inactive")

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
        # A separate step, so an interrupted folder step can continue. First the
        # containers: a running one also holds ports, which would hide its name.
        self.writers()
        require(not os.path.lexists(self.state) or not any(self.state.iterdir()), "state_directory_not_empty", path=str(self.state))
        require(not os.path.lexists(self.release), "release_already_installed", path=str(self.release))
        for port in (80, 443, *self.c["ports"].values()):
            require(self.h.port_free(port), "port_in_use", port=port)
        # With a Handshake name, the release gives Caddy no capability.
        require(not {"hostnameMode", "hnsHostname"} & self.c.keys() or not self.h.low_ports_restricted(), "hns_unprivileged_ports_required")
        require(Path(self.done["verify"]["plans"]) == self.state / "plans", "release_plan_directory_unsupported")
        return True

    def writers(self):
        """Installation refuses any other container, running or stopped, that can
        write to these folders. Name it now, before anyone approves anything. This
        installation's own container does not exist until the owner installs."""
        ids = self.docker("container", "ls", "--all", "--quiet", "--no-trunc")[1].split()
        if not ids:
            return
        roots = [str(path) for path in (self.state / "data", self.state / "native", self.run_dir)]
        def writes(mount):
            # As the controller decides. Only a bind or volume mount reaches host
            # files. A tmpfs has an empty source. The whole disk covers every root.
            path = mount["Source"]
            return (mount["RW"] and mount["Type"] in ("bind", "volume") and path != ""
                    and any(path in ("/", root) or path.startswith(root + "/") or root.startswith(path + "/") for root in roots))
        found = []
        for line in self.docker("inspect", "--type", "container", "--format", MOUNTS, *ids)[1].splitlines():
            row = json.loads(line)
            paths = sorted({mount["Source"] for mount in row["Mounts"] or [] if writes(mount)})
            if paths:
                found.append({"name": row["Name"].removeprefix("/"), "id": row["Id"], "paths": paths})
        require(not found, "unregistered_state_writer", containers=found,
                remedy="These containers can write to this community's storage. Find out what each one belongs to. If it is no longer "
                       "needed, stop and remove it with docker stop and docker rm, then run setup again. Setup removes none of them.")

    def state_owner(self):
        """The installation that the state folder names, or None without a marker."""
        try:
            folder = os.open(self.state, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        except FileNotFoundError:
            return None
        except OSError:
            raise Stop("state_owner_invalid", path=str(self.state))
        try:
            fd = os.open(OWNER, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=folder)
        except FileNotFoundError:
            return None
        except OSError:
            raise Stop("state_owner_invalid", path=str(self.state))
        finally:
            os.close(folder)
        try:
            info = os.fstat(fd)
            safe = (stat.S_ISREG(info.st_mode) and info.st_uid == self.h.identity().get("user", os.geteuid())
                    and stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1 and info.st_size <= OWNER_LIMIT)
            row = json.loads(os.read(fd, OWNER_LIMIT)) if safe else None
        except (OSError, ValueError):
            row = None
        finally:
            os.close(fd)
        require(type(row) is dict and set(row) == {"schema", "installationId"} and row["schema"] == OWNER_SCHEMA
                and type(row["installationId"]) is str, "state_owner_invalid", path=str(self.state))
        return row["installationId"]

    def claim(self):
        """Name this installation in the state folder, once. The file has no name
        until it is complete, and the link fails if another setup was first."""
        folder = os.open(self.state, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            fd = os.open(".", os.O_TMPFILE | os.O_WRONLY | os.O_CLOEXEC, 0o600, dir_fd=folder)
            with open(fd, "wb") as f:
                f.write(json.dumps({"schema": OWNER_SCHEMA, "installationId": self.id}).encode() + b"\n")
                f.flush()
                os.fchmod(fd, 0o600)
                who = self.h.identity()
                if who:
                    os.fchown(fd, who["user"], who["group"])
                os.fsync(fd)
                try:
                    # The folder arguments make Python follow the /proc link.
                    os.link(f"/proc/self/fd/{fd}", OWNER, src_dir_fd=folder, dst_dir_fd=folder, follow_symlinks=True)
                except FileExistsError:
                    pass  # Read below. It can be this installation's own.
            os.fsync(folder)
        finally:
            os.close(folder)
        require(self.state_owner() == self.id, "state_owner_mismatch", path=str(self.state))

    def owned(self, adopt=True):
        """On every run, before any step uses the state folder. A finished `clear`
        is only a past fact: another setup can have taken the folder since.
        Without `adopt` it only compares, so a stop never needs disk space."""
        found = self.state_owner()
        require(found in (None, self.id), "state_owner_mismatch", path=str(self.state))
        if "clear" not in self.done:
            return  # `clear` accepts only an empty folder.
        folders = self.done.get("folders")
        if found is None and folders is None:
            require(self.vacant(), "state_owner_missing", path=str(self.state))
            return  # `folders` claims it.
        if found is None:
            # Before the marker existed, this step recorded only `true`.
            require(folders is True and self.made_here(), "state_owner_missing", path=str(self.state))
            if adopt:
                self.claim()
        if adopt and folders is True:
            self.save("folders", {"stateOwner": OWNER})  # From now on the marker is required.

    def vacant(self):
        return not os.path.lexists(self.state) or not any(self.state.iterdir())

    def made_here(self):
        """Setup makes one connection authority per installation and never replaces
        it. Its digest is in this record, so the file proves whose folder this is."""
        pin = self.done.get("identities", {}).get("identities", {}).get("upstreamCaSha256")
        try:
            fd = os.open(self.state / "inputs/upstream-ca.crt", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
            with open(fd, "rb") as f:
                return stat.S_ISREG(os.fstat(fd).st_mode) and hashlib.sha256(f.read(MIB)).hexdigest() == pin
        except OSError:
            return False

    def folders(self):
        self.directory(self.state)
        # In this order, a setup that claims the folder in between is still seen.
        require(self.vacant() or self.state_owner() is not None, "state_owner_missing", path=str(self.state))
        self.claim()
        for name in ("plans", "inputs", "admission", "maintenance", "resources", "output", "docker-config", "native", "ingress-data",
                     "control", "wizard", "pairing", "provision", "service", "service/service-secrets", "data", "data/db", "data/objects",
                     "data/jobs", "data/scheduler", "data/readiness", "data/operator", "data/dance-renderer",
                     *(["data/telegram"] if "telegram" in self.c["features"] else [])):
            self.directory(self.state / name)
        self.directory(self.release.parent)
        for name in ("", "roles", "agent", "agent/socket", "agent/control", "agent/handoff", "signed", "drawing",
                     # A return can stop before the copy is in place, and get its name after that.
                     *(["redirect"] if {"hnsHostname", "hostnameMode", "returning"} & self.c.keys() else [])):
            self.directory(self.keys / name)
        self.write(self.state / "inputs/ingress-ca.pem", b"".join(Path(p).read_bytes() for p in self.h.roots), owned=True)
        entry = self.h.tmpfiles / f"pirate-web2-{self.id}.conf"
        self.write(entry, f"d {self.run_dir} 0700 {self.c['serviceUser']} {ID} -\n", 0o644)
        self.h.root(["/usr/bin/systemd-tmpfiles", "--create", str(entry)])
        return {"stateOwner": OWNER}
