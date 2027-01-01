"""Every effect on the machine."""
import errno
import hashlib
import json
import os
from pathlib import Path
import platform
import pwd
import re
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time

from web2_host_setup_base import ID, Stop, require
from web2_host_setup_choices import choice_object, pinned
from web2_host_setup_supervisor import Supervisor
from web2_host_setup_updates import Updates

UPDATE_SECONDS = 1800  # The first update of a new server can bring hundreds of packages.
WATCHER_UNIT = "pirate-web2-setup-watcher.service"
WATCHER_FIELDS = (
    "Id", "LoadState", "UnitFileState", "ActiveState", "NeedDaemonReload",
    "FragmentPath", "DropInPaths", "User", "Type", "ExecStart", "MainPID", "ControlGroup", "Job",
)


def _read_private_json(path, *, max_bytes=256 * 1024, allow_non_root=False):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                and (allow_non_root or info.st_uid == os.geteuid())
                and not info.st_mode & 0o022 and info.st_size <= max_bytes, "host_evidence_invalid")
        return json.loads(stream.read(max_bytes + 1), object_pairs_hook=choice_object)


class SystemdWatcherManager:
    """Installs and verifies the pinned systemd setup-watcher unit."""
    unit_name = WATCHER_UNIT
    proc = Path("/proc")
    groups = Path("/sys/fs/cgroup/system.slice")

    def __init__(self, host):
        self.host = host

    def cli_path(self):
        return Path(__file__).resolve().parent.parent / "web2-host-setup-cli.py"

    def unit_path(self):
        return self.host.system / self.unit_name

    def expected_argv(self, pin):
        pinned(pin)
        return ["/usr/bin/python3", "-I", "-B", str(self.cli_path()), "--setup-watcher", pin]

    def render_unit(self, pin):
        argv = self.expected_argv(pin)
        return (
            f"# pirate-watcher-pin: {pin}\n"
            "[Unit]\n"
            "Description=Pirate Web2 Setup Watcher\n"
            "After=network-online.target local-fs.target\n"
            "\n"
            "[Service]\n"
            "Type=exec\n"
            "User=root\n"
            f"ExecStart={' '.join(argv)}\n"
            "Restart=always\n"
            "RestartSec=5\n"
            "UMask=0077\n"
            "\n"
            "[Install]\n"
            "WantedBy=multi-user.target\n"
        )

    def registered(self):
        path = self.unit_path()
        if not os.path.lexists(path):
            return None
        require(not os.path.lexists(path.parent / (self.unit_name + ".d")), "watcher_binding_changed")
        try:
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
                info = os.fstat(stream.fileno())
                require(path.resolve() == path and stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                        and info.st_uid == os.geteuid() and not info.st_mode & 0o022
                        and info.st_size <= 16384, "watcher_binding_changed")
                text = stream.read(16385).decode("utf-8")
        except (OSError, UnicodeDecodeError):
            raise Stop("watcher_binding_changed") from None
        header = re.search(r"^# pirate-watcher-pin: ([0-9a-f]{64})$", text, re.M)
        require(header is not None and text == self.render_unit(header[1]), "watcher_binding_changed")
        return header[1]

    def _unit_state(self):
        _, out = self.host.root([
            "/usr/bin/systemctl", "show", "--all",
            "--property=" + ",".join(WATCHER_FIELDS),
            self.unit_name,
        ])
        rows = [line.split("=", 1) for line in out.splitlines() if "=" in line]
        state = dict(rows)
        require(len(rows) == len(WATCHER_FIELDS) and state.keys() == set(WATCHER_FIELDS)
                and state["Id"] == self.unit_name, "watcher_binding_changed")
        drop_ins = state["DropInPaths"].strip()
        fragment = state["FragmentPath"].strip()
        require(not drop_ins and (not fragment or fragment == str(self.unit_path())), "watcher_binding_changed")
        return state

    def _exec_argv(self, state):
        match = re.fullmatch(r"\{ path=(/\S+) ; argv\[\]=([^;{}]+) ; [^{}]*\}", state["ExecStart"])
        require(match and match[2].split()[0] == match[1], "watcher_binding_changed")
        return match[2].split()

    def _cgroup_pids(self):
        procs = self.groups / self.unit_name / "cgroup.procs"
        if not os.path.lexists(procs):
            return []
        try:
            return sorted(map(int, procs.read_text().split()))
        except (OSError, ValueError):
            raise Stop("watcher_binding_changed") from None

    def _verify_inactive(self, state):
        require(state["MainPID"] in ("", "0") and not state["ControlGroup"] and not state["Job"]
                and not self._cgroup_pids(), "watcher_binding_changed")

    def _verify_live_process(self, state, pin, *, missing_error="watcher_binding_changed"):
        argv = self.expected_argv(pin)
        require(state["User"] in ("", "root")
                and state["ControlGroup"] == "/system.slice/" + self.unit_name,
                "watcher_binding_changed")
        try:
            pid = int(state["MainPID"])
        except ValueError:
            raise Stop("watcher_binding_changed") from None
        if pid <= 1:
            raise Stop(missing_error)
        pids = self._cgroup_pids()
        if pid not in pids:
            raise Stop(missing_error)
        main = self.proc / str(pid)
        try:
            status = (main / "status").read_text()
            exe = os.readlink(main / "exe")
            cmdline = (main / "cmdline").read_bytes()
        except (FileNotFoundError, ProcessLookupError):
            raise Stop(missing_error) from None
        except OSError:
            raise Stop("watcher_binding_changed") from None
        for key, expected in (("Uid", str(os.geteuid())), ("Gid", str(os.getegid()))):
            match = re.search(rf"^{key}:[ \t]+([0-9 \t]+)$", status, re.M)
            require(match and match[1].split() == [expected] * 4, "watcher_binding_changed")
        require(exe in (argv[0], os.path.realpath(argv[0]))
                and cmdline == ("\0".join(argv) + "\0").encode(),
                "watcher_binding_changed")

    def _unit_ready(self, state, pin, *, missing_error="watcher_binding_changed"):
        if not (
            state["LoadState"] == "loaded"
            and state["NeedDaemonReload"] == "no"
            and state["FragmentPath"] == str(self.unit_path())
            and state["UnitFileState"] == "enabled"
            and state["ActiveState"] == "active"
            and not state["Job"]
            and state["User"] in ("", "root")
            and state["Type"] == "exec"
        ):
            return False
        require(self._exec_argv(state) == self.expected_argv(pin), "watcher_binding_changed")
        self._verify_live_process(state, pin, missing_error=missing_error)
        return True

    def _ensure_active(self, pin):
        require(self.registered() == pin, "watcher_binding_changed")
        state = self._unit_state()
        if state["ActiveState"] in ("inactive", "failed"):
            self._verify_inactive(state)
        elif state["ActiveState"] == "active":
            require(not state["Job"], "watcher_binding_changed")
            self._verify_live_process(state, pin, missing_error="watcher_binding_changed")
        else:
            raise Stop("watcher_binding_changed")
        if self._unit_ready(state, pin):
            return
        if (state["LoadState"] != "loaded"
                or state["NeedDaemonReload"] != "no"
                or state["FragmentPath"] != str(self.unit_path())):
            self.host.root(["/usr/bin/systemctl", "daemon-reload"])
            state = self._unit_state()
            require(
                state["LoadState"] == "loaded"
                and state["NeedDaemonReload"] == "no"
                and state["FragmentPath"] == str(self.unit_path())
                and state["User"] in ("", "root")
                and state["Type"] == "exec"
                and self._exec_argv(state) == self.expected_argv(pin),
                "watcher_binding_changed",
            )
            if state["ActiveState"] in ("inactive", "failed"):
                self._verify_inactive(state)
            elif state["ActiveState"] == "active":
                require(not state["Job"], "watcher_binding_changed")
                self._verify_live_process(state, pin, missing_error="watcher_binding_changed")
            else:
                raise Stop("watcher_binding_changed")
            if self._unit_ready(state, pin):
                return
        else:
            require(state["User"] in ("", "root") and state["Type"] == "exec"
                    and self._exec_argv(state) == self.expected_argv(pin),
                    "watcher_binding_changed")
        if state["UnitFileState"] != "enabled" and state["ActiveState"] != "active":
            self.host.root(["/usr/bin/systemctl", "enable", "--now", self.unit_name])
        elif state["UnitFileState"] != "enabled":
            self.host.root(["/usr/bin/systemctl", "enable", self.unit_name])
        elif state["ActiveState"] != "active":
            self.host.root(["/usr/bin/systemctl", "start", self.unit_name])
        final = self._unit_state()
        require(final["ActiveState"] == "active", "watcher_not_running")
        require(self._unit_ready(final, pin, missing_error="watcher_not_running"), "watcher_not_running")

    def reconcile(self, pin):
        pinned(pin)
        self._ensure_active(pin)

    def register(self, pin):
        pinned(pin)
        path = self.unit_path()
        require(not os.path.lexists(path) and not os.path.lexists(path.parent / (self.unit_name + ".d")),
                "watcher_binding_changed")
        state = self._unit_state()
        require(
            state["LoadState"] == "not-found"
            and not state["FragmentPath"].strip()
            and not state["DropInPaths"].strip()
            and state["ActiveState"] in ("", "inactive"),
            "watcher_binding_changed",
        )
        self._verify_inactive(state)
        text = self.render_unit(pin)
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, temp = tempfile.mkstemp(dir=path.parent, prefix=".watcher-unit-")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as out:
                out.write(text)
                out.flush()
                os.fchmod(fd, 0o644)
                os.fsync(fd)
            os.replace(temp, path)
            dfd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                os.fsync(dfd)
            finally:
                os.close(dfd)
        finally:
            Path(temp).unlink(missing_ok=True)
        self._ensure_active(pin)


