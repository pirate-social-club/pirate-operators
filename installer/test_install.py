"""Run the rendered README command as a normal user. No off-machine traffic.

Check broken trust at every executable, missing bytes, an occupied or unsuitable
host, stale service readiness, interrupted setup, and a private repeat handoff.
"""
import http.server
import json
import os
from pathlib import Path
import pty
import re
import select
import ssl
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.request

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from fixture import HOST, LAUNCH, HEAD, LINUX, RECEIVER, SERVICE, digest, encode, shipment
from render import render


class Web(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.server.asked.append(self.path)
        data = self.server.assets.get(self.path)
        if callable(data):
            data = data()
        if isinstance(data, list):
            data = data.pop(0)
        if data is None:
            return self.send_error(404)
        if data == 403:
            return self.send_error(403)
        self.send_response(200)
        if isinstance(data, tuple):
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            for block in data:
                self.wfile.write(b"%x" % len(block) + b"\r\n" + block + b"\r\n")
            self.wfile.write(b"0\r\n\r\n")
            return
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def serve(test, tls):
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0 if tls else 8789), Web)
    server.assets, server.asked = {}, []
    if tls:
        server.socket = tls.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever, args=(0.03,), daemon=True).start()
    test.addCleanup(server.server_close)
    test.addCleanup(server.shutdown)
    return server


