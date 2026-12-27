#!/usr/bin/python3 -IB
"""Open the owner's setup page again on a site that runs.

    sudo community-open [--site NAME]

Prints the SSH command and the name of a file with a fresh link for the owner. The
site keeps running, a browser that is connected stays so until the link is used,
and an earlier unused link ends. Repeat it as often as needed.
--site is needed only if the server has more than one community.

This program makes the code. The service gets only its SHA-256, in a file that only
root can write and only the service can read (web2-owner-link.ts). The code itself
stands in one file that only root can read. It never reaches an argument, this output
or the journal. The link is written only while the process that listens for it belongs
to the site's unit.

Host setup and `community-upgrade` install this one file, so it uses no other part.
"""
import base64
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import signal
import stat
import subprocess
import sys
from datetime import datetime, timezone

SYSTEM, RUN = Path("/etc/systemd/system"), Path("/run/pirate-web2-open")
SCHEMA = "pirate.web2-owner-link/1"
GROUPS = Path("/sys/fs/cgroup/system.slice")
SITE = "[a-z0-9][a-z0-9-]{0,99}"
USAGE = "community-open [--site NAME]"
# The service account can change these files, so it reads them itself.
FRONT_PORT = """
import json, sys
profile = json.load(open(sys.argv[1]))["runtimeProfileFile"]
print(json.dumps(json.load(open(profile))["frontPort"]))
"""


class Stop(Exception):
    def __init__(self, code, **detail):
        super().__init__(code)
        self.report = {"error": code, **detail}


def require(ok, code, **detail):
    if not ok:
        raise Stop(code, **detail)


def arguments(argv):
    require(not argv or (len(argv) == 2 and argv[0] == "--site" and re.fullmatch(SITE, argv[1])), "usage", usage=USAGE)
    return argv[1] if argv else None


def only_site():
    names = sorted(m[1] for path in SYSTEM.glob("pirate-web2-agent-*.service")
                   if (m := re.fullmatch(f"pirate-web2-agent-({SITE})\\.service", path.name))
                   and (SYSTEM / f"pirate-web2-{m[1]}.service").exists())
    require(len(names) == 1, "several_sites" if names else "site_not_found", sites=names, next=f"Name one: {USAGE}")
    return names[0]


def installed(site):
    """The account of the site and where its page listens, from the unit that only root can change."""
    try:
        text = (SYSTEM / f"pirate-web2-{site}.service").read_text()
    except FileNotFoundError:
        raise Stop("site_not_found", sites=[site]) from None
    found = re.findall(r"^ExecStart=.*/web2-service-boot\.ts (/\S+)$", text, re.M)
    user = re.findall(r"^User=(\S+)$", text, re.M)
    require(len(found) == 1 and len(user) == 1, "installed_unit_unknown")
    account = pwd.getpwnam(user[0])
    done = subprocess.run([sys.executable, "-I", "-B", "-c", FRONT_PORT, found[0]], stdin=subprocess.DEVNULL,
                          capture_output=True, timeout=30, cwd="/", env={"PATH": "/usr/bin:/bin"},
                          user=account.pw_uid, group=account.pw_gid, extra_groups=[])
    require(done.returncode == 0 and re.fullmatch(rb"[1-9][0-9]{0,4}\n", done.stdout) and int(done.stdout) < 65536,
            "site_configuration_unreadable")
    return account, int(done.stdout)


def require_site_listens(site, port):
    """Any account can take the port while the site does not hold it. So the socket
    must belong to a process of the site's unit, where only systemd puts processes."""
    here = f"{int.from_bytes(bytes([127, 0, 0, 1]), sys.byteorder):08X}:{port:04X}"
    rows = [row.split() for row in Path("/proc/net/tcp").read_text().splitlines()[1:]]
    sockets = {f"socket:[{row[9]}]" for row in rows if row[1] == here and row[3] == "0A"}
    held = set()
    try:
        for process in (GROUPS / f"pirate-web2-{site}.service/cgroup.procs").read_text().split():
            try:
                for entry in os.scandir(f"/proc/{process}/fd"):
                    try:
                        held.add(os.readlink(entry.path))
                    except OSError:
                        pass  # Closed since the listing.
            except OSError:
                pass  # Ended since the listing.
    except OSError:
        pass  # The unit is not active.
    require(sockets, "site_not_running", next="Start the site, or wait until it has started, and repeat the command.")
    require(sockets <= held, "port_not_held_by_site", port=port,
            next="Another program listens on the port of the setup page. During setup, use the link that setup gave. "
                 "Otherwise stop that program, start the site and repeat the command.")


