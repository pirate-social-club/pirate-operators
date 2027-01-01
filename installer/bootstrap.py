"""Unprivileged first install. All executable pins come from the reviewed README."""
from contextlib import ExitStack
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import platform
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile

RECEIVER = "web2-release-shipment-cli.py"
SETUP = "web2-host-setup-cli.py"
LINUX = "source/deploy/linux/"
SERVICE = (b'{"schema":"pirate.vps-service-interface/1","publishing":"pirate-managed-web2/1",'
           b'"recognition":"pirate.recognition-collector/1"}\n')
PYTHON = ("/usr/bin/python3", "-I", "-B")
CURL = ("/usr/bin/curl", "-q", "-fsS", "--proto", "=https")
FILES = {RECEIVER, "shipment.json", "release-primary.tar", "image.tar", "release-build-manifest.json", "bootstrap-body.json"}
PORTS = "Use a fresh server with TCP ports 80 and 443 free."
PRIVATE_PORT = "Setup needs port 8789 on loopback. Check what is using it before retrying. Do not expose it publicly."
UNAVAILABLE = "The shared service is unavailable or incompatible. Wait for availability and repeat the same block."
OWNERSHIP = "Could not verify ownership of this setup and its listeners. Check the SSH user, release and server."
RETRY = "Run the same block again to resume."
UNTRUSTED = "Release verification failed. Stop and check the repository README for an approved release."


def require(condition, message):
    if not condition:
        sys.exit(message)


def listeners():
    for name in ("tcp", "tcp6"):
        table = Path("/proc/net") / name
        if name == "tcp" or table.exists():
            for line in table.read_text().splitlines()[1:]:
                fields = line.split()
                if fields[3] == "0A":
                    addr, port = fields[1].split(":")
                    yield addr, int(port, 16), int(fields[9])


def public_listeners():
    return sorted((port, inode) for _, port, inode in listeners() if port in (80, 443))


def host():
    info = platform.freedesktop_os_release()
    require(platform.system() == "Linux" and platform.machine() == "x86_64"
            and (info["ID"], info["VERSION_ID"]) == ("ubuntu", "24.04")
            and sys.version_info >= (3, 11) and Path("/run/systemd/system").is_dir(),
            "Use a fresh Ubuntu 24.04 x86-64 server with systemd and Python 3.11 or later.")
    require(os.getuid() == os.geteuid() != 0 and os.getgid() == os.getegid() != 0
            and os.access("/usr/bin/sudo", os.X_OK), "Sign in as a regular user with sudo access.")


def clock_ready():
    clock = subprocess.check_output(["/usr/bin/timedatectl", "show", "-p", "NTPSynchronized", "-p", "LocalRTC"],
                                    text=True, timeout=10, stderr=subprocess.DEVNULL)
    return set(clock.splitlines()) == {"NTPSynchronized=yes", "LocalRTC=no"}


def free_setup_port():
    require(not any(port == 8789 for _, port, _ in listeners()), PRIVATE_PORT)


def private(path):
    path.mkdir(mode=0o700, exist_ok=True)
    s = path.lstat()
    require(path.resolve() == path and stat.S_ISDIR(s.st_mode) and s.st_uid == os.getuid()
            and stat.S_IMODE(s.st_mode) == 0o700, "Use a private installation folder in your home directory.")


def cache(root, pin):
    # One release per installation. Never let a rerun silently change releases.
    inbox = root / pin
    require(all(entry == inbox or entry.name in ("open", "bootstrap.py", ".open.tmp", ".bootstrap.py.tmp")
                for entry in root.iterdir()), "Another release is present. Reopen the existing setup.")
    if not os.path.lexists(inbox):
        return inbox
    private(inbox)
    for entry in inbox.iterdir():
        s = entry.lstat()
        require(stat.S_ISREG(s.st_mode) and s.st_uid == os.getuid() and s.st_nlink == 1, UNTRUSTED)
    return inbox