class Install(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.cert = self.home / "cert"
        key = self.home / "key"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
                        "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost",
                        "-keyout", key, "-out", self.cert], check=True, stderr=subprocess.DEVNULL)
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(self.cert, key)
        self.server = serve(self, tls)
        self.origin = f"https://localhost:{self.server.server_port}"
        self.release = "/releases/download/release-" + HEAD + "/"
        self.browser = serve(self, None)
        self.browser.assets["/"] = lambda: 403 if (self.home / "paired").exists() else b"Name your community"
        self.local = f"http://localhost:{self.browser.server_port}/"
        (self.home / "link").write_text(self.local + "#" + "x"*43)
        self.started = self.home / "started"
        self.journal = self.home / "journal"
        self.ready = "/install/v1/" + HEAD
        self.offer()

    def offer(self, **options):
        self.assets = self.server.assets
        self.assets.clear()
        self.assets[self.ready] = encode(dict(ready=True, chainId=6343, sourceHead=HEAD,
                                             serviceInterfaceSha256=digest(SERVICE)))
        bootstrap = HOST + (HERE / "bootstrap.py").read_bytes()
        self.raw = "/" + HEAD + "/installer/bootstrap.py"
        self.assets[self.raw] = bootstrap
        self.bootstrap_pin = digest(bootstrap)
        program = (LINUX / "web2-upgrade-host/download.py").read_bytes()
        origin = b"https://github.com/pirate-social-club/pirate-operators"
        self.assertIn(origin, program)
        program = program.replace(origin, self.origin.encode())
        files = shipment(LAUNCH, **options)
        files["release-download.py"] = program
        for name, data in files.items():
            self.assets[self.release + name] = data
        self.pins = dict(COMMIT=HEAD, SHIPMENT_SHA256=digest(files["shipment.json"]), DOWNLOAD_SHA256=digest(program),
                         RECEIVER_SHA256=digest(files[RECEIVER]), SETUP_SHA256=digest(LAUNCH))

    def invoke(self, success=False, reopen=False, **options):
        block = render(self.pins, self.origin, self.bootstrap_pin, self.origin, self.origin)
        if reopen:
            block = "~/.pirate-install/open"
        env = dict(PATH="/usr/bin:/bin", HOME=str(self.home), TMPDIR=str(self.home),
                   SSL_CERT_FILE=str(self.cert), CURL_CA_BUNDLE=str(self.cert),
                   SSH_CONNECTION="192.0.2.2 2345 192.0.2.1 22")
        env.update(options)
        master, slave = pty.openpty()
        self.addCleanup(os.close, master)
        self.addCleanup(os.close, slave)
        # Give the command a real private terminal, separate from captured logs.
        wrapper = "import termios,fcntl,os,sys; fcntl.ioctl(0,termios.TIOCSCTTY,0); os.execl('/bin/sh','sh','-c',sys.argv[1])"
        if options.get("NO_TTY"):
            wrapper = "import os,sys; os.execl('/bin/sh','sh','-c',sys.argv[1])"
        run = subprocess.run([sys.executable, "-IB", "-c", wrapper, block], env=env, cwd=self.home, stdin=slave,
                             start_new_session=True, capture_output=True, timeout=20)
        logs = (run.stdout + run.stderr).decode()
        self.assertNotIn("private-diagnostic", logs)
        self.assertNotIn("x"*43, logs)
        self.assertNotIn("z"*43, logs)
        self.assertEqual(run.returncode == 0, success, logs)
        if success:
            self.assertTrue(select.select([master], [], [], 1)[0])
            text = os.read(master, 4096).decode()
            self.assertNotIn("ssh ", text)
            self.assertNotIn("second terminal", text)
            self.assertIn("http://localhost:8789/#", text)
            link = re.search(r"http://localhost:\S+", text)[0]
            self.assertEqual(link, (self.home / "link").read_text())
            with urllib.request.urlopen(link, timeout=2) as page:
                self.assertEqual(page.read(), b"Name your community")
            self.assertTrue(all(path == "/" for path in self.browser.asked))
        else:
            self.assertFalse(select.select([master], [], [], 0)[0], "No private link on failure")
        return logs

    def test_resume(self):
        self.assertIn("setup", self.invoke(STOP="yes").lower())
        self.assertTrue(self.started.exists())
        self.server.asked.clear()
        self.invoke(success=True)
        self.assertNotIn(self.release + "image.tar", self.server.asked)
        self.assertEqual((self.home / "mode").read_text().splitlines(), ["new", "--resume"])
        self.assertEqual(self.started.read_text().splitlines(), [self.pins["SHIPMENT_SHA256"]]*2)

    def test_network(self):
        self.assertIn("ports 80 and 443", self.invoke(BUSY="80:713"))
        self.assertFalse(self.started.exists())

    def test_own_ports(self):
        self.invoke(success=True)
        self.assertLess(self.server.asked.index(self.ready), self.server.asked.index(self.release+"release-download.py"))
        self.assertEqual(self.server.asked[-1], self.ready)
        self.assertEqual(self.server.asked.count(self.ready), 2)
        journal = json.loads(self.journal.read_text())
        journal["listeners"] = [{"port": 80, "inode": 713}, {"port": 443, "inode": 811}]
        self.journal.write_text(json.dumps(journal))
        self.server.asked.clear()
        self.invoke(success=True, BUSY="443:811 80:713", FREE_GIB="1")
        self.assertEqual(self.server.asked, [self.raw, self.ready])
        self.assertEqual((self.home / "mode").read_text().splitlines(), ["new", "--resume"])

    def test_foreign_or_mismatched(self):
        self.invoke(success=True)
        original = json.loads(self.journal.read_text())
        original["listeners"] = [{"port": 443, "inode": 811}]
        for change, busy in [({}, "443:812"), ({}, "443:811 80:712"), (dict(uid=os.getuid()+1), "443:811"),
                             (dict(shipmentSha256="c"*64), "443:811"), (dict(installationId=""), "443:811")]:
            with self.subTest(change=change, busy=busy):
                self.journal.write_text(json.dumps({**original, **change}))
                self.assertIn("ownership", self.invoke(BUSY=busy))
        self.journal.unlink()
        self.assertIn("ports 80 and 443", self.invoke(BUSY="443:811"))
        self.assertEqual(self.started.read_text().splitlines(), [self.pins["SHIPMENT_SHA256"]])

    def test_switched_installation(self):
        self.invoke(success=True)
        available = self.assets[self.ready]

        def change_owner_record():
            saved = json.loads(self.journal.read_text())
            self.journal.write_text(json.dumps({**saved, "installationId": "site-2"}))
            return available

        self.assets[self.ready] = change_owner_record
        self.assertIn("ownership", self.invoke())
        self.assertEqual((self.home / "mode").read_text().splitlines(), ["new"])

    def test_inspect_pending(self):
        self.invoke(STOP="yes")
        saved = json.loads(self.journal.read_text())
        saved["listeners"] = [{"port": 443, "inode": 811}]
        self.journal.write_text(json.dumps(saved))
        before = self.journal.read_bytes()
        del self.assets[self.ready]
        self.assertIn("inspect", self.invoke(success=True, BUSY="443:811"))
        self.assertEqual(before, self.journal.read_bytes())
        self.assertEqual((self.home / "mode").read_text().splitlines(), ["new", "--inspect"])

    def test_no_capacity(self):
        available = self.assets[self.ready]
        full = encode({**json.loads(available), "ready": False})
        self.assets[self.ready] = full
        self.assertIn("unavailable", self.invoke())
        self.assertEqual(self.server.asked, [self.raw, self.ready])
        self.assets[self.ready] = [available, full]
        self.assertIn("unavailable", self.invoke())
        self.assertFalse(self.started.exists())
        self.assertIn(self.release+"image.tar", self.server.asked)
        self.assertEqual(self.server.asked[-1], self.ready)

    def test_invalid_readiness(self):
        ready = self.assets[self.ready]
        for bad in [None, b'{"ready":false,' + ready[1:], ready.replace(b"6343", b"1"),
                    ready.replace(digest(SERVICE).encode(), b"0"*64)]:
            self.assets[self.ready] = bad
            self.server.asked.clear()
            self.assertIn("unavailable", self.invoke())
            self.assertEqual(self.server.asked, [self.raw, self.ready])

    def test_unsupported_login(self):
        self.assertIn("regular user", self.invoke(ROOT_ONLY="yes"))
        self.assertIn("interactive", self.invoke(NO_TTY="yes"))
        self.assertEqual(self.server.asked, [self.raw, self.raw])

    def test_forwarding(self):
        self.invoke(success=True, SSH_CONNECTION="192.0.2.2 2345 10.0.0.1 22")
        self.invoke(success=True, SSH_CONNECTION="2001:db8::2 2345 2001:db8::1 2222")
        self.invoke(success=True, SSH_CONNECTION="")

    def test_occupied_setup_port(self):
        self.assertIn("8789", self.invoke(BUSY="8789:870"))
        self.assertFalse(self.started.exists())
        self.assertEqual(self.server.asked, [self.raw])

    def test_wrong_setup_port(self):
        (self.home / "link").write_text("http://localhost:8790/#" + "x"*43)
        self.assertIn("8789", self.invoke())

    def test_local_reopen(self):
        self.invoke(success=True)
        self.server.asked.clear()
        self.assets.clear()
        self.assertIn("inspect", self.invoke(success=True, reopen=True, FREE_GIB="1"))
        self.assertEqual(self.server.asked, [self.ready])
        self.assertEqual((self.home / "mode").read_text().splitlines(), ["new", "--inspect"])
        original = self.journal.read_bytes()
        self.journal.write_text(json.dumps({**json.loads(original), "installationId": "site-2"}))
        self.assertIn("ownership", self.invoke(reopen=True))
        self.journal.unlink()
        self.assertIn("ownership", self.invoke(reopen=True))
        self.journal.write_bytes(original)
        inbox = self.home / ".pirate-install" / self.pins["SHIPMENT_SHA256"]
        (inbox / "image.tar").write_bytes(b"broken")
        self.assertIn("verification failed", self.invoke(reopen=True))
        (inbox / "image.tar").unlink()
        self.assertIn("verification failed", self.invoke(reopen=True))
        self.assertEqual(self.server.asked, [self.ready])
        self.assertEqual(len(self.started.read_text().splitlines()), 2)

    def test_reboot_clock(self):
        self.invoke(success=True)
        self.server.asked.clear()
        self.assertIn("inspect", self.invoke(success=True, reopen=True, CLOCK_WAIT="1"))
        self.assertEqual(self.server.asked, [])
        self.assertEqual((self.home / "mode").read_text().splitlines(), ["new", "--inspect"])

    def test_paired(self):
        logs = self.invoke(success=True)
        self.assertIn("Downloading image.tar", logs)
        old = (self.home / "link").read_text()
        (self.home / "paired").touch()
        self.assertIn("pairing", self.invoke(STALE="yes"))
        self.invoke(success=True, reopen=True)
        self.assertNotEqual(old, (self.home / "link").read_text())

    def test_pending_refusal(self):
        self.assertIn("pending operation", self.invoke(CONFLICT="yes"))

    def test_chunked_limit(self):
        self.assets[self.ready] = (self.assets[self.ready], b" " * 4096)
        self.assertIn("unavailable", self.invoke())
        self.assertEqual(self.server.asked, [self.raw, self.ready])

    def test_disk(self):
        self.assertIn("GiB free", self.invoke(FREE_GIB="1"))
        self.assertFalse(any(url.startswith(self.release) for url in self.server.asked))
        self.assertFalse(self.started.exists())

    def test_cache_link(self):
        folder = self.home / ".pirate-install" / self.pins["SHIPMENT_SHA256"]
        folder.parent.mkdir(mode=0o700)
        folder.mkdir(mode=0o700)
        (folder / "image.tar.part").symlink_to(self.home / "link")
        self.assertIn("verification failed", self.invoke())
        self.assertFalse(self.started.exists())
        self.assertEqual(self.server.asked, [self.raw])

    def test_host(self):
        self.assertIn("Ubuntu", self.invoke(OS_VERSION="22.04"))
        self.assertFalse(self.started.exists())
        self.assertEqual(self.server.asked, [self.raw])

    def tamper(self, path):
        data = self.assets[path]
        if path.endswith(".py"):
            # If the very first altered byte runs, record it outside the cache.
            code = b"open('executed', 'w').close()\n#"
            self.assets[path] = code.ljust(len(data), b" ")
        else:
            self.assets[path] = bytes([data[0] ^ 1]) + data[1:]
        self.invoke()
        self.assertIn(path, self.server.asked)
        self.assertFalse((self.home / "executed").exists())
        self.assertFalse(self.started.exists())

    def test_bootstrap(self):
        self.tamper(self.raw)
        self.assertEqual(self.server.asked, [self.raw])

    def test_downloader(self):
        self.tamper(self.release + "release-download.py")

    def test_index(self):
        self.tamper(self.release + "shipment.json")

    def test_receiver(self):
        self.tamper(self.release + RECEIVER)

    def test_image(self):
        self.tamper(self.release + "image.tar")

    def test_missing(self):
        image = self.assets.pop(self.release+"image.tar")
        self.invoke()
        self.assertFalse(self.started.exists())
        self.assets[self.release+"image.tar"] = image
        self.invoke(success=True)

    def test_incompatible(self):
        self.offer(interface=b"unknown")
        self.invoke()
        self.assertFalse(self.started.exists())

    def test_unqualified(self):
        self.offer(qualified=False)
        self.invoke()
        self.assertFalse(self.started.exists())

    def test_mismatched_setup(self):
        self.pins["SETUP_SHA256"] = "0"*64
        self.invoke()
        self.assertFalse(self.started.exists())

    def test_service(self):
        self.assets[self.ready] = encode(dict(ready=True, chainId=6343, sourceHead="b"*40,
                                              serviceInterfaceSha256=digest(SERVICE)))
        self.assertIn("unavailable", self.invoke())
        self.assertEqual(self.server.asked, [self.raw, self.ready])
        self.assertFalse(self.started.exists())

    def test_link(self):
        (self.home / "link").write_text("https://example.invalid/#" + "x"*43)
        self.invoke()
        self.assertTrue(self.started.exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
