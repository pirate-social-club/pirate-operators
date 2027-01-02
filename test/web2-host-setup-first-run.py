"""Run with /usr/bin/python3 -IB as an ordinary user after joining the CLI.

Exercise lost terminals, deleted setup files, bad pins, foreign sockets, stale
host evidence, replay, cross-origin writes and a shared outage. Machine facts
are disposable. The detached launcher, socket descriptors and HTTP are real.
"""
from contextlib import closing
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import tempfile
import time
import unittest

LINUX = Path(__file__).resolve().parents[1] / "deploy/linux"
CLI = "web2-host-setup-cli.py"
SERVICE = "https://service.example/install/v1/" + "a"*40
DRAFT = dict(hostname="community.example", serverIpv4="203.0.113.9", comments=False, features=["telegram"])

# Map one real unprivileged socket to port 80. Simulate root ownership
# only for the fixture journal, and use a disposable systemd membership list.
MACHINE = """
import os, sys, runpy
from pathlib import Path
home = Path.home()
read = Path.read_text
def facts(path, *args, **kwargs):
    if str(path) in ('/proc/net/tcp', '/proc/net/tcp6'):
        rows = read(path).splitlines()
        wanted = int(os.environ['PORT'])
        result = [rows[0]]
        for line in rows[1:]:
            port = int(line.split()[1].split(':')[1], 16)
            if port == first.PORT:
                result.append(line)
            if (home / 'wizard-port').exists() and port == int(read(home / 'wizard-port')):
                result.append(line.replace(':%04X' % port, ':2255', 1))
            if wanted and port == wanted:
                result.append(line.replace(':%04X' % port, ':0050', 1))
        return '\\n'.join(result)
    return read(path, *args, **kwargs)
Path.read_text = facts
# Even with fixture ownership mapped to this uid, the SSH reader cannot
# open the watcher's record, steps or attended session output.
def forbid_private(event, args):
    if event == 'open' and isinstance(args[0], str):
        path = Path(args[0])
        if path.name in ('watcher.json', 'steps.json') or path.parent.name == 'attended':
            raise PermissionError
sys.addaudithook(forbid_private)
cli = runpy.run_path(sys.argv[1])
from web2_host_setup_host import Host
import web2_host_setup_first_run as first
Host.setup = home / 'host'
Host.library = home / 'lib'
first.GROUPS = home / 'groups'
first.ROOT_UID = os.getuid()
first.PORT = int(os.environ['PRIVATE_PORT'])
first.LIFETIME = int(os.environ["LIFETIME"])
sys.exit(cli['main'](sys.argv[2:], Host()))
"""


def digest(data):
    return hashlib.sha256(data).hexdigest()


