"""Install the two programs of private Live beside a Handshake primary.

The reader runs from the release as the service account. The author has its own
account and a copy that belongs to root, because the site's account must not be
able to change it or to read its right. The copy holds only the files it loads.
Each socket starts its program when the site connects, and takes one connection.
Setup therefore asks the author only once, before the site runs: whether it is
isolated, has its right and knows the writer. A bind needs the records that the
Wizard's Apply signs later, and the reader refuses to start without them. Setup
can try neither, and says so.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import stat

from web2_host_setup_base import ID, MIB, require, settle
from web2_host_setup_record import Record

AUTHOR, READER = "private-author.json", "private-live.json"
NODE = "toolchain/node"
# The unit names, the staged file with both units, and the account in the service.
UNITS = (("pirate-live", "private-live-units.json", ID), ("pirate-live-author", "private-author-units.json", 986))
SYSTEMCTL = "/usr/bin/systemctl"
CHANGED = "private_live_installation_changed"
# What makes the namespace in both units. The rest depends on paths that come later.
LIMITS = ("CapabilityBoundingSet=", "NoNewPrivileges=", "ProtectHome=", "ProtectSystem=", "RestrictAddressFamilies=", "RestrictNamespaces=")
ISOLATED = """
import os, sys
own = dict(row.split(":", 1) for row in open("/proc/self/status"))
sys.exit(not (os.getpid() == 1 and [name for name in os.listdir("/proc") if name.isdigit()] == ["1"]
    and os.getresuid() == os.getresgid() == (int(sys.argv[1]),) * 3 and not os.getgroups() and own["NoNewPrivs"].strip() == "1"
    and not any(int(own[name], 16) for name in ("CapEff", "CapPrm", "CapBnd", "CapAmb"))))
"""
# The service account can change this folder, so root never writes into it.
KEEP = """
import os, sys
path = sys.argv[1]
with open(path + ".new", "wb") as f:
    f.write(sys.stdin.buffer.read())
    f.flush()
    os.fsync(f.fileno())
os.replace(path + ".new", path)
"""


def content(path, owner, mode=None):
    """The bytes of one plain file of this owner, or None."""
    try:
        with open(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC), "rb") as f:
            info = os.fstat(f.fileno())
            if stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == owner and mode in (None, stat.S_IMODE(info.st_mode)):
                return f.read()
    except OSError:
        pass
    return None


def ask_author(path):
    """One question in the author's own frames. None without a complete answer."""
    question = json.dumps({"id": 1, "nonce": "", "command": "check", "args": None}, separators=(",", ":")).encode()
    try:
        with socket.socket(socket.AF_UNIX) as s:
            s.settimeout(60)
            s.connect(path)
            s.sendall(len(question).to_bytes(4, "big") + question)
            with s.makefile("rb") as answer:
                size = int.from_bytes(answer.read(4), "big")
                return json.loads(answer.read(size))["result"] if 0 < size <= 4096 else None
    except (OSError, ValueError, KeyError, TypeError):
        return None


