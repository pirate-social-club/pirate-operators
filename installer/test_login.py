"""No sockets, account changes, or elevated processes.

Exercise the rendered block with a simulated login and local release bytes.
Cover cancellation, partial creation, changed identity or ownership, an
unsuccessful privilege drop, lost SSH, repeated setup and offline reconnect.
"""
import os
from pathlib import Path
import pty
import select
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import render
from fixture import HEAD, HOST, LAUNCH, RECEIVER, SERVICE, digest, encode, shipment

# Host calls are simulated in the pasted login code only. The shell, bootstrap,
# receiver, launcher and cached return run as the actual unprivileged test user.
MACHINE = """
import os, sys, pwd, grp, subprocess, types, pathlib, platform
base = pathlib.Path(os.environ["LAB"])
actual = os.getuid()
assert actual and os.getgid()
mode = os.environ["CASE"]
def event(text):
    with (base / "events").open("a") as log:
        print(text, file=log)
platform.freedesktop_os_release = lambda: dict(ID="ubuntu", VERSION_ID="24.04")
if mode != "regular":
    os.geteuid = os.getuid = lambda: 0
    os.getgid = os.getegid = lambda: 0
home = base / "home/pirate-setup"
account = base / "account"
def lookup(name):
    if not account.exists():
        raise KeyError(name)
    return pwd.struct_passwd(("pirate-setup", "x", actual + (mode == "changed"), os.stat(base).st_gid,
                              "", str(home), "/usr/sbin/nologin"))
pwd.getpwnam = pwd.getpwuid = lookup
def group(name):
    if not account.exists():
        raise KeyError(name)
    return grp.struct_group(("pirate-setup", "x", os.stat(base).st_gid, []))
grp.getgrnam = grp.getgrgid = group
os.getgrouplist = lambda name, gid: [gid, 27] if mode == "extra" else [gid]
real_stat = pathlib.Path.lstat
def facts(path):
    s = real_stat(path)
    info = {k: getattr(s, k) for k in dir(s) if k.startswith("st_")}
    if path == home:
        if mode == "foreign":
            info["st_uid"] += 1
    else:
        info["st_uid"] = 0
        info["st_gid"] = 0
    return types.SimpleNamespace(**info)
pathlib.Path.lstat = facts
def status(cmd, **kwargs):
    assert cmd == ["/usr/bin/passwd", "-S", "pirate-setup"]
    return "pirate-setup " + ("P" if mode == "unlocked" else "L") + " ignored"
subprocess.check_output = status
def create(cmd, **kwargs):
    assert cmd[0] == "/usr/sbin/useradd" and cmd[-1] == "pirate-setup"
    event("create")
    account.touch(exist_ok=False)
    if mode == "interrupted":
        raise subprocess.CalledProcessError(1, cmd)
    home.mkdir(mode=0o700)
    (home / "link").write_text("http://localhost:8789/#" + "x"*43)
subprocess.run = create
execute = os.execve
def enter(file, args, env):
    if mode == "regular":
        assert file == "/bin/sh"
        return execute(file, args, env)
    assert file == "/usr/sbin/runuser" and args[1:5] == ["--pty", "-u", "pirate-setup", "--"]
    assert "LEAK" not in env
    event("switch")
    if mode == "failed":
        sys.exit(1)
    shell = args.index("/bin/sh")
    assert "--no-new-privs" in args[:shell]
    clean = dict(arg.split("=", 1) for arg in args[5:shell] if "=" in arg)
    assert clean["HOME"] == str(home)
    clean.update(PATH=os.environ["PATH"], LAB=str(base), TMPDIR=str(base))
    if mode == "wrong_user":
        clean["WRONG"] = "1"
    if mode == "lost":
        clean["STOP"] = "yes"
    execute("/bin/sh", args[shell:], clean)
os.execve = enter
"""

