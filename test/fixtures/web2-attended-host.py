"""Run the real attended start and stop against a stand-in for systemd.

`systemd-run` here opens the output file and starts a real process in its own
session, as systemd does. That process takes the lock and its sockets, writes a
code, and on SIGTERM behaves as `behaviour` says. Like a real release it leaves
the Telegram and Dance sockets behind. The other steps are left out.
usage: web2-attended-host.py ROOT PROGRAM BEHAVIOUR [program arguments]
"""
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys

root, program, behaviour = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
spec = importlib.util.spec_from_file_location("setup", program)
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)
attended = sys.modules["web2_host_setup_attended"]
attended.START_SECONDS = attended.STOP_SECONDS = 1 if behaviour in ("silent", "stubborn") else 10
SERVICE = """
import os, signal, socket, sys, time
way, state = sys.argv[1:]
files = [state + "/control/active-web2-service.json", state + "/inputs/community-pin.sock"]
def stop(*_):
    if way == "stubborn": return
    for path in files:
        if way != "leaves-lock" or path.endswith(".sock"): os.unlink(path)
    os._exit(1 if way == "fails" else 0)
signal.signal(signal.SIGTERM, stop)
# Bound to a path of their own and moved into place, as the real listeners do.
os.chdir(state + "/inputs")
listeners = []
for name in ("telegram", "dance-renderer", "coin"):
    s = socket.socket(socket.AF_UNIX)
    s.bind(name + "-new.sock")
    s.listen()
    os.replace(name + "-new.sock", "community-" + name + ".sock")
    listeners.append(s)
for path in files: open(path, "x").close()
if way == "dies": os._exit(1)
if way != "silent":
    print("The private setup listener is ready on this server.\\nPrivate pairing code: " + "A" * 43, flush=True)
while True: time.sleep(0.05)
"""


class Machine(setup.Host):
    updates = type(setup.Host.updates)(root)
    setup, keys, library, runtime = root / "s", root / "k", root / "lib", root / "run"

    def check(self):
        pass

    def own(self, path):
        pass

    def identity(self):
        return {}

    def port_free(self, port):
        return True

    def low_ports_restricted(self):
        return True

    def pid(self):
        try:
            return int((root / "pid").read_text())
        except FileNotFoundError:
            return None

    def state(self):
        pid = self.pid()
        if pid is None:
            return "inactive"
        try:
            ended = Path(f"/proc/{pid}/stat").read_text().rpartition(")")[2].split()[0] == "Z"
        except (FileNotFoundError, ProcessLookupError):  # It can end before the open or before the read.
            ended = True
        if ended:
            return "failed" if behaviour in ("fails", "dies") else "inactive"
        return "active"

    def run(self, argv, **options):
        with open(root / "commands.jsonl", "a") as log:
            log.write(json.dumps(argv) + "\n")
        if "funding" in argv:
            return 0, json.dumps([{"name": "publisher", "funded": True}])
        if argv[0] == "/usr/bin/systemd-run":
            output = next(a for a in argv if a.startswith("--property=StandardOutput=file:")).partition("file:")[2]
            with open(output, "r+b") as out:
                child = subprocess.Popen([sys.executable, "-I", "-c", SERVICE, behaviour, str(root / "state")],
                                         stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.DEVNULL, start_new_session=True)
            (root / "pid").write_text(str(child.pid))
            return 0, ""
        if argv[0] == "/usr/bin/python3":
            # The socket probe. It must run as the service account, not as root.
            assert options.get("user") is True, options
            return super().run(argv, **options)
        assert argv[0] == "/usr/bin/systemctl", argv
        if argv[1] == "show":
            return 0, "ActiveState=" + self.state() + "\n"
        if argv[1] == "kill":
            os.kill(self.pid(), signal.SIGTERM)
        if argv[1] == "reset-failed":
            (root / "pid").unlink()
        if argv[1] == "start":
            (root / "agent").touch()
        if argv[1] == "is-active":
            on = "agent" in argv[2] and (root / "agent").exists() or behaviour == "permanent" and "agent" not in argv[2]
            return (0, "active\n") if on else (3, "inactive\n")
        return 0, ""


class Last(setup.Setup):
    """Only the last step. The others are recorded as finished."""
    def steps(self):
        self.host = root
        self.attend()


setup.Setup = Last
sys.exit(setup.main(sys.argv[4:], Machine()))