class PrivateSetup(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.inbox = self.home / "shipment"
        self.inbox.mkdir(mode=0o700)
        self.public = socket.socket()
        self.addCleanup(self.public.close)
        self.public.bind(("127.0.0.1", 0))
        self.public.listen()
        self.busy = False
        self.lifetime = 120
        with socket.socket() as reserved:
            reserved.bind(("127.0.0.1", 0))
            self.private_port = reserved.getsockname()[1]
        body = dict(sourceHead="a"*40, files={"source/deploy/linux/"+CLI: digest((LINUX / CLI).read_bytes())})
        data = json.dumps(body).encode()
        (self.inbox / "bootstrap-body.json").write_bytes(data)
        files = {name: dict(size=0, sha256=digest(b"")) for name in (
            "image.tar", "release-primary.tar", "release-build-manifest.json", "web2-release-shipment-cli.py")}
        files["bootstrap-body.json"] = dict(size=len(data), sha256=digest(data))
        index = json.dumps(dict(schema="pirate.web2-release-shipment/1", files=files)).encode()
        (self.inbox / "shipment.json").write_bytes(index)
        self.pin = digest(index)

    def invoke(self, *mode, status=False, fail=False, pin=None, service=SERVICE):
        with tempfile.TemporaryDirectory() as work:
            program = Path(work) / CLI
            shutil.copyfile(LINUX / CLI, program)
            shutil.copytree(LINUX / "web2-host-setup", Path(work) / "web2-host-setup")
            action = "--private-setup-status" if status else "--private-setup"
            result = subprocess.run(["/usr/bin/python3", "-IB", "-c", MACHINE, program, action,
                                     self.inbox, pin or self.pin, service, *mode],
                                    env=dict(HOME=str(self.home), LIFETIME=str(self.lifetime), PRIVATE_PORT=str(self.private_port),
                                             PORT=str(self.public.getsockname()[1] if self.busy else 0)),
                                    capture_output=True, timeout=15)
        if fail:
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(result.stdout)
            self.assertEqual(set(json.loads(result.stderr)), {"error"})
            return json.loads(result.stderr)["error"]
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(result.stderr)
        if status:
            return json.loads(result.stdout)
        match = re.fullmatch(rb"http://localhost:(\d+)/#([A-Za-z0-9_-]{43})\n", result.stdout)
        self.assertIsNotNone(match)
        self.port, self.code = int(match[1]), match[2].decode()
        self.host = "localhost:" + str(self.port)
        self.assertEqual(self.port, self.private_port)

    def request(self, path="/", body=None, expected=200, **headers):
        with closing(http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)) as connection:
            fields = {"Host": self.host, "Origin": "http://"+self.host, "Content-Type": "application/json", **headers}
            connection.request("GET" if body is None else "POST", path, None if body is None else json.dumps(body), fields)
            reply = connection.getresponse()
            self.assertEqual(reply.status, expected)
            self.assertEqual(reply.getheader("Cache-Control"), "no-store")
            data = reply.read()
            self.assertFalse(self.code.encode() in data)
            return json.loads(data) if reply.status == 200 and body is not None else data

    def pair(self):
        result = self.request("/pair", dict(code=self.code))
        self.token = result["token"]
        return result

    def save(self, draft, expected=200, **headers):
        return self.request("/draft", draft, expected, Authorization="Bearer "+self.token, **headers)

    def test_reconnect(self):
        self.assertEqual(self.invoke(status=True), {"state": "new"})
        self.assertEqual(set(self.home.iterdir()), {self.inbox})
        self.invoke(status=True, pin="0"*64, fail=True)
        self.invoke("--resume", "absent", fail=True)
        self.invoke("--inspect", "absent", fail=True)
        self.invoke()
        page = self.request()
        self.assertIn(b"Community setup", page)
        self.assertIn(b"songs-only", page)
        self.assertIn(b'value="telegram"', page)
        for unsupported in (b'value="live"', b'value="dance"', b'value="study"', b'value="karaoke"', b'value="rewards"', b'value="yes"'):
            self.assertNotIn(unsupported, page)
        self.request(expected=403, Host="foreign.example")
        self.request("/pair", dict(code=self.code), 403, Origin="null")
        self.request("/pair", dict(code=self.code), 403, **{"Sec-Fetch-Site": "same-site"})
        self.assertIsNone(self.pair()["draft"])
        self.request("/pair", dict(code=self.code), 403)
        self.save(DRAFT, 403, Origin="https://foreign.example")
        self.save(dict(DRAFT, command="unexpected"), 400)
        self.save(dict(DRAFT, hostname="bad/path"), 400)
        self.save(dict(DRAFT, features=["karaoke"]), 400)
        self.save(dict(DRAFT, features=["live"]), 400)
        self.save(dict(DRAFT, features=["dance"]), 400)
        self.save(dict(DRAFT, comments=True), 400)
        self.save(dict(DRAFT, features=[]))
        self.assertEqual(self.save(DRAFT)["draft"], DRAFT)
        row = self.invoke(status=True)
        identity = row["installationId"]
        self.assertEqual(row, dict(state="resume", installationId=identity, uid=os.getuid(),
                                   shipmentSha256=self.pin, listeners=[]))
        self.invoke(fail=True)
        self.invoke("--resume", "wrong", fail=True)
        self.invoke(status=True, fail=True, service=SERVICE.replace("service", "other"))
        for file in self.home.rglob("*"):
            if file.is_file():
                self.assertFalse(self.code.encode() in file.read_bytes() or self.token.encode() in file.read_bytes())
        old, token = self.code, self.token
        self.invoke("--inspect", identity)
        self.assertTrue(self.code != old)
        self.assertEqual(self.request("/session", {}, Authorization="Bearer "+token)["draft"], DRAFT)
        self.request("/pair", dict(code=old), 403)
        result = self.pair()
        self.assertTrue(result["readOnly"])
        self.assertEqual(result["draft"], DRAFT)
        self.save(DRAFT, 403)
        self.invoke("--resume", identity)
        self.request("/draft", DRAFT, 403, Authorization="Bearer "+token)
        self.assertEqual(self.pair()["draft"], DRAFT)
        self.save(DRAFT)
        # Never silently strip features from a previously saved draft on disk.
        draft_path = self.home / ".pirate-private-setup/draft.json"
        saved_row = json.loads(draft_path.read_bytes())
        legacy_draft = dict(DRAFT, comments=True, features=["live"])
        draft_path.write_text(json.dumps(dict(saved_row, draft=legacy_draft)))
        self.assertEqual(self.request("/session", {}, Authorization="Bearer " + self.token)["draft"], legacy_draft)
        draft_path.write_text(json.dumps(saved_row))

    def test_expiry(self):
        self.lifetime = 20
        self.invoke()
        self.pair()
        self.save(DRAFT)
        time.sleep(20.2)
        self.lifetime = 120
        identity = self.invoke(status=True)["installationId"]
        with self.assertRaises(OSError):
            self.request()
        self.invoke("--resume", identity)
        self.assertEqual(self.pair()["draft"], DRAFT)

    def test_private_port_conflict(self):
        self.private_port = self.public.getsockname()[1]
        self.assertEqual(self.invoke(fail=True), "private_setup_port_busy")
        self.assertEqual(self.invoke(status=True), {"state": "new"})

    def test_ownership(self):
        self.busy = True
        self.invoke(status=True, fail=True)
        self.invoke(fail=True)
        self.busy = False
        self.invoke()
        self.pair()
        self.save(DRAFT)
        identity = self.invoke(status=True)["installationId"]
        self.busy = True
        self.invoke(status=True, fail=True)
        self.invoke("--inspect", identity, fail=True)
        site = self.home / "host/community-example"
        site.parent.mkdir(mode=0o755)
        site.mkdir(mode=0o755)
        journal = site / "private-setup.json"
        attestation = dict(installationId=identity, uid=os.getuid(), shipmentSha256=self.pin,
                           service=SERVICE, draft=DRAFT, unit="pirate-web2-attended.service", stage="pending")
        journal.write_text(json.dumps(attestation))
        journal.chmod(0o644)
        members = self.home / "groups" / attestation["unit"] / "cgroup.procs"
        members.parent.mkdir(parents=True)
        members.write_text("")
        self.invoke("--resume", identity, fail=True)
        members.write_text(str(os.getpid()))
        self.assertEqual(self.invoke(status=True)["listeners"], [dict(port=80, inode=os.fstat(self.public.fileno()).st_ino)])
        self.invoke("--resume", identity)
        self.assertEqual(self.pair()["stage"], "pending")
        self.save(DRAFT, 403)
        journal.write_text(json.dumps(dict(attestation, uid=os.getuid()+1)))
        self.invoke("--inspect", identity, fail=True)
        journal.write_text(json.dumps(dict(attestation, shipmentSha256="0"*64)))
        self.invoke(status=True, fail=True)


if __name__ == "__main__":
    unittest.main()
