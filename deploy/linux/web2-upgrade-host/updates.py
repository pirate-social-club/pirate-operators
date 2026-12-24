"""The server's own updates while setup or an upgrade works, and what they may
restart. This one file is in web2-host-setup and in web2-upgrade-host.

`apt-daily.service` and `apt-daily-upgrade.service` both run apt.systemd.daily, which
works only while it has a lock on one file. Whoever has that lock instead keeps both
away. The kernel takes it back when this process ends, however it ends, so nothing is
switched off that somebody would have to switch on again. A run that waits starts
then, and one that waited for an hour comes back at its next time."""
from contextlib import contextmanager
import fcntl
import os
from pathlib import Path
import tempfile
import time

# needrestart restarts every service that uses a library which an update replaced.
# The site is named whole: the unit of a site called agent.… looks like a key agent.
RULES = """\
# Written by the setup and the upgrade of the community on this server.
# An update may restart the key agent: the site finds it again by itself. It must
# leave alone the site, because a restart ends a live that is running for good, and
# the setup page, because a restart ends the only session of the owner.
$nrconf{override_rc}->{qr(^pirate-web2-SITE\\.service$)} = 0;
$nrconf{override_rc}->{qr(^pirate-web2-attended\\.service$)} = 0;
# An upgrade that goes on after a restart of the server.
$nrconf{override_rc}->{qr(^community-upgrade-SITE\\.service$)} = 0;
"""


class Updates:
    def __init__(self, root="/"):
        root = Path(root)
        self.daily, self.dpkg = root / "var/lib/apt/daily_lock", root / "var/lib/dpkg/lock-frontend"
        self.rules, self.fstab = root / "etc/needrestart/conf.d", root / "etc/fstab"
        self.fd = None

    def hold(self, seconds, waiting):
        """True once no update runs and none can begin. `waiting` is called once if
        that takes time. False if an update still runs after so many seconds."""
        if self.fd is not None or not self.daily.parent.is_dir():
            return True  # Without APT nothing here updates itself in this way.
        fd, mine, told = os.open(self.daily, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o644), False, False
        deadline = time.monotonic() + seconds
        while True:
            mine = mine or self.free(fd, fcntl.flock)
            if mine and self.installed():
                self.fd = fd
                return True
            if not told:
                waiting()
                told = True
            if time.monotonic() >= deadline:
                os.close(fd)
                return False
            time.sleep(1)

    def release(self):
        """Whether it was held."""
        fd, self.fd = self.fd, None
        if fd is not None:
            os.close(fd)
        return fd is not None

    @contextmanager
    def on(self, hold):
        """While the owner is awaited, which can take days, updates go on."""
        held = self.release()
        yield
        if held:
            hold()

    def installed(self):
        """An update that somebody or the first start of the server began by itself
        does not take the lock of the daily ones, but it has that of dpkg."""
        try:
            fd = os.open(self.dpkg, os.O_RDWR | os.O_NOFOLLOW)
        except FileNotFoundError:
            return True
        try:
            return self.free(fd, fcntl.lockf)
        finally:
            os.close(fd)

    @staticmethod
    def free(fd, lock):
        try:
            lock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except (BlockingIOError, PermissionError):
            return False
        return True

    def write_rules(self, site):
        """needrestart stops at a broken file, so the name appears with the whole text."""
        file, text = self.rules / f"50-pirate-web2-{site}.conf", RULES.replace("SITE", site)
        if file.is_file() and file.read_text() == text:
            return
        self.rules.mkdir(mode=0o755, parents=True, exist_ok=True)
        fd, draft = tempfile.mkstemp(dir=self.rules, prefix=".write-")
        try:
            with os.fdopen(fd, "w") as f:
                f.write(text)
                os.fchmod(fd, 0o644)
                f.flush()
                os.fsync(fd)
            os.replace(draft, file)
        except BaseException:
            os.unlink(draft)
            raise

    def boot_mounts(self):
        """Those of /boot and /boot/efi without which the server does not start. When
        such a disk is late or damaged after a power cut, nobody can log in."""
        try:
            rows = [line.split() for line in self.fstab.read_text(errors="replace").splitlines()]
        except OSError:
            return []
        found = []
        for row in rows:
            if len(row) < 4 or row[0].startswith("#") or row[1].rstrip("/") not in ("/boot", "/boot/efi"):
                continue
            options = row[3].split(",")
            if "noauto" not in options and not ("nofail" in options and any(o.startswith("x-systemd.device-timeout=") for o in options)):
                found.append(row[1])
        return found