def ssh_command(port):
    """How the administrator reached this server, for a line that the owner can copy.
    sudo drops the address, so look at the processes that started this one. As
    `ssh_login` in owner.py and `sshForwardingHint` in operator-forwarding.ts."""
    line, process = f"ssh -L localhost:{port}:127.0.0.1:{port}", os.getpid()
    try:
        while process > 1:
            rows = Path(f"/proc/{process}/environ").read_text(errors="replace").split("\0")
            parts = next((row.partition("=")[2].split() for row in rows if row.startswith("SSH_CONNECTION=")), [])
            if len(parts) == 4:
                user, address, at = os.environ.get("SUDO_USER") or pwd.getpwuid(os.getuid()).pw_name, parts[2], parts[3]
                if re.fullmatch("[A-Za-z0-9._-]+", user) and re.fullmatch("[0-9A-Fa-f.:]+", address) and re.fullmatch("[0-9]{1,5}", at):
                    host = f"[{address}]" if ":" in address else address
                    return line + (f" -p {at}" if at != "22" else "") + f" {user}@{host}", True
                break
            process = int(re.search(r"^PPid:\s*([0-9]+)$", Path(f"/proc/{process}/status").read_text(), re.M)[1])
    except (OSError, KeyError, TypeError):
        pass
    return line + " <user>@<this-server>", False


def own(path):
    """A folder that everybody can enter and only root can change."""
    path.mkdir(mode=0o755, exist_ok=True)
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o755, "directory_unsafe", path=str(path))


def write(path, text, mode, group=0):
    """The whole file or none. /run is in memory, so nothing needs to reach a disk."""
    draft = path.with_name(f".{path.name}.write")
    draft.unlink(missing_ok=True)  # From a run that was killed.
    fd = os.open(draft, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as f:
        os.fchown(fd, 0, group)
        os.fchmod(fd, mode)
        f.write(text)
    os.replace(draft, path)


def ask(port, digest):
    """The service reads the request file when this reaches it. When it answers,
    the earlier link has ended and this one works."""
    asked = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    try:
        asked.request("POST", "/owner-link")
        reply = asked.getresponse()
        status, body = reply.status, reply.read(4096)
    except ConnectionRefusedError:
        raise Stop("site_not_running", next="Start the site, or wait until it has started, and repeat the command.") from None
    except (OSError, http.client.HTTPException):
        raise Stop("site_did_not_answer", next="Repeat the command.") from None
    finally:
        asked.close()
    require(status != 403, "version_cannot_open_the_page", next="The version that runs does not know this command. Upgrade the community first.")
    try:
        answer = json.loads(body)
        good = status == 200 and answer["codeSha256"] == digest and type(answer["expiresAt"]) is int
    except (ValueError, KeyError, TypeError):
        good = False
    require(good, "site_refused", next="Repeat the command. If it still fails, read the journal of the site.")
    # Earlier services understand only the numeric Host. Never take a URL from the service.
    host = "localhost" if answer.get("localhost") is True else "127.0.0.1"
    return host, datetime.fromtimestamp(answer["expiresAt"] / 1000, timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


def open_page(site):
    site = site or only_site()
    (account, port), folder = installed(site), RUN / site
    own(RUN)
    own(folder)
    lock = os.open(folder / "lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)  # Two at once would end each other's link unseen.
        request, access = folder / "request.json", folder / "owner-access.txt"
        code = secrets.token_bytes(32)
        digest, text = hashlib.sha256(code).hexdigest(), base64.urlsafe_b64encode(code).decode().rstrip("=")
        command, complete = ssh_command(port)
        require_site_listens(site, port)
        write(request, json.dumps({"schema": SCHEMA, "installationId": site, "codeSha256": digest}), 0o640, account.pw_gid)
        try:
            host, until = ask(port, digest)
        finally:
            request.unlink()
        require_site_listens(site, port)  # Still, so the owner's link leads to the site.
        write(access, "\n".join([
            "Run this on the owner's computer" + (":" if complete else ", replacing the marked parts with how you reach this server:"),
            "  " + command,
            "Leave it running. Then paste this link into the address bar of a new tab:",
            f"  http://{host}:{port}/#{text}",
            f"It works once, until {until} or until the site restarts.", ""]), 0o600)
        return {"status": "owner_page_open", "ssh": command, "readThisFile": str(access), "until": until,
                "next": f"Read the link with: sudo cat {access}"}
    finally:
        os.close(lock)


def main(argv):
    try:
        site = arguments(argv)
        require(os.geteuid() == 0, "run_as_root", next=f"sudo {USAGE}")
        os.umask(0o022)
        for number in (signal.SIGHUP, signal.SIGTERM):
            signal.signal(number, lambda *_: sys.exit(1))  # The request is removed on the way out.
        print(json.dumps(open_page(site)))
        return 0
    except Stop as stop:
        print(json.dumps(stop.report), file=sys.stderr)
    except Exception as error:
        # The type is enough to report. A message could hold more.
        print(json.dumps({"error": "open_failed", "type": type(error).__name__}), file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