TRANSPORT = b"""
import http.client, sys
def offline(event, args):
    if event.startswith('socket.'):
        raise AssertionError(event)
sys.addaudithook(offline)
class Page:
    def __init__(self, host, port, **kw):
        assert (host, port) == ('127.0.0.1', 8789)
    def request(self, method, path, headers):
        assert (method, path, headers) == ('GET', '/', {'Host':'localhost:8789'})
    def getresponse(self):
        return types.SimpleNamespace(status=200)
    def close(self):
        pass
http.client.HTTPConnection = Page
previous = pathlib.Path.read_text
def table(path, *args, **kwargs):
    if str(path) in ('/proc/net/tcp', '/proc/net/tcp6'):
        row = '0: 0100007F:2255 00000000:0000 0A 0 0 0 0 0 10'
        return 'header' + (chr(10) + row if path.name == 'tcp' and (pathlib.Path.home() / 'started').exists() else '')
    return previous(path, *args, **kwargs)
pathlib.Path.read_text = table
spawn = subprocess.Popen
def local(cmd, **kwargs):
    if cmd[0] == '/usr/bin/curl':
        cmd = ['curl', *cmd[1:]]
    return spawn(cmd, **kwargs)
subprocess.Popen = local
"""
CURL = """#!/bin/sh
set -eu
for url do :; done
file=${url##*/}
echo "$file" >> "$LAB/events"
cat "$LAB/assets/$file"
case "$*" in *--write-out*) printf 200;; esac
"""
DOWNLOAD = b"""
from pathlib import Path
import os, sys, shutil
assert os.getuid() and os.getgid()
for item in (Path(os.environ['LAB']) / 'release').iterdir():
    shutil.copyfile(item, Path(sys.argv[-1]) / item.name)
"""