def checked(path, pin):
    with path.open("rb") as stream:
        require(hashlib.file_digest(stream, "sha256").hexdigest() == pin, UNTRUSTED)
    return path


def fetch(url, limit, redirects=False):
    # Bound even chunked bodies. Reserve three bytes for curl's final status.
    options = ["-L", "--max-time", "60"] if redirects else ["-H", "Cache-Control: no-cache", "--max-time", "10"]
    with subprocess.Popen([*CURL, *options, "--write-out", "%{http_code}", url],
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as request:
        data = request.stdout.read(limit + 4)
        if len(data) > limit + 3:
            request.kill()
            return None
        if request.wait() == 0 and data.endswith(b"200"):
            return data[:-3]
    return None


def download(base, commit, inbox, work, shipment, downloader):
    print("Downloading the release. Keep this terminal open. If disconnected, repeat the same block.", flush=True)
    program = work / "release-download.py"
    data = fetch(base + "/release-download.py", 1048576, redirects=True)
    require(data is not None, "Could not fetch the downloader. Check outbound HTTPS. " + RETRY)
    program.write_bytes(data)
    code = None
    with subprocess.Popen([*PYTHON, checked(program, downloader), commit, shipment, inbox],
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as result:
        for line in result.stdout:
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if not isinstance(row, dict):
                continue
            if "error" in row:
                code = row["error"]
            name, percent = row.get("file"), row.get("percent")
            if row.get("status") == "downloading" and isinstance(name, str) and name in FILES:
                progress = f" ({percent}%)" if type(percent) is int and 0 <= percent <= 100 else ""
                print(f"Downloading {name}{progress}", flush=True)
    if result.returncode:
        if code in ("download_interrupted", "download_not_saved", "release_not_found", "disk_space_insufficient"):
            sys.exit("Download incomplete. Check the published release, free disk space and outbound HTTPS. " + RETRY)
        sys.exit(UNTRUSTED)


def verify(inbox, shipment, receiver):
    print("Checking the download, image and setup program.", flush=True)
    for path in inbox.iterdir():
        path.chmod(0o600)
    result = subprocess.run([*PYTHON, checked(inbox / RECEIVER, receiver), "verify", inbox, shipment],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    require(result.returncode == 0, UNTRUSTED)


def prepare(inbox, commit, work, setup):
    body = json.loads((inbox / "bootstrap-body.json").read_bytes())
    files = body["files"]
    require(body["sourceHead"] == commit and body["root"] == "/srv/pirate/releases/" + commit[:8]
            and files.get(LINUX + SETUP) == setup, UNTRUSTED)
    require(files.get("service-interface.json") == hashlib.sha256(SERVICE).hexdigest(),
            "This release requires a different shared service. Check the repository README.")
    parts = work / "web2-host-setup"
    parts.mkdir()
    # Only materialize verified Python files, never tar paths or attributes.
    with tarfile.open(inbox / "release-primary.tar", "r:") as archive:
        for name, pin in files.items():
            if name == LINUX + SETUP or re.fullmatch(LINUX + r"web2-host-setup/[a-z0-9_-]+\.py", name):
                data = archive.extractfile("release/" + name).read()
                require(hashlib.sha256(data).hexdigest() == pin, UNTRUSTED)
                with (work / name.removeprefix(LINUX)).open("xb") as output:
                    output.write(data)
    require(any(parts.iterdir()), UNTRUSTED)
    return checked(work / SETUP, setup)


def unique(pairs):
    if len(dict(pairs)) != len(pairs):
        raise ValueError("duplicate field")
    return dict(pairs)


def readiness(service, commit):
    # Proposed public check. Never follow a redirect to another deployment.
    print("Checking shared service availability.", flush=True)
    data = fetch(service, 4096)
    if not data:
        return False
    try:
        reply = json.loads(data, object_pairs_hook=unique)
    except (ValueError, RecursionError):
        return False
    return (isinstance(reply, dict) and reply.get("ready") is True and type(reply.get("chainId")) is int
            and reply == dict(ready=True, chainId=6343, sourceHead=commit,
                              serviceInterfaceSha256=hashlib.sha256(SERVICE).hexdigest()))


def launcher(program, action, inbox, pin, service, *args):
    result = subprocess.run([*PYTHON, program, action, inbox, pin, service, *args],
                            stdin=subprocess.DEVNULL, capture_output=True, timeout=120)
    if result.returncode:
        try:
            row = json.loads(result.stderr, object_pairs_hook=unique)
        except ValueError:
            row = None
        if isinstance(row, dict):
            if row.get("error") == "setup_port_in_use":
                sys.exit(PRIVATE_PORT)
            if row.get("error") == "port_not_held_by_site":
                sys.exit(PORTS)
            if row.get("error") == "pending_operation_conflict":
                sys.exit("Check the pending operation in the existing setup. Do not sign or pay again.")
    return result


def status(program, inbox, pin, service):
    # Only the verified launcher can associate the kernel socket owners with
    # a protected host journal. A complete inbox proves no such association.
    result = launcher(program, "--private-setup-status", inbox, pin, service)
    require(result.returncode == 0 and len(result.stdout) <= 4096, OWNERSHIP)
    try:
        row = json.loads(result.stdout, object_pairs_hook=unique)
    except ValueError:
        sys.exit(OWNERSHIP)
    actual = public_listeners()
    if row == {"state": "new"}:
        require(not actual, PORTS)
        return None
    require(isinstance(row, dict) and set(row) == {"state", "uid", "installationId", "shipmentSha256", "listeners"}
            and row["state"] == "resume" and type(row["uid"]) is int and row["uid"] == os.getuid()
            and row["shipmentSha256"] == pin and isinstance(row["installationId"], str)
            and re.fullmatch("[a-z0-9][a-z0-9_-]{0,199}", row["installationId"]), OWNERSHIP)
    records = row["listeners"]
    require(isinstance(records, list) and all(isinstance(item, dict) and set(item) == {"port", "inode"}
            and type(item["port"]) is int and type(item["inode"]) is int and item["inode"] > 0
            for item in records), OWNERSHIP)
    require(sorted((item["port"], item["inode"]) for item in records) == actual, OWNERSHIP)
    return row["installationId"]


def handoff(program, inbox, pin, service, mode):
    result = launcher(program, "--private-setup", inbox, pin, service, *mode)
    wait = "Private setup did not open. Check that the release supports self-service setup. " + RETRY
    match = re.fullmatch(rb"http://localhost:([1-9][0-9]{3,4})/#[A-Za-z0-9_-]{43}\n", result.stdout)
    require(result.returncode == 0 and match, wait)
    port = int(match[1])
    require(port == 8789 and [addr for addr, p, _ in listeners() if p == port] == ["0100007F"], PRIVATE_PORT)
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.request("GET", "/", headers={"Host": f"localhost:{port}"})
        status = connection.getresponse().status
        require(status != 403, "This page needs a fresh pairing link. Repeat the command in this SSH session.")
        require(status == 200, wait)
    finally:
        connection.close()
    return result.stdout.decode("ascii").strip()


def keep_reopen(root, args, installation):
    # Same trust boundary as the installing login. Neither file runs as root.
    # Save only the checked bootstrap, public pins and the stable setup ID.
    script = Path(__file__).read_bytes()
    digest = hashlib.sha256(script).hexdigest()
    command = ("#!/bin/sh\nset -eu\ncd \"$HOME/.pirate-install\"\n"
               f"printf '%s\\n' '{digest}  bootstrap.py' | /usr/bin/sha256sum --check --strict --status -\n"
               + "exec " + shlex.join([*PYTHON, "bootstrap.py", *args, "--reopen", installation]) + "\n")
    for name, data in (("bootstrap.py", script), ("open", command.encode())):
        temporary = root / ("." + name + ".tmp")
        temporary.unlink(missing_ok=True)
        with temporary.open("xb") as output:
            output.write(data)
            output.flush()
            os.fchmod(output.fileno(), 0o500)
            os.fsync(output.fileno())
        os.replace(temporary, root / name)


def main(base, service, shipment, downloader, receiver, setup, *options):
    os.umask(0o077)
    commit = base.rsplit("release-", 1)[-1]
    require(all(re.fullmatch(r"https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._/-]*)?", url)
                for url in (base, service)), UNTRUSTED)
    require(re.fullmatch("[0-9a-f]{40}", commit) and all(re.fullmatch("[0-9a-f]{64}", pin)
            for pin in (shipment, downloader, receiver, setup)), UNTRUSTED)
    require(re.fullmatch(r"https://[A-Za-z0-9.-]+(:[0-9]+)?/install/v1/" + commit, service), UNTRUSTED)
    require(not options or len(options) == 2 and options[0] == "--reopen", UNTRUSTED)
    host()
    synced = clock_ready()
    require(options or synced, "Synchronize the system clock and set the hardware clock to UTC. " + RETRY)
    root = Path.home() / ".pirate-install"
    try:
        tty = open("/dev/tty", "w")
    except OSError:
        sys.exit("Use an interactive SSH terminal to receive the private link.")
    with tty, ExitStack() as stack:
        private(root)
        lock = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
        stack.callback(os.close, lock)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit("Setup is already running. Wait for the other terminal.")
        inbox = cache(root, shipment)
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            if not inbox.exists() or {file.name for file in inbox.iterdir()} != FILES:
                require(not options, UNTRUSTED)
                require(not public_listeners(), PORTS)
                free_setup_port()
                # The downloader checks exact remaining bytes. Host setup
                # accounts for its own mounts and any work already completed.
                require(shutil.disk_usage(root).free >= 2 * 1024**3,
                        "Leave at least 2 GiB free in addition to the download. " + RETRY)
                require(readiness(service, commit), UNAVAILABLE)
                private(inbox)
                download(base, commit, inbox, work, shipment, downloader)
            verify(inbox, shipment, receiver)
            program = prepare(inbox, commit, work, setup)
            installation = status(program, inbox, shipment, service)
            if options:
                require(installation == options[1], OWNERSHIP)
            if installation is None:
                free_setup_port()
            ready = synced and readiness(service, commit)
            # Recheck host evidence after the network wait. The launcher must
            # also enforce the selected mode under its own lock at handoff.
            require(status(program, inbox, shipment, service) == installation, OWNERSHIP)
            if installation is None:
                require(ready, UNAVAILABLE)
                mode = ()
            elif ready:
                mode = ("--resume", installation)
            else:
                reason = "Shared service unavailable." if synced else "Waiting for the system clock."
                print(reason + " You can inspect existing progress only.", flush=True)
                mode = ("--inspect", installation)
            link = handoff(program, inbox, shipment, service, mode)
            current = status(program, inbox, shipment, service)
            require(current and (installation is None or installation == current), OWNERSHIP)
            if not options:
                keep_reopen(root, (base, service, shipment, downloader, receiver, setup), current)
            print("Keep this SSH login open. Open this private link on the same computer.", file=tty)
            print(link, file=tty)
            print("If SSH disconnects, log in with the same forward and reload the same browser tab.", file=tty)
            print("For a new browser or after a restart, run ~/.pirate-install/open from the original SSH login.", file=tty)


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except (KeyboardInterrupt, OSError, subprocess.SubprocessError, http.client.HTTPException, tarfile.TarError,
            ValueError, KeyError, TypeError, IndexError):
        sys.exit("Setup stopped. Check your SSH terminal, system clock, disk and network. " + RETRY)
