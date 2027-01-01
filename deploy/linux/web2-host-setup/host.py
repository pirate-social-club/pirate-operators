"""Every effect on the machine."""
import errno
import json
import os
from pathlib import Path
import platform
import pwd
import re
import shutil
import socket
import subprocess
import sys
import threading

from web2_host_setup_base import ID, Stop, require
from web2_host_setup_supervisor import Supervisor
from web2_host_setup_updates import Updates

UPDATE_SECONDS = 1800  # The first update of a new server can bring hundreds of packages.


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
