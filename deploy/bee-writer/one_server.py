"""The writer on the same server as the site. The site always comes first.

Bee gets a disk, memory, processor time and network rate of its own, cannot read
the site's keys, and starts after the site. Only root and the proxy reach its port.
The site's own Caddy hands the two names on, so nothing here listens on port 80 or 443.
"""
import contextlib
import fcntl
import grp
import hashlib
import http.client
import ipaddress
import json
import os
from pathlib import Path
import pwd
import re
import runpy
import secrets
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
ORDINARY = {"id", "serviceIP", "serviceHash", "feedOwner", "allowedOrigins"}  # A row with playback has a sixth field.
PLAYBACK = "playback-"  # Every record of a reserved or bound playback in the locked state folder starts with this.
RESERVATION = PLAYBACK + "pair.json"  # Public values, but no site is admitted by them.
BOUND = PLAYBACK + "bound.json"  # The same values and the feed owner. Saved before the row that admits the site.
AUTHOR, AUTHOR_UID, SERVICE_UID = "pirate-live-author", 986, 1000  # `authorUid` of the release, and the site's account.
# The proxy answers this piece itself, and only to the playback right (`testPiece` in bee-proxy.mjs).
PIECE = dict.fromkeys(("probeReference", "probeSha256"), hashlib.sha256(b"pirate private playback test piece\n").hexdigest())
LONG = "The first synchronization can take 20 minutes."

# needrestart restarts every service that uses a library which an update replaced.
RULES_FILE, RULES = "51-pirate-writer.conf", """\
# Written by the installer of the Swarm writer on this server.
# A restart would cut off a live that is running, so an update leaves the writer alone.
$nrconf{override_rc}->{qr(^pirate-(?:writer-.+|live(?:-author)?@.+)\\.service$)} = 0;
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


def network_rules(uid, proxy):
    """Traffic of Bee's account over any real interface. Answers are known by the
    connection that they belong to. Too much is dropped, so TCP slows down.
    Bee itself asks nobody for a right, so no other account may reach its port."""
    over = f"limit rate over {RATE} mbytes/second burst {RATE} mbytes drop"
    return f"""table inet pirate_writer
