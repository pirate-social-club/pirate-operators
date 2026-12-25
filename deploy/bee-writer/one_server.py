"""The writer on the same server as the site. The site always comes first.

Bee gets a disk, memory, processor time and network rate of its own, cannot read
the site's keys, and starts after the site. The site's own Caddy hands the two
names on, so nothing here listens on port 80 or 443.
"""
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import runpy
import stat
import subprocess
import time

from writer_binding import READ, BindingFile, Files, Stop, compact, require, strict_json

GIB = 1024 ** 3
DISK = 8 * GIB  # Bee's own disk. Its cache is limited to about 2 GB of this.
DISK_LOW = 1 * GIB  # Below this the site sells no Live.
PROOF = 64 * 1024  # Room for the records of some 300 paid batches.
MEMORY = 7_300_000 * 1024  # What Linux shows on a server sold with 8 GB.
RATE = 5  # MB a second, in and out separately. A Live needs far less.
SYNCED = 12  # Blocks. The site itself refuses a writer that is further behind.
SITE_FILE, SITES, CHOICES, DISK_FOLDER = "site.json", "sites.json", "choices.json", "pirate-writer-disk"
# Without a dash. systemd puts `a-b.slice` inside `a.slice`, where a weight does not count against the site.
SLICE = "piratewriter.slice"
WATCH, MARK = "pirate-writer-watch", 0x40000000
PROXY, PROXY_PORT = "pirate-writer-proxy", 17633
OWN_FILES = ("install-writer.py", "writer_binding.py", "one_server.py")
SITE_KEYS = ("site", "serviceIP", "serviceHash", "feedOwner", "origin")
LONG = "The first synchronization can take 20 minutes."

# needrestart restarts every service that uses a library which an update replaced.
RULES_FILE, RULES = "51-pirate-writer.conf", """\
# Written by the installer of the Swarm writer on this server.
# A restart would cut off a live that is running, so an update leaves the writer alone.
$nrconf{override_rc}->{qr(^pirate-writer-.+\\.service$)} = 0;
"""

SLICE_UNIT = f"""[Unit]
Description=Everything of the Swarm writer, behind the site

[Slice]
MemoryMax=3G
MemorySwapMax=0
CPUQuota=150%
CPUWeight=20
IOWeight=20
TasksMax=1024
"""
# Added to both services. The kernel ends the writer first when memory is short.
LIMITS = f"""Slice={SLICE}
OOMScoreAdjust=900
TemporaryFileSystem=/tmp:size=64M,mode=1777 /var/tmp:size=64M,mode=1777
InaccessiblePaths=-/var/lib/pirate-web2-keys -/var/lib/pirate-web2-setup -/run/docker.sock
LogRateLimitIntervalSec=30s
LogRateLimitBurst=200
"""
WATCH_TIMER = """[Unit]
Description=Look after the Swarm writer beside the site

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
"""


def site_room(installed):
    """Left free for the site: what its setup asks for, from setup's own number."""
    here = Path(__file__).resolve().parent
    for folder in (here, here.parent / "linux"):  # As the guide unpacks it, and as the repository has it.
        file = folder / "web2-host-setup/room.py"
        if file.is_file():
            room = runpy.run_path(str(file))
            return room["RESERVE"] + (0 if installed else room["INSTALL"])
    raise Stop("setup_room_missing", next="Unpack the writer again with the command in the guide. It brings web2-host-setup/room.py along.")


def mount_unit_name(path):
    return re.sub(r"[^a-zA-Z0-9_./]", lambda m: f"\\x{ord(m[0]):02x}", str(path).strip("/")).replace("/", "-") + ".mount"


def network_rules(uid):
    """Traffic of Bee's account over any real interface. Answers are known by the
    connection that they belong to. Too much is dropped, so TCP slows down."""
    over = f"limit rate over {RATE} mbytes/second burst {RATE} mbytes drop"
    return f"""table inet pirate_writer
delete table inet pirate_writer
table inet pirate_writer {{
	chain out {{
		type filter hook output priority 10; policy accept;
		oifname "lo" accept
		meta skuid {uid} ct mark set ct mark or {MARK:#x}
		meta skuid {uid} {over}
	}}
	chain in {{
		type filter hook input priority 10; policy accept;
		iifname != "lo" ct mark and {MARK:#x} == {MARK:#x} {over}
	}}
}}
"""