class Login(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.lab = Path(temp.name)
        self.home = self.lab / "home/pirate-setup"
        self.root = self.lab / "root"
        self.events = self.lab / "events"
        self.events.touch()
        for folder in (self.root, self.home.parent, self.lab / "release", self.lab / "assets"):
            folder.mkdir(mode=0o700)
        curl = self.lab / "curl"
        curl.write_text(CURL)
        curl.chmod(0o700)
        identity = self.lab / "id"
        identity.write_text(f"#!/bin/sh\nif test -n \"$WRONG\"; then echo 0; exit; fi\n"
                            f"case $1 in -G) echo {os.getgid()};; *) /usr/bin/id \"$@\";; esac\n")
        identity.chmod(0o700)
        release = shipment(LAUNCH)
        for name, data in release.items():
            (self.lab / "release" / name).write_bytes(data)
        pins = dict(COMMIT=HEAD, SHIPMENT_SHA256=digest(release["shipment.json"]), DOWNLOAD_SHA256=digest(DOWNLOAD),
                    RECEIVER_SHA256=digest(release[RECEIVER]), SETUP_SHA256=digest(LAUNCH))
        bootstrap = HOST + TRANSPORT + (HERE / "bootstrap.py").read_bytes()
        self.ready = self.lab / "assets" / HEAD
        self.ready.write_bytes(encode(dict(ready=True, chainId=6343, sourceHead=HEAD,
                                           serviceInterfaceSha256=digest(SERVICE))))
        (self.lab / "assets/bootstrap.py").write_bytes(bootstrap)
        (self.lab / "assets/release-download.py").write_bytes(DOWNLOAD)
        gate = render.LOGIN.replace('"/root"', repr(str(self.root))).replace('"/home"', repr(str(self.home.parent)))
        with patch.object(render, "LOGIN", MACHINE + gate):
            self.block = render.render(pins, "https://localhost:9876", digest(bootstrap))
        self.link = "http://localhost:8789/#" + "x"*43

    def invoke(self, mode="root", *, approve=True, reopen=False, success=False):
        login = self.home if mode == "regular" else self.root
        if mode == "regular":
            self.home.mkdir(mode=0o700, exist_ok=True)
        if self.home.exists():
            (self.home / "link").write_text(self.link)
        env = dict(PATH=str(self.lab)+":/usr/bin:/bin", HOME=str(login), LAB=str(self.lab),
                   CASE=mode, LEAK="no", TMPDIR=str(self.lab))
        master, slave = pty.openpty()
        self.addCleanup(os.close, master)
        self.addCleanup(os.close, slave)
        wrapper = "import termios,fcntl,os,sys; fcntl.ioctl(0,termios.TIOCSCTTY,0); os.execl('/bin/sh','sh','-c',sys.argv[1])"
        if mode == "no_tty":
            wrapper = "import os,sys; os.execl('/bin/sh','sh','-c',sys.argv[1])"
        cmd = "~/.pirate-install/open" if reopen else self.block
        os.write(master, b"yes\n" if approve else b"no\n")
        result = subprocess.run([sys.executable, "-IB", "-c", wrapper, cmd], cwd=login, stdin=slave,
                                start_new_session=True, env=env, capture_output=True, timeout=10)
        logs = (result.stdout + result.stderr).decode()
        terminal = ""
        while select.select([master], [], [], 0)[0]:
            terminal += os.read(master, 16384).decode()
        self.assertNotIn("localhost:8789/#", logs)
        self.assertEqual(result.returncode == 0, success, terminal + logs)
        self.assertEqual("localhost:8789/#" in terminal, success, terminal + logs)
        return terminal + logs

    def test_noninteractive(self):
        self.assertIn("interactive", self.invoke("no_tty"))
        self.assertEqual(self.events.read_text(), "")

    def test_tampered_bootstrap(self):
        (self.lab / "assets/bootstrap.py").write_text("open('executed', 'w').close()")
        self.invoke()
        self.assertFalse((self.home / "executed").exists())
        self.assertEqual(self.events.read_text().splitlines(), ["create", "switch", "bootstrap.py"])

    def test_reopen_checks_saved_bootstrap(self):
        self.invoke(success=True)
        self.events.write_text("")
        cached = self.home / ".pirate-install/bootstrap.py"
        cached.chmod(0o600)
        cached.write_text("open('executed', 'w').close()")
        self.invoke(reopen=True)
        self.assertFalse((self.home / "executed").exists())
        self.assertEqual(self.events.read_text(), "switch\n")

    def test_regular(self):
        self.invoke("regular", success=True)
        self.invoke("regular", success=True, reopen=True)
        self.assertEqual(self.events.read_text().splitlines(), ["bootstrap.py", HEAD, "release-download.py", HEAD, HEAD])

    def test_root_repeat_and_return(self):
        self.invoke(success=True)
        self.assertEqual(self.events.read_text().splitlines(),
                         ["create", "switch", "bootstrap.py", HEAD, "release-download.py", HEAD])
        self.events.write_text("")
        self.invoke(success=True)
        self.ready.unlink()
        self.assertIn("inspect", self.invoke(success=True, reopen=True))
        self.assertEqual(self.events.read_text().splitlines(), ["switch", "bootstrap.py", HEAD, "switch", HEAD])
        self.assertEqual((self.home / "mode").read_text().splitlines(), ["new", "--resume", "--inspect"])

    def test_cancel_and_interrupt(self):
        self.assertIn("pirate-setup", self.invoke(approve=False))
        self.assertEqual(self.events.read_text(), "")
        self.invoke("interrupted")
        self.invoke()
        self.assertEqual(self.events.read_text(), "create\n")

    def test_failed_switch(self):
        self.invoke("failed")
        self.assertEqual(self.events.read_text(), "create\nswitch\n")
        self.invoke(success=True)
        self.assertEqual(self.events.read_text().count("create"), 1)

    def test_switch_to_wrong_user(self):
        self.invoke("wrong_user")
        self.assertEqual(self.events.read_text(), "create\nswitch\n")

    def test_incomplete_opener(self):
        self.invoke("failed")
        opener = self.root / ".pirate-install/open"
        opener.chmod(0o600)
        opener.write_text("incomplete")
        self.invoke()
        self.assertEqual(self.events.read_text(), "create\nswitch\n")

    def test_disconnect_before_link(self):
        self.invoke("lost")
        self.assertTrue((self.home / "journal").exists())
        self.events.write_text("")
        self.invoke(reopen=True)
        self.invoke(success=True)
        self.assertEqual(self.events.read_text().splitlines(), ["switch", "switch", "bootstrap.py", HEAD])
        self.assertEqual((self.home / "mode").read_text().splitlines(), ["new", "--resume"])

    def test_replaced_home(self):
        self.invoke(success=True)
        self.events.write_text("")
        self.home.rename(self.home.with_name("old"))
        self.home.mkdir(mode=0o700)
        self.invoke()
        self.invoke(reopen=True)
        self.assertEqual(self.events.read_text(), "")

    def test_occupied_home(self):
        self.home.symlink_to(self.root)
        self.invoke()
        self.assertEqual(self.events.read_text(), "")

    def test_changed_account(self):
        self.invoke(success=True)
        self.events.write_text("")
        for mode in ("changed", "foreign", "extra", "unlocked"):
            with self.subTest(mode=mode):
                self.invoke(mode)
                self.invoke(mode, reopen=True)
        self.invoke(approve=False, reopen=True)
        self.assertEqual(self.events.read_text(), "")


if __name__ == "__main__":
    unittest.main(verbosity=2)