delete table inet pirate_writer
table inet pirate_writer {{
	chain out {{
		type filter hook output priority 10; policy accept;
		oifname "lo" tcp dport 1633 meta skuid != {{ 0, {proxy} }} reject with tcp reset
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
    author, service = (AUTHOR_UID, AUTHOR_UID), (SERVICE_UID, SERVICE_UID)  # The accounts that read the two rights.

    def author_account(self):
        """The release names this account by its number. Made before any other, because Linux
        gives out the numbers of system accounts from 999 downward."""
        found = [row for row in pwd.getpwall() if row.pw_name == AUTHOR or row.pw_uid == AUTHOR_UID]
        groups = [row.gr_name for row in grp.getgrall() if row.gr_name == AUTHOR or row.gr_gid == AUTHOR_UID]
        if not found and not groups:
            self.run(["/usr/sbin/useradd", "--system", "--uid", str(AUTHOR_UID), "--user-group", "--home-dir", "/var/empty",
                      "--no-create-home", "--shell", "/usr/sbin/nologin", AUTHOR], "account_failed")
            found, groups = [pwd.getpwnam(AUTHOR)], [grp.getgrgid(AUTHOR_UID).gr_name]
        require(groups == [AUTHOR] and [(row.pw_name, row.pw_uid, row.pw_gid, row.pw_shell) for row in found]
                == [(AUTHOR, AUTHOR_UID, AUTHOR_UID, "/usr/sbin/nologin")], "author_account_taken", account=AUTHOR, number=AUTHOR_UID,
                next=f"Another account or group on this server has the number {AUTHOR_UID}. Install on a new server, with the writer first.")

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
        self.put_file(self.h.etc, "network.nft", network_rules(self.bee[0], self.proxy[0]))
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
            self.replace(at, name, [text if type(text) is bytes else text.encode()], mode, self.root)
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
        if kept.pop("namesInside", False):  # Made up again at every run.
            del kept["writerHost"], kept["gatewayHost"]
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

    @contextlib.contextmanager
    def locked(self):
        """Hold the installer's own lock on a writer that is already here. This makes and changes nothing."""
        self.h.check()
        self.root = (os.geteuid(), os.getegid())
        try:
            self.state = os.open(self.h.state, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except OSError:
            raise Stop("writer_not_installed")
        try:
            try:
                fcntl.flock(self.state, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise Stop("setup_already_running")
            yield
        finally:
            os.close(self.state)

    def listed(self):
        """The rows of the installer's list and of the proxy's settings, as far as the two files exist."""
        for name in (SITES, "public.json"):
            path = self.h.etc / name
            if os.path.lexists(path):
                kept = strict_json(path.read_bytes(), "site_list_invalid")
                rows = kept.get("sites") if type(kept) is dict else kept
                require(type(rows) is list and all(type(row) is dict for row in rows), "site_list_invalid")
                yield rows

    def ordinary(self):
        """Refuse while playback is reserved or bound. An ordinary entry has no place for its right."""
        require(not any(name.startswith(PLAYBACK) for name in os.listdir(self.state)), "playback_writer_reserved")
        for rows in self.listed():
            require(all(set(row) == ORDINARY for row in rows), "playback_writer_bound")

    def join(self, path):
        """`--site`: one lock from the first look at what is admitted until the proxy runs with the entry."""
        with self.locked():
            self.ordinary()
            self.admit(path)
            os.close(self.directory(self.h.state, self.root, 0o700))
            return self.steps()

    def reserve_playback(self, hostname, ipv4, state):
        """Keep the public pair of the two rights, once. Rights that are missing are made first."""
        require(hostname == self.c.get("site"), "playback_site_changed")
        with self.locked():
            self.h.author_account()  # A writer with public names has not made it.
            try:
                pair = PlaybackReservation(self, ipv4, state).reserve(hostname, ipv4)
            except ValueError:
                raise Stop("playback_reservation_invalid") from None
            data = compact(pair).encode()
            if RESERVATION not in os.listdir(self.state):
                self.replace(self.state, RESERVATION, [data], 0o600, self.root)
            require(self.read(self.state, RESERVATION, self.root, 0o600) == data, "playback_reservation_changed")
            os.fsync(self.state)  # An earlier run may have stopped between the rename and its sync.
            return pair

    def bind_playback(self, hostname, ipv4, state, service, owner):
        """Admit the site with both reserved rights, and prove that the proxy runs with them.

        The bound record comes first, then the row, then the proxy and its start record. The same command
        continues after a stop between any two. Once the start record exists it only puts a lost or unreadable
        list back and looks, because a restart would cut off a Live.
        """
        require(hostname == self.c.get("site"), "playback_site_changed")
        with self.locked():
            require(RESERVATION in os.listdir(self.state), "playback_not_reserved")
            playback = PlaybackReservation(self, ipv4, state)
            try:
                pair = playback._checked(hostname, ipv4, playback._read(playback.pair()))
            except ValueError:
                raise Stop("playback_reservation_invalid") from None
            require(self.read(self.state, RESERVATION, self.root, 0o600) == compact(pair).encode(), "playback_reservation_changed")
            require(service == pair["serviceHash"], "playback_service_changed")
            require(playback._owner(owner), "playback_owner_invalid")
            bound, row = compact({**pair, "feedOwner": owner}).encode(), playback.row(pair, owner)
            if BOUND not in os.listdir(self.state):
                playback.unused()
                self.replace(self.state, BOUND, [bound], 0o600, self.root)
            require(self.read(self.state, BOUND, self.root, 0o600) == bound, "playback_binding_changed")
            os.fsync(self.state)  # As above: the record has to outlast the row.
            require(all(rows == [row] for rows in self.listed()), "playback_binding_changed")
            # The Live service reads this list with its own account. A copy that was put back by hand can shut it out.
            if playback.kept(self.h.etc, SITES, 0o644) is None:
                self.put_file(self.h.etc, SITES, compact([row]))
            os.close(self.directory(self.h.state, self.root, 0o700))
            if not os.path.lexists(self.h.state / f"started-{PROXY}.json"):
                self.steps()
            try:
                return playback.bind(hostname, ipv4, pair, service, owner)
            except ValueError:
                raise Stop("playback_binding_unproven") from None


class PlaybackAdmission:
    """Compare public evidence only. Neither observation exists on a stock writer."""
    def pending(self):
        # Needs exclusive local custody and no admitted site or startup history.
        return None

    def current(self):
        # Needs the same custody bound to the saved owner and fresh readback from the running local proxy.
        return None

    @staticmethod
    def _read(data):
        if type(data) is not bytes or not 0 < len(data) <= 131072:
            raise ValueError
        try:
            return strict_json(data, "site_entry_invalid")
        except Stop:
            raise ValueError from None

    @staticmethod
    def _digest(value):
        return type(value) is str and re.fullmatch("[0-9a-f]{64}", value) and int(value, 16)

    @staticmethod
    def _owner(value):
        return type(value) is str and re.fullmatch("0x(?!0+$)[0-9a-f]{40}", value)

    def reserve(self, hostname, ipv4):
        return self._checked(hostname, ipv4, self._read(self.pending()))

    def _checked(self, hostname, ipv4, pair):
        dns = r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?"
        hashes = ("serviceHash", "playbackHash", "probeReference", "probeSha256")
        if (type(pair) is not dict or set(pair) != {"site", "serviceIP", "writerHost", "gatewayHost", "paidOwner", *hashes}
                or pair["site"] != hostname or pair["serviceIP"] != ipv4
                or not all(self._digest(pair[k]) for k in hashes) or pair["serviceHash"] == pair["playbackHash"]
                or not self._owner(pair["paidOwner"])
                or not all(type(pair[k]) is str and len(pair[k]) <= 253 and re.fullmatch(dns, pair[k])
                           for k in ("writerHost", "gatewayHost"))
                or len({hostname, pair["writerHost"], pair["gatewayHost"]}) != 3):
            raise ValueError
        return pair

    @staticmethod
    def row(pair, owner):
        """The one row that admits the site with both rights."""
        return {"id": pair["site"].replace(".", "-")[:54].rstrip("-"), **{k: pair[k] for k in ("serviceIP", "serviceHash", "playbackHash")},
                "feedOwner": owner[2:], "allowedOrigins": ["https://" + pair["site"]]}

    def bind(self, hostname, ipv4, reserved, service, owner):
        self._checked(hostname, ipv4, reserved)
        observed = self.current()
        if type(observed) is not tuple or len(observed) != 5 or not self._owner(owner):
            raise ValueError
        bound, sites, public, files, stamp = observed
        current = self._read(bound)
        if (type(current) is not dict or current.pop("feedOwner", None) != owner
                or current != reserved or current["serviceHash"] != service):
            raise ValueError
        proxy = self._read(public)
        if (type(files) is not tuple or len(files) != 5 or not all(map(self._digest, files))
                or files[3] != hashlib.sha256(public).hexdigest()
                or hashlib.sha256("".join(files).encode()).hexdigest() != stamp):
            raise ValueError
        writer = dict(serviceIP=ipv4, serviceHash=service, playbackHash=current["playbackHash"], feedOwner=owner)
        row = self.row(current, owner)
        probe = {k: current[k] for k in PIECE}
        if (self._read(sites) != [row] or type(proxy) is not dict or proxy.get("sites") != [row]
                or probe != PIECE or any(proxy.get(k) != current[k] for k in ("writerHost", "gatewayHost"))):
            raise ValueError
        return {k: current[k] for k in ("writerHost", "gatewayHost", "paidOwner")} | {"privateWriter": {**writer, **probe}}


class PlaybackReservation(PlaybackAdmission):
    """Both observations, from what is on this server. The caller holds the installer's lock.
    A right is made only while nothing is reserved, never replaced, and only its digest leaves `right`."""
    def __init__(self, writer, ipv4, state):
        self.w, self.ipv4, self.at = writer, ipv4, Path(state)

    def pending(self):
        self.unused()
        if RESERVATION not in os.listdir(self.w.state):
            self.deliver()
        return self.pair()

    def places(self):
        """Where the release reads both rights (authorPaths() and private-live-installed.ts), who reads
        each, and who owns its folders. Last the folders that are made for it, with their mode."""
        h, root, store, own = self.w.h, self.w.root, self.w.h.data.parent / "pirate-live-author", self.at / "private-playback"
        author = store / self.w.c["site"].replace(".", "-")
        return (author / "token", h.author, root, (store, author), 0o755), (own / "token", h.service, h.service, (own,), 0o700)

    def deliver(self):
        """Make the rights that are missing. Each gets its name only when it is complete."""
        ipaddress.IPv4Address(self.ipv4)
        require(self.at.is_dir() and os.lstat(self.at).st_uid == self.w.h.service[0], "playback_right_unsafe")
        for path, reader, keeper, folders, mode in self.places():
            if os.path.lexists(path):
                continue  # `right` judges it, with its folders as they are.
            for folder in folders:
                os.close(self.w.directory(folder, keeper, mode))
            at = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                self.w.replace(at, path.name, [secrets.token_hex(32).encode()], 0o600, reader)
            finally:
                os.close(at)

    def unused(self):
        h = self.w.h
        used = (h.etc / SITES, h.etc / "public.json", h.system / (PROXY + ".service"), h.state / f"started-{PROXY}.json")
        require(not any(map(os.path.lexists, used)), "playback_writer_in_use")

    def current(self):
        """What is bound and listed, and the files that the running proxy started from."""
        w, h = self.w, self.w.h
        problem = proxy_problem(h)
        require(problem is None, problem)
        return (self.kept(h.state, BOUND, 0o600), self.kept(h.etc, SITES, 0o644), self.kept(h.etc, "public.json", 0o644),
                tuple(map(w.digest, proxy_files(h))),
                self._read(self.kept(h.state, f"started-{PROXY}.json", 0o600)))

    def pair(self):
        """The public pair as the delivered rights and the writer's own records give it now."""
        w, h = self.w, self.w.h
        ipaddress.IPv4Address(self.ipv4)
        service, playback = (self.right(path, reader[0], keeper[0]) for path, reader, keeper, *_ in self.places())
        require(service != playback, "playback_rights_equal")
        names = {key: w.c[key] for key in ("writerHost", "gatewayHost")}
        owner = self.record(h.state, "node.json", 0o600, {"address"}, "playback_writer_record_invalid")["address"]
        shown = self.record(h.etc, SITE_FILE, 0o644, {"schema", "site", "public"}, "playback_writer_record_invalid")
        require(shown["site"] == w.c["site"] and shown["public"] == {
            "swarmNodeUrl": "https://" + names["writerHost"], "swarmGatewayUrl": "https://" + names["gatewayHost"],
            "paidOwner": owner}, "playback_writer_record_invalid")
        return compact({"site": w.c["site"], "serviceIP": self.ipv4, "serviceHash": service, "playbackHash": playback,
                        **names, "paidOwner": owner, **PIECE}).encode()

    def kept(self, folder, name, mode):
        at = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            return self.w.read(at, name, self.w.root, mode)
        finally:
            os.close(at)

    def record(self, folder, name, mode, keys, code):
        data = self.kept(folder, name, mode)
        require(data, code)
        row = strict_json(data, code)
        require(type(row) is dict and set(row) == keys, code)
        return row

    @staticmethod
    def right(path, owner, keeper):
        """The digest of one delivered right, by the rules of the program that will read it."""
        def seen(info):
            return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns
        try:
            for folder in path.parents[:2]:
                info = os.lstat(folder)
                require(stat.S_ISDIR(info.st_mode) and info.st_uid == keeper and not info.st_mode & 0o022, "playback_right_unsafe")
            before = os.lstat(path)
            require(os.path.realpath(path) == str(path) and stat.S_ISREG(before.st_mode) and before.st_uid == owner
                    and stat.S_IMODE(before.st_mode) == 0o600 and before.st_nlink == 1 and before.st_size <= 1026, "playback_right_unsafe")
            fd = os.open(path, READ)
            with open(fd, "rb") as f:
                same = seen(os.fstat(fd)) == seen(before)
                data = f.read(1027) if same else b""
                require(same and seen(os.fstat(fd)) == seen(before) == seen(os.lstat(path)), "playback_right_unsafe")
        except FileNotFoundError:
            raise Stop("playback_right_missing") from None
        except OSError:
            raise Stop("playback_right_unsafe") from None
        value = re.sub(rb"\r?\n\Z", b"", data)
        require(re.fullmatch(rb"[\x21-\x7e]{32,1024}", value), "playback_right_unsafe")
        return hashlib.sha256(value).hexdigest()


def proxy_files(host):
    """In the order in which `Setup.start` counts them for the proxy's start record."""
    return (host.system / (PROXY + ".service"), host.library / "bee-proxy.mjs",
            host.library / "viewer-pieces.mjs", host.etc / "public.json", host.library / "node")


def proxy_problem(host):
    """None when the proxy is active, listens on its port, and started from the files on disk."""
    try:
        if host.systemctl("is-active", PROXY + ".service", allow=(0, 3, 4), seconds=5) != "active" or not host.listening(PROXY_PORT):
            return "proxy_not_running"
    except (Stop, OSError, subprocess.TimeoutExpired):
        return "proxy_not_running"
    wanted = hashlib.sha256()
    for path in proxy_files(host):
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


def names_inside(host):
    """Whether the choices left both names out, so that they exist only inside this server."""
    try:
        return "writerHost" not in json.loads((host.etc / CHOICES).read_bytes())
    except (OSError, ValueError, TypeError):
        return False


def status(host):
    """Whether the site can sell a Live now, and a sentence for the operator."""
    try:
        kept = json.loads((host.etc / SITE_FILE).read_bytes())
    except (OSError, ValueError):
        return {"status": "not_installed", "say": "No Swarm writer is installed on this server. Install it first."}
    row = {"site": kept["site"], "public": kept["public"]}
    if names_inside(host):
        row["names"] = "inside"  # Nobody registers or looks up the two names in `public`.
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
    relist = f"restore {host.etc / SITES} or run {readmit} (using the site's verified writer-site.json file)"
    playback = [name for name in (os.listdir(host.state) if host.state.is_dir() else ()) if name.startswith(PLAYBACK)]
    if playback:  # The ordinary command refuses on this writer.
        relist = f"restore {host.etc / SITES}" + (" or repeat the --bind-playback command that admitted the site" if BOUND in playback else "")
    if not has_sites and other_admitted:
        if proxy_problem(host) == "proxy_not_running":
            return {**row, "status": "proxy_not_running", "say": "The writer's list of admitted sites is missing and the writer proxy is not running or not listening on port 17633. "
                    f"Check journalctl -u pirate-writer-proxy, then when no Live is running and no replay is still being prepared {relist}."}
        return {**row, "status": "proxy_outdated", "say": "The writer's list of admitted sites is missing, so its proxy state cannot be trusted. "
                f"When no Live is running and no replay is still being prepared, {relist}."}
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
    """`--status`, `--watch`, `--site FILE`, `--reserve-playback SITE IPV4 STATE` and `--bind-playback SITE IPV4
    STATE SERVICE_DIGEST FEED_OWNER`, run from the installed copy. `--keep FOLDER` and `--programs FOLDER` run from the
    copy that an upgrade has checked. None for any other use."""
    if args == ["--status"] or args == ["--watch"]:
        require(os.geteuid() == 0, "root_required")
        seen = status(host) if args == ["--status"] else watch(host)
        print(json.dumps(seen))
        return 0 if seen["status"] == "ready" or args == ["--watch"] and seen["status"] in ("starting", "synchronizing", "no_peers") else 3
    if len(args) == 2 and args[0] == "--site":
        kept = host.etc / CHOICES
        require(kept.exists(), "writer_not_installed")
        print(json.dumps(setup(host, load(kept), host.library).join(args[1])))
        return 0
    if len(args) == 2 and args[0] in ("--keep", "--programs"):
        kept = host.etc / CHOICES
        require(kept.exists(), "writer_not_installed")
        chosen = setup(host, load(kept), args[1])
        print(compact(chosen.keep_programs() if args[0] == "--keep" else chosen.renew()))
        return 0
    if len(args) == 4 and args[0] == "--reserve-playback":
        kept = host.etc / CHOICES
        require(kept.exists(), "writer_not_installed")
        print(compact(setup(host, load(kept), host.library).reserve_playback(*args[1:])))
        return 0
    if len(args) == 6 and args[0] == "--bind-playback":
        kept = host.etc / CHOICES
        require(kept.exists(), "writer_not_installed")
        print(compact(setup(host, load(kept), host.library).bind_playback(*args[1:])))
        return 0
    return None