class OneServerHost:
    """The effects on the machine that only this mode needs."""
    def room(self, path):
        info = os.statvfs(path)
        return info.f_bavail * info.f_frsize

    def memory(self):
        return os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE")

    def mounted(self):
        return os.path.ismount(self.data)

    def make_disk(self, path):
        """Reserved in full now, so the site's disk can never run out because of it."""
        self.run(["/usr/bin/fallocate", "--length", str(DISK), str(path)], "writer_disk_failed", seconds=600)
        self.run(["/usr/sbin/mkfs.ext4", "-F", "-q", "-m", "0", "-E", "nodiscard", str(path)], "writer_disk_failed", seconds=600)

    def limited(self):
        return subprocess.run(["/usr/sbin/nft", "list", "table", "inet", "pirate_writer"], stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=30).returncode == 0

    def limit(self):
        self.run(["/usr/sbin/nft", "-f", str(self.etc / "network.nft")], "network_limit_failed")

    def records(self):
        """Whether the proxy can take an upload: the installer's own check of its record of paid storage. Read only."""
        kept = BindingFile()
        try:
            kept.c = strict_json((self.etc / CHOICES).read_bytes(), "choices_invalid")
            kept.proxy = self.account("pirate-writer-proxy")
            kept.binding_kept(self.bindings)
            return True
        except (Stop, OSError):
            return False

    def records_take(self):
        """Whether the proxy could write a new record now. Tried as its account, because root may still fill
        a disk that is full for others. The file has no name, so closing it removes it, also after a crash."""
        us = os.geteuid()
        try:
            os.seteuid(self.account("pirate-writer-proxy")[0])
            try:
                fd = os.open(self.bindings, os.O_TMPFILE | os.O_WRONLY, 0o600)
                try:
                    written = os.write(fd, bytes(PROOF))
                    os.fsync(fd)
                finally:
                    os.close(fd)
            finally:
                os.seteuid(us)
            return written == PROOF
        except (Stop, OSError):
            return False

    def ask(self, path):
        """One answer of Bee, or None."""
        connection = http.client.HTTPConnection("127.0.0.1", 1633, timeout=5)
        try:
            connection.request("GET", path)
            reply = connection.getresponse()
            return json.loads(reply.read(1 << 20)) if reply.status == 200 else None
        except (OSError, ValueError, http.client.HTTPException):
            return None
        finally:
            connection.close()