class PrivateLiveSteps(Record):
    def private_live(self):
        """Each step can stop anywhere and run again."""
        self.step("author_program", self.author_program)
        self.step("private_settings", self.private_settings)
        self.step("private_units", self.private_units)
        self.step("private_sockets", self.private_sockets)
        self.step("private_author", self.private_author)

    def private_start(self):
        """Prove before the review that this server can start both units. A socket listens also when it cannot,
        and paid Live can only be chosen now. Only the program behind the reviewed start line is another one."""
        for stem, name, account in UNITS:
            rows = json.loads(self.staged(name))["service"].splitlines()
            line, = (row.removeprefix("ExecStart=!").split(" ") for row in rows if row.startswith("ExecStart="))
            node, = (n for n, word in enumerate(line) if word.endswith("/" + NODE))
            limits = ["--property=" + row for row in rows if row.startswith(LIMITS)]
            status, _ = self.h.root(["/usr/bin/systemd-run", "--wait", "--collect", "--quiet", "--pipe", *limits, *line[:node],
                                     "/usr/bin/python3", "-I", "-B", "-c", ISOLATED, str(account)], allow=range(256))
            require(status == 0, "private_live_unsupported", unit=stem,
                    next="Private Live needs Ubuntu 24.04 on a full virtual machine or a server of its own, not in a container. "
                         "Install on another server.")

    def private_ready(self):
        self.check_program()
        self.check_settings()
        self.check_units()
        self.private_sockets()

    def service_uid(self):
        return self.h.identity().get("user", os.geteuid())

    def staged(self, name):
        """A file with the digest that the journal keeps since before the review, or since the upgrade that renewed it."""
        made = self.done.get("playback_running") or self.done["playback"]
        data = content(Path(made["host"]) / name, self.service_uid())
        require(data is not None and hashlib.sha256(data).hexdigest() == made["files"][name], "private_live_preparation_changed")
        return data

    def author_files(self):
        files = json.loads(self.staged(AUTHOR))["files"]
        require(NODE in files and all(part not in ("", ".", "..") for name in files for part in name.split("/")),
                "private_live_preparation_changed")
        return files

    def author_program(self):
        parent = self.directory(self.h.author_programs, private=False)
        target, new, files = parent / self.id, parent / (self.id + ".new"), self.author_files()
        if os.path.lexists(new):
            shutil.rmtree(new)  # Only this step makes it, and no program runs from it.
        if not os.path.lexists(target):
            for name, pin in files.items():
                (new / name).parent.mkdir(parents=True, exist_ok=True)
                self.copy(name, new / name, pin)
            for folder, _, _ in os.walk(new):
                os.chmod(folder, 0o755)
            settle(new)
            os.rename(new, target)
            settle(parent)
        self.check_program()
        return {"files": len(files)}

    def copy(self, name, target, pin):
        """The service account can change the release, so only these bytes count."""
        digest = hashlib.sha256()
        with open(os.open(self.release / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC), "rb") as source, open(target, "xb") as f:
            require(stat.S_ISREG(os.fstat(source.fileno()).st_mode), "installed_release_changed", file=name)
            while chunk := source.read(MIB):
                digest.update(chunk)
                f.write(chunk)
            os.fchmod(f.fileno(), 0o755 if name == NODE else 0o644)
        require(digest.hexdigest() == pin, "installed_release_changed", file=name)

    def check_program(self):
        """Exactly the listed files. The unit checks the same before each start."""
        root, files, seen = self.h.author_programs / self.id, self.author_files(), set()
        def refuse(error=None):
            require(False, CHANGED, path=str(root))
        for folder, _, names in os.walk(root, onerror=refuse):
            info = os.lstat(folder)
            require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o755, CHANGED, path=folder)
            for path in (Path(folder, name) for name in names):
                name = str(path.relative_to(root))
                data = content(path, os.geteuid(), 0o755 if name == NODE else 0o644)
                require(data is not None and hashlib.sha256(data).hexdigest() == files.get(name), CHANGED, path=str(path))
                seen.add(name)
        require(seen == files.keys(), CHANGED, path=str(root))

    def settings(self):
        return self.h.author_etc / self.id / AUTHOR, self.state / "private-playback" / READER

    def private_settings(self):
        author, reader = self.settings()
        self.directory(author.parent, private=False)
        self.write(author, self.staged(AUTHOR), 0o644)
        self.h.run(["/usr/bin/python3", "-I", "-B", "-c", KEEP, str(reader)], user=True, feed=self.staged(READER))
        for path in (author, reader):
            settle(path.parent)
        self.check_settings()
        return True

    def check_settings(self):
        author, reader = self.settings()
        for path, name, owner, mode in ((author, AUTHOR, os.geteuid(), 0o644), (reader, READER, self.service_uid(), 0o600)):
            require(content(path, owner, mode) == self.staged(name), CHANGED, path=str(path))

    def unit_files(self):
        """Name, bytes, and a name that systemd can show. A template needs an instance."""
        for stem, name, account in UNITS:
            pair = json.loads(self.staged(name))
            users = [row for row in pair["service"].splitlines() if row.startswith("User=")]
            require(users == [f"User={account}"], "emitted_unit_user_invalid")
            yield stem + ".socket", pair["socket"].encode(), stem + ".socket"
            yield stem + "@.service", pair["service"].encode(), stem + "@setup.service"

    def private_units(self):
        for name, data, _ in self.unit_files():
            target = self.h.system / name
            require(not os.path.lexists(target) or content(target, os.geteuid()) == data, "unit_name_in_use", unit=name)
            self.write(target, data, 0o644)
        self.h.root([SYSTEMCTL, "daemon-reload"])
        settle(self.h.system)
        self.check_units()
        return True

    def check_units(self):
        for name, data, shown in self.unit_files():
            target = self.h.system / name
            require(content(target, os.geteuid(), 0o644) == data, CHANGED, path=str(target))
            text = self.h.root([SYSTEMCTL, "show", "--property=FragmentPath,NeedDaemonReload,DropInPaths", shown])[1]
            seen = dict(row.split("=", 1) for row in text.splitlines() if "=" in row)
            require(seen == {"FragmentPath": str(target), "NeedDaemonReload": "no", "DropInPaths": ""}, CHANGED, path=str(target))

    def listens(self, data):
        path, = (row.partition("=")[2] for row in data.decode().splitlines() if row.startswith("ListenStream="))
        return path

    def private_author(self):
        """A listening socket says nothing about the program behind it."""
        name = "pirate-live-author.socket"
        path, = (self.listens(data) for unit, data, _ in self.unit_files() if unit == name)
        require(ask_author(path) == "installed", "private_live_author_refused", unit=name,
                next="Run systemctl status pirate-writer-proxy.service. The author needs that writer. Once it runs, run setup again. If setup still "
                     "stops here, no Live can work with this installation. Paid Live is a fixed choice by now, so begin again on a new or "
                     "emptied server. journalctl -u 'pirate-live-author@*' shows whether the author started.")
        print(json.dumps({"status": "private_live_author_checked", "notTried": ["bind", "reader", "upload"],
                          "next": "These need the records of the Apply. Run one test Live with a spending limit before anybody sells one."}), flush=True)
        return True

    def private_sockets(self):
        """Both listen, now and after every start of the server. Both commands can be repeated."""
        rows = [(name, data) for name, data, _ in self.unit_files() if name.endswith(".socket")]
        names = [name for name, _ in rows]
        if not all(os.path.lexists(self.h.system / "sockets.target.wants" / name) for name in names):
            self.h.root([SYSTEMCTL, "add-wants", "sockets.target", *names])
        self.h.root([SYSTEMCTL, "start", *names])
        for name, data in rows:
            path = self.listens(data)
            try:
                info = os.lstat(path)
                ready = stat.S_ISSOCK(info.st_mode) and info.st_uid == self.service_uid() and stat.S_IMODE(info.st_mode) == 0o600
            except FileNotFoundError:
                ready = False
            require(ready and self.active(name), "private_live_socket_not_ready", unit=name,
                    next=f"Run systemctl restart {name}, then run setup again.")
        return True