class Host(Supervisor):
    """Every effect on the machine is here, so a test can stand in for one."""
    mountinfo = Path("/proc/self/mountinfo")
    system = Path("/etc/systemd/system")
    tmpfiles = Path("/etc/tmpfiles.d")
    runtime = Path("/run")
    setup = Path("/var/lib/pirate-web2-setup")
    keys = Path("/var/lib/pirate-web2-keys")
    library = Path("/usr/local/lib/pirate-web2")
    commands = Path("/usr/local/sbin")
    writer_etc = Path("/etc/pirate-writer")
    writer = Path("/opt/pirate-writer/install-writer.py")
    author_programs = Path("/opt/pirate-live-author")
    author_etc = Path("/etc/pirate-live-author")
    updates = Updates()
    docker = "/usr/bin/docker"
    socket = "/run/docker.sock"
    docker_data, containerd_data = "/var/lib/docker", "/var/lib/containerd"
    ffmpeg, ffprobe = "/usr/bin/ffmpeg", "/usr/bin/ffprobe"
    # Roots of the one certificate authority that the policy selects. The whole
    # system bundle fails the lifetime check on an unrelated expiring root.
    roots = tuple(f"/usr/share/ca-certificates/mozilla/ISRG_Root_{name}.crt" for name in ("X1", "X2"))

    def __init__(self):
        self.home = "/"
        self.setup_manager = SystemdWatcherManager(self)
        self.public_ca = None

    def check(self):
        require(os.geteuid() == 0 and os.getuid() == 0, "root_required")
        require(sys.version_info >= (3, 11) and platform.system() == "Linux" and platform.machine() == "x86_64", "host_unsupported")
        require(os.path.isdir("/run/systemd/system"), "systemd_required")
        for tool in ("/usr/bin/openssl", "/usr/bin/tar", "/usr/bin/systemd-run", *self.roots):
            require(os.path.exists(tool), "host_tool_missing", path=tool)

    def dance_tools(self):
        """The same demand as community-dance-renderer-ffmpeg.ts, which the service
        makes only at its start, after both approvals."""
        def says(*argv):
            try:
                return self.run(argv, seconds=60)[1]
            except (OSError, Stop, subprocess.TimeoutExpired):
                return ""
        found = {}
        for name, path in (("ffmpeg", self.ffmpeg), ("ffprobe", self.ffprobe)):
            version = re.match(name + r"\s+version\s+(\S+)", says(path, "-version"))
            found[name] = version[1] if version else "no answer"
        encoders = says(self.ffmpeg, "-hide_banner", "-encoders")
        require(re.match(r"n?6\.1(?!\d)", found["ffmpeg"]) and found["ffmpeg"] == found["ffprobe"]
                and all(re.search(rf"^\s*[A-Z.]{{6}}\s+{name}\b", encoders, re.M) for name in ("libx264", "aac")),
                "dance_tools_missing", **found,
                next="Dance needs ffmpeg and ffprobe of the same version 6.1, with the encoders libx264 and aac. "
                     "Run sudo apt-get install --yes ffmpeg, then this command again. This run started no step.")

    def resident(self):
        """The account that already has the service account's user ID, if any."""
        try:
            return pwd.getpwuid(ID).pw_name
        except KeyError:
            return None

    def account(self, name, home):
        self.home = str(home)
        try:
            row = pwd.getpwuid(ID)
        except KeyError:
            self.root(["/usr/sbin/groupadd", "--gid", str(ID), name])
            self.root(["/usr/sbin/useradd", "--uid", str(ID), "--gid", str(ID), "--home-dir", str(home),
                       "--no-create-home", "--shell", "/usr/sbin/nologin", name])
            row = pwd.getpwuid(ID)
        # Many images already have an account 1000. Setup uses it unless the choices name another.
        require(row.pw_name == name and row.pw_gid == ID, "service_user_must_be_uid_1000", existing=row.pw_name)

    def space(self, path):
        """The filesystem that would hold this path, and its free bytes."""
        path = Path(path)
        while not path.exists():
            path = path.parent
        return path.stat().st_dev, shutil.disk_usage(path).free

    def discard_mounts(self, devices):
        """Match the kernel's major:minor numbers to the space check's st_dev."""
        wanted = {f"{os.major(dev)}:{os.minor(dev)}" for dev in devices}
        mounts = []
        try:
            for line in self.mountinfo.read_text(errors="replace").splitlines():
                left, _, right = line.partition(" - ")
                fields, fs = left.split(), right.split()
                if len(fields) < 6 or len(fs) < 3 or fields[2] not in wanted:
                    continue
                if "discard" in (fields[5] + "," + fs[2]).split(","):
                    mounts.append(fields[4])
                    wanted.remove(fields[2])
        except OSError:
            pass
        return mounts

    def trim_timer(self):
        try:
            states = []
            for query, known in (("is-enabled", ("enabled", "disabled", "masked")),
                                 ("is-active", ("active", "inactive", "failed"))):
                _, output = self.run(["/usr/bin/systemctl", query, "fstrim.timer"], allow=(0, 1, 3, 4), seconds=5)
                states.append(output.strip() if output.strip() in known else "unknown")
            return ", ".join(states)
        except (OSError, Stop, subprocess.TimeoutExpired, UnicodeError):
            return "unknown"

    def hold_updates(self):
        """Until this process ends, or until it waits for the owner."""
        def waiting():
            print(json.dumps({"status": "waiting_for_system_update",
                              "next": "The server is updating itself. Setup goes on by itself afterwards."}), flush=True)
        require(self.updates.hold(UPDATE_SECONDS, waiting), "system_update_running",
                next="The server is still updating itself. Run the same command again later.")

    def own(self, path):
        os.chown(path, ID, ID, follow_symlinks=False)

    def identity(self):
        return {"user": ID, "group": ID, "extra_groups": []}

    def tools(self, release):
        base = release / "toolchain"
        return [str(base / "node"), "--import", str(base / "node_modules/tsx/dist/loader.mjs")], release / "source/deploy/linux"

    def environment(self, home):
        return {"HOME": home, "PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C.UTF-8"}

    def run(self, argv, *, user=False, allow=(0,), seconds=900, out=None, feed=None, heard=None):
        # `feed` reaches the command only through a pipe. `heard` gets the error
        # output of a command that ended as allowed.
        given = {"stdin": subprocess.DEVNULL} if feed is None else {"input": feed}
        done = subprocess.run(argv, **given, stdout=out or subprocess.PIPE, stderr=subprocess.PIPE, timeout=seconds,
                              cwd="/", env=self.environment(self.home if user else "/root"), umask=0o077 if user else 0o022,
                              **(self.identity() if user else {}))
        if done.returncode not in allow:
            self.refused(next((a for a in argv if a.endswith((".ts", ".py"))), argv[0]), done.returncode, done.stderr or b"")
        if heard is not None:
            heard(done.stderr or b"")
        return done.returncode, (done.stdout or b"").decode()

    def refused(self, command, status, said):
        # Forward only a fixed code. Other output can contain host details.
        code = re.search(rb'"error":"([a-z][a-z0-9_]{2,96})"', said)
        raise Stop("command_failed", command=os.path.basename(command), exit=status, **({"reason": code[1].decode()} if code else {}))

    def root(self, argv, **options):
        return self.run(argv, **options)

    def spawn(self, argv):
        return subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, cwd="/",
                                env=self.environment(self.home), umask=0o077, **self.identity())

    def converse(self, argv):
        """A program of the service account that answers one line at a time."""
        return subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd="/",
                                env=self.environment(self.home), umask=0o077, **self.identity())

    def exchange(self, child, command, args, seconds=900):
        """Its output and error output for one command, or the same stop as for a command of its own."""
        late = threading.Event()
        timer = threading.Timer(seconds, lambda: (late.set(), child.kill()))
        timer.start()
        try:
            child.stdin.write(json.dumps([command, *args]).encode() + b"\n")
            child.stdin.flush()
            line = child.stdout.readline()
        except BrokenPipeError:
            line = b""
        finally:
            timer.cancel()
        if late.is_set():
            raise subprocess.TimeoutExpired(command, seconds)
        if not line.endswith(b"\n"):
            child.kill()
            self.refused(command, child.wait(), b"")
        reply = json.loads(line)
        if reply["ok"] is not True:
            self.refused(command, 1, reply["err"].encode())
        return reply["out"], reply["err"].encode()

    def hang_up(self, child):
        """It ends when its input ends."""
        try:
            child.communicate(timeout=30)
        except subprocess.TimeoutExpired:
            child.kill()
            child.communicate()

    def low_ports_restricted(self):
        return int(Path("/proc/sys/net/ipv4/ip_unprivileged_port_start").read_text()) > 80

    def port_free(self, port):
        with socket.socket() as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind(("0.0.0.0", port))
            except OSError as error:
                if error.errno == errno.EADDRINUSE:
                    return False
                raise
        return True

    def interactive(self):
        return sys.stdin.isatty() and sys.stdout.isatty()

    def ask(self, prompt):
        with self.updates.on(self.hold_updates):  # A person can take days.
            return input(prompt).strip()

    def site_evidence_post(self, origin, path, payload):
        """Compact-JSON HTTPS POST for /v1/site-evidence{,/login,/logout}."""
        import web2_host_setup_site as site
        return site.post_json(origin, path, payload)

    def clock(self):
        return int(time.time())

    def verified(self, s):
        """Read the independently pinned review record written under site_lock."""
        path = s.root / "review.json"
        require(os.path.lexists(path), "setup_confirmation_mismatch")
        return _read_private_json(path, max_bytes=256 * 1024)

    def _activation_args(self, s):
        """Build root-pinned identity arguments from review.json and steps.json."""
        review = self.verified(s)
        revision = 2 if "dance" in s.fixed["features"] else 1
        now = self.clock()
        require(type(now) is int and now > 0, "host_evidence_invalid")
        installation = s.done["provisioned"]["installation"]
        require(isinstance(installation, str) and installation.startswith("/")
                and os.path.normpath(installation) == installation, "host_evidence_invalid")
        args = [
            "--installation", installation,
            "--installation-id", review["installationId"],
            "--origin", review["origin"],
            "--community-id", review["communityId"],
            "--controller", review["controller"],
            "--publisher", review["publisher"],
            "--release-source-head", review["releaseSourceHead"],
            "--release-artifact-digest", review["releaseArtifactDigest"],
            "--commitment", pinned(review["commitment"]),
            "--revision", str(revision),
            "--now", str(now),
        ]
        issuer_digest = s.done.get("issuer", {}).get("issuerDigest")
        if issuer_digest is not None:
            args += ["--issuer-digest", pinned(issuer_digest)]
        emitted = s.done.get("provisioned", {}).get("emittedUnitPath")
        if isinstance(emitted, str) and emitted.startswith("/") and os.path.normpath(emitted) == emitted:
            args += ["--provision-dir", str(Path(emitted).parent)]
            unit_sha = s.done["provisioned"].get("unitSha256")
            if unit_sha is not None:
                args += ["--unit-sha256", pinned(unit_sha)]
        return review, revision, now, args

    def _validate_authority(self, row, review):
        expected_keys = {
            "pending", "communityId", "installationId", "controller",
            "publisher", "planDigest", "custodyBindingDigest", "registrationDigest",
        }
        require(isinstance(row, dict) and set(row) == expected_keys
                and type(row["pending"]) is bool
                and row["communityId"] == review["communityId"]
                and row["installationId"] == review["installationId"]
                and row["controller"] == review["controller"]
                and row["publisher"] == review["publisher"]
                and pinned(row["custodyBindingDigest"]),
                "activation_authority_changed")
        if row["pending"] is False:
            require(pinned(row["planDigest"]) and pinned(row["registrationDigest"]),
                    "activation_authority_changed")
        else:
            require((row["planDigest"] is None or pinned(row["planDigest"]))
                    and (row["registrationDigest"] is None or pinned(row["registrationDigest"])),
                    "activation_authority_changed")
        return dict(row)

    def _validate_activation_proof(self, proof, review, revision, now):
        expected_keys = {
            "installationId", "origin", "communityId", "releaseSourceHead",
            "releaseArtifactDigest", "publisher", "controller", "commitment",
            "chainId", "revision", "planDigest", "activationDigest", "practiceDigest",
            "grant", "delivery", "attached", "healthy", "authority",
        }
        require(isinstance(proof, dict) and set(proof) == expected_keys, "host_evidence_invalid")
        for key in ("installationId", "origin", "communityId", "releaseSourceHead",
                    "releaseArtifactDigest", "publisher", "controller", "commitment"):
            require(proof[key] == review[key], "activation_mismatch")
        require(proof["chainId"] == 6343 and type(proof["revision"]) is int and proof["revision"] == revision
                and pinned(proof["planDigest"]) and pinned(proof["activationDigest"])
                and (pinned(proof["practiceDigest"]) if revision == 2 else proof["practiceDigest"] is None),
                "activation_mismatch")
        grant = proof["grant"]
        require(isinstance(grant, dict) and set(grant) == {"validFrom", "expiresAt"}
                and type(grant["validFrom"]) is int and type(grant["expiresAt"]) is int
                and grant["validFrom"] <= now < grant["expiresAt"],
                "grant_inactive")
        delivery = proof["delivery"]
        require(isinstance(delivery, dict)
                and set(delivery) == {"commitment", "handbackDigest", "sealDigest", "recordDigest", "credentialDigest"}
                and all(isinstance(v, str) and re.fullmatch("0x[a-f0-9]{64}", v) for v in delivery.values()),
                "delivery_invalid")
        attached = {
            "activationDigest": proof["activationDigest"],
            "handbackDigest": delivery["handbackDigest"],
            "sealDigest": delivery["sealDigest"],
        }
        require(proof["attached"] == attached and proof["healthy"] == attached, "managed_health_unconfirmed")
        authority = self._validate_authority(proof["authority"], review)
        require(authority["pending"] is False and authority["planDigest"] == proof["planDigest"],
                "activation_authority_changed")

    def authority(self, s):
        """Derive current local registration/custody authority from independently verified host records."""
        review, _revision, _now, args = self._activation_args(s)
        row = s.node("web2-setup-activation-cli.ts", "--action", "authority", *args, installed=True)
        return self._validate_authority(row, review)

    def activation(self, s):
        """Derive local activation status, proof, and attended delivery paths from verified host records."""
        review, revision, now, args = self._activation_args(s)
        row = s.node("web2-setup-activation-cli.ts", "--action", "activation", *args, installed=True)
        require(isinstance(row, dict)
                and set(row) == {"schema", "status", "proof", "paths"}
                and row["schema"] == "pirate.web2-setup-activation/1",
                "host_evidence_invalid")
        status = row["status"]
        if status in ("confirmation_required", "activation_pending"):
            require(row["proof"] is None and row["paths"] is None, "host_evidence_invalid")
            return status, None, None
        require(status == "confirmed", "activation_unconfirmed")
        proof, paths = row["proof"], row["paths"]
        require(isinstance(proof, dict) and isinstance(paths, list) and len(paths) == 2,
                "host_evidence_invalid")
        receiver, packet = paths
        require(isinstance(receiver, str) and isinstance(packet, str)
                and receiver.startswith("/") and packet.startswith("/")
                and os.path.normpath(receiver) == receiver and os.path.normpath(packet) == packet
                and os.path.basename(receiver) == "delivery-receiver.json"
                and os.path.basename(packet) == "delivery-packet.json"
                and os.path.dirname(receiver) == os.path.dirname(packet),
                "host_evidence_invalid")
        if getattr(s, "state", None) is not None:
            state_root = os.path.normpath(str(s.state))
            require(os.path.commonpath([state_root, receiver]) == state_root
                    and os.path.commonpath([state_root, packet]) == state_root,
                    "host_evidence_invalid")
        self._validate_activation_proof(proof, review, revision, now)
        return "confirmed", proof, (receiver, packet)

    def public(self, s, operation):
        """Read-only local HTTPS and owner-access readiness verification."""
        import web2_host_setup_readiness as readiness
        return readiness.public(self, s, operation)