class OneServer:
    """Steps that join the installer when the choices name a `site`."""
    def mode(self):
        """A writer never changes between its own server and the site's."""
        alone = (self.h.system / "pirate-writer-tls.service").exists()
        shared = (self.h.data.parent / DISK_FOLDER).exists()
        require(not (alone if "site" in self.c else shared), "writer_mode_fixed")

    def limits(self):
        """Disk, slice and network rules, before Bee exists for the first time."""
        for tool in ("/usr/sbin/nft", "/usr/sbin/mkfs.ext4", "/usr/bin/fallocate"):
            require(os.path.exists(tool), "host_tool_missing", path=tool)
        require(self.h.memory() >= MEMORY, "server_too_small", needs="8 GB of memory for the site and the writer together")
        folder = self.h.data.parent / DISK_FOLDER
        at = self.directory(folder, self.root, 0o700)
        try:
            image = folder / "bee.img"
            if not image.exists():
                # An identity without its disk is a loss. A new disk would hide it.
                require("node.json" not in os.listdir(self.state), "writer_disk_lost", path=str(image))
                staged = folder / "bee.img.new"
                if staged.exists():
                    os.unlink(staged)
                left = site_room((self.h.system / self.site_units()[0]).exists())
                require(self.h.room(folder) >= DISK + left, "disk_space_insufficient",
                        needs=f"{(DISK + left) // GIB} GiB free: {DISK // GIB} for the writer, the rest for the site")
                self.h.make_disk(staged)
                fd = os.open(staged, os.O_RDONLY)
                os.fsync(fd)
                os.close(fd)
                os.rename(staged, image)
                os.fsync(at)
        finally:
            os.close(at)
        if not self.h.mounted():
            os.close(self.directory(self.h.data, self.root, 0o755))
            require(not os.listdir(self.h.data), "writer_mode_fixed", path=str(self.h.data))
        self.put_file(self.h.system, SLICE, SLICE_UNIT)
        mount = mount_unit_name("/var/lib/pirate-writer-bee")
        self.put_file(self.h.system, mount, f"""[Unit]
Description=The Swarm writer's own disk

[Mount]
What={image}
Where={self.h.data}
Type=ext4
Options=loop,nodev,nosuid,noexec,noatime,nofail
""")
        self.put_file(self.h.etc, "network.nft", network_rules(self.bee[0]))
        if not self.h.mounted():
            self.h.systemctl("daemon-reload")
            self.h.systemctl("start", mount)
            require(self.h.mounted(), "writer_disk_not_mounted")

    def keep_running(self):
        """Also on a writer's own server. The site's setup writes a file of its own."""
        for folder in (self.h.needrestart, self.h.needrestart / "conf.d"):
            os.close(self.directory(folder, self.root, 0o755))
        self.put_file(folder, RULES_FILE, RULES)

    def put_file(self, folder, name, text, mode=0o644):
        at = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
        try:
            self.replace(at, name, [text.encode()], mode, self.root)
        finally:
            os.close(at)

    def site_units(self):
        name = self.c["site"].replace(".", "-")
        return f"pirate-web2-{name}.service", f"pirate-web2-agent-{name}.service"

    def behind_site(self, unit, bee=False):
        """One of the two units, with the limits. `After` waits for the site and never needs it."""
        unit = unit.replace("After=network-online.target\n", f"After=network-online.target {self.site_units()[0]}\n", 1)
        unit = unit.replace("PrivateTmp=true\n", LIMITS, 1)
        unit = unit.replace("Restart=on-failure\n", "Restart=always\n", 1)
        if bee:
            unit = unit.replace("\n[Service]\n", f"RequiresMountsFor={self.h.data}\nConditionPathIsMountPoint={self.h.data}\n\n[Service]\n"
                                f"ExecStartPre=+/usr/sbin/nft -f {self.h.etc / 'network.nft'}\n", 1)
        return unit

    def remember(self, public):
        """What a later run, the watch and the site's setup read. Only the endpoint is private."""
        kept = {key: value for key, value in self.c.items() if key != "sites"}
        self.put_file(self.h.etc, CHOICES, compact(kept), 0o600)
        for name in OWN_FILES:
            self.put_file(self.h.library, name, (Path(__file__).parent / name).read_text())
        self.put_file(self.h.system, WATCH + ".service", f"""[Unit]
Description=Look after the Swarm writer beside the site

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I -B {self.h.library / 'install-writer.py'} --watch
""")
        self.put_file(self.h.system, WATCH + ".timer", WATCH_TIMER)
        self.put_file(self.h.etc, SITE_FILE, compact({"schema": "pirate.writer-beside-site/1", "site": self.c["site"], "public": public}))
        self.h.systemctl("daemon-reload")
        self.h.systemctl("enable", "--now", WATCH + ".timer")

    def viewers(self):
        """All viewers together. A quarter of the line stays for the site, and Bee's own rate is not theirs either."""
        return {"viewerMbit": self.c["lineMbit"] * 3 // 4 - RATE * 8} if "site" in self.c else {}

    def known_sites(self):
        """The site's entry, as the site's setup handed it over."""
        path = self.h.etc / SITES
        if "site" not in self.c or not path.exists():
            return self.c.get("sites")
        return strict_json(path.read_bytes(), "site_entry_invalid")

    def admit(self, path):
        """Take the public values of the site from its setup. The proxy checks them before it uses them."""
        with open(path, "rb") as f:
            row = strict_json(f.read(16385), "site_entry_invalid")
        require(type(row) is dict and set(row) == set(SITE_KEYS) and all(type(value) is str for value in row.values())
                and row["site"] == self.c["site"] and row["origin"] == "https://" + self.c["site"], "site_entry_invalid")
        entry = {"id": self.c["site"].replace(".", "-")[:54].rstrip("-"), "serviceIP": row["serviceIP"], "serviceHash": row["serviceHash"],
                 "feedOwner": row["feedOwner"].removeprefix("0x"), "allowedOrigins": [row["origin"]]}
        self.put_file(self.h.etc, SITES, compact([entry]))


def proxy_problem(host):
    """None when the proxy is active, listens on its port, and started from the files on disk."""
    try:
        if host.systemctl("is-active", PROXY + ".service", allow=(0, 3, 4), seconds=5) != "active" or not host.listening(PROXY_PORT):
            return "proxy_not_running"
    except (Stop, OSError, subprocess.TimeoutExpired):
        return "proxy_not_running"
    wanted = hashlib.sha256()
    for path in (host.system / (PROXY + ".service"), host.library / "bee-proxy.mjs",
                 host.library / "viewer-pieces.mjs", host.etc / "public.json", host.library / "node"):
        try:
            fd = os.open(path, READ)
            with open(fd, "rb") as f:
                if not stat.S_ISREG(os.fstat(fd).st_mode):
                    return "proxy_outdated"
                wanted.update(hashlib.file_digest(f, "sha256").hexdigest().encode())
        except OSError:
            return "proxy_outdated"
    try:
        at = os.open(host.state, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        return "proxy_outdated"
    try:
        info = os.fstat(at)
        ok = ((info.st_uid, info.st_gid) == (os.geteuid(), os.getegid()) and stat.S_IMODE(info.st_mode) == 0o700
              and Files().read(at, f"started-{PROXY}.json", (os.geteuid(), os.getegid()), 0o600) == compact(wanted.hexdigest()).encode())
    finally:
        os.close(at)
    return None if ok else "proxy_outdated"


def status(host):
    """Whether the site can sell a Live now, and a sentence for the operator."""
    try:
        kept = json.loads((host.etc / SITE_FILE).read_bytes())
    except (OSError, ValueError):
        return {"status": "not_installed", "say": "No Swarm writer is installed on this server. Install it first."}
    row = {"site": kept["site"], "public": kept["public"]}
    if not host.mounted():
        return {**row, "status": "disk_missing", "say": "The writer's own disk is not mounted. The site runs, but Live does not."}
    free = host.room(host.data)
    row["freeMiB"] = free // 1024 ** 2
    if not host.records():
        return {**row, "status": "records_damaged", "say": "The writer's record of paid storage is missing or damaged, so it takes no upload "
                "and nobody can pay for a new Live. See README.md of the writer, section 'Lost or damaged binding file'."}
    if not host.records_take():
        return {**row, "status": "records_not_writable", "say": f"The writer cannot write its record of paid storage in {host.bindings}, so "
                "nobody can pay for a new Live. Check that the server's disk has room and is not read-only."}
    has_sites = os.path.lexists(host.etc / SITES)
    started_once = os.path.lexists(host.state / f"started-{PROXY}.json")
    other_admitted = started_once or any(os.path.lexists(p) for p in (host.etc / "public.json", host.system / (PROXY + ".service")))
    site_id = kept["site"].replace(".", "-")
    site_unit = os.path.lexists(host.system / f"pirate-web2-{site_id}.service")
    site_entry = f"/var/lib/pirate-web2-setup/{site_id}/requests/writer-site.json"
    readmit = f"sudo /usr/bin/python3 -I -B {host.library / 'install-writer.py'} --site {site_entry}"
    reinstall = f"sudo /usr/bin/python3 -I -B {host.library / 'install-writer.py'} {host.etc / CHOICES} {host.library}"
    if not has_sites and other_admitted:
        if proxy_problem(host) == "proxy_not_running":
            return {**row, "status": "proxy_not_running", "say": "The writer's list of admitted sites is missing and the writer proxy is not running or not listening on port 17633. "
                    f"Check journalctl -u pirate-writer-proxy, then when no Live is running and no replay is still being prepared restore {host.etc / SITES} or run "
                    f"{readmit} (using the site's verified writer-site.json file)."}
        return {**row, "status": "proxy_outdated", "say": "The writer's list of admitted sites is missing, so its proxy state cannot be trusted. "
                f"When no Live is running and no replay is still being prepared, restore {host.etc / SITES} or run "
                f"{readmit} (using the site's verified writer-site.json file)."}
    if has_sites and (started_once or site_unit):
        problem = proxy_problem(host)
        if problem == "proxy_not_running":
            return {**row, "status": problem, "say": "The writer proxy is not running or not listening on port 17633. "
                    "Check journalctl -u pirate-writer-proxy, or when no Live is running and no replay is still being prepared run "
                    f"{reinstall}."}
        if problem == "proxy_outdated":
            return {**row, "status": problem, "say": "The running writer proxy does not match the files on disk. "
                    f"When no Live is running and no replay is still being prepared, run {reinstall}."}
    ready, chain, peers = host.ask("/readiness"), host.ask("/chainstate"), host.ask("/peers")
    chain = chain if type(chain) is dict else {}
    block, tip = chain.get("block"), chain.get("chainTip")
    if not (ready and type(block) is int and type(tip) is int and block > 0):
        return {**row, "status": "starting", "say": f"The writer is starting. {LONG} Ask again in a minute. If this lasts "
                "30 minutes, look at journalctl -u pirate-writer-bee."}
    behind = max(0, tip - block)
    if behind > SYNCED:
        # A thousand blocks for each question to the Gnosis endpoint, one to two seconds each.
        minutes = max(1, round(behind / 1000 * 1.5 / 60))
        return {**row, "status": "synchronizing", "blocksLeft": behind,
                "say": f"The writer is not ready. {LONG} {behind} blocks are left, about {minutes} more minutes."}
    if not (type(peers) is dict and peers.get("peers")):
        return {**row, "status": "no_peers", "say": "The writer has read the chain but has not found other Swarm nodes yet. "
                "Ask again in a minute, and check that port 1634 is open."}
    if free < DISK_LOW:
        return {**row, "status": "disk_low", "say": "The writer's own disk is nearly full. The site has its own room and is "
                "not affected, but nobody can pay for a new Live until there is room again."}
    return {**row, "status": "ready", "say": "The first synchronization is done. The writer is ready."}


def watch(host, run=Path("/run/pirate-writer"), now=time.time):
    """Every five minutes: tell the site about the disk and keep the network rules in place."""
    seen = status(host)
    if seen["status"] == "not_installed":
        return seen
    # The report first: a firewall that cannot be repaired must not silence it.
    run.mkdir(mode=0o755, exist_ok=True)
    run.chmod(0o755)
    full = seen["status"] == "disk_missing" or seen.get("freeMiB", 0) * 1024 ** 2 < DISK_LOW
    new = run / "room.json.new"
    new.write_text(compact({"schema": "pirate.writer-room/1", "site": seen["site"], "full": full,
                            "records": seen["status"] not in ("records_damaged", "records_not_writable"),
                            "proxy": seen["status"] not in ("proxy_not_running", "proxy_outdated"), "at": int(now() * 1000)}))
    new.chmod(0o644)
    os.replace(new, run / "room.json")
    if not host.limited():  # Another program emptied the firewall.
        host.limit()
    return seen


def command(args, host, setup, load):
    """`--status`, `--watch` and `--site FILE`, run from the installed copy. None for any other use."""
    if args == ["--status"] or args == ["--watch"]:
        require(os.geteuid() == 0, "root_required")
        seen = status(host) if args == ["--status"] else watch(host)
        print(json.dumps(seen))
        return 0 if seen["status"] == "ready" or args == ["--watch"] and seen["status"] in ("starting", "synchronizing", "no_peers") else 3
    if len(args) == 2 and args[0] == "--site":
        kept = host.etc / CHOICES
        require(kept.exists(), "writer_not_installed")
        joined = setup(host, load(kept), host.library)
        joined.root = (os.geteuid(), os.getegid())
        joined.admit(args[1])
        print(json.dumps(joined.main()))
        return 0
    return None
