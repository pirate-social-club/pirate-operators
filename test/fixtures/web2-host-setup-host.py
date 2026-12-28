"""Run the shipped setup program against a stand-in machine.

Docker, systemd, the network preflight and the terminal are simulated. Account
changes are skipped, because tests are not root. Everything else runs for real.
usage: web2-host-setup-host.py SETTINGS PROGRAM [program arguments]
"""
import importlib.util
import json
import os
from pathlib import Path
import socket
import sys
import tarfile
import time
import traceback

os.umask(0o022)  # As for root on Ubuntu.
settings = json.loads(Path(sys.argv[1]).read_text())
spec = importlib.util.spec_from_file_location("setup", sys.argv[2])
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)
root = Path(settings["root"])
if settings.get("unpinned"):
    setup.PRIMARY_REGISTRAR_SHA256 = None
if "caddySha256" in settings:
    sys.modules["web2_host_setup_release"].CADDY = settings["caddySha256"]
RECEIVER_FILE = sys.modules["web2_host_setup_record"].RECEIVER


# Run the unchanged receiver and note when each of its phases starts and ends.
RECEIVER = """
import importlib.util, json, sys, time
log, path = sys.argv[1:3]
sys.argv = sys.argv[2:]
spec = importlib.util.spec_from_file_location("receiver", path)
receiver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(receiver)
def note(phase, event, **more):
    with open(log, "a") as f:
        f.write(json.dumps({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "scope": "receiver-" + sys.argv[1],
                            "phase": phase, "event": event, **more}) + "\\n")
def timed(name, call, label=lambda args: ""):
    def inner(*args, **options):
        phase, began, ok = name + label(args), time.monotonic(), False
        note(phase, "start")
        try:
            value = call(*args, **options)
            ok = True
            return value
        finally:
            note(phase, "end", ok=ok, ms=round((time.monotonic() - began) * 1000))
    return inner
labels = {"release_tar": lambda args: "-extract" if len(args) > 3 else "-read",
          "walk": lambda args: "-stage" if ".shipment-" in str(args[0]) else "-installed"}
for name in ("verify", "image_metadata", "release_tar", "walk", "bee_install", "persist_or_check_binding", "install"):
    setattr(receiver, name, timed(name, getattr(receiver, name), labels.get(name, lambda args: "")))
try:
    receiver.main()
except Exception:
    print('{"error":"shipment_refused"}', file=sys.stderr)
    sys.exit(1)
"""


def note(phase, event, **more):
    if "timing" in settings:
        with open(settings["timing"], "a") as f:
            f.write(json.dumps({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "scope": "command", "phase": phase,
                                "event": event, **more}) + "\n")


class Machine(setup.Host):
    system = root / "staged/etc/systemd/system"
    commands = root / "staged/usr/local/sbin"
    tmpfiles = root / "tmpfiles.d"
    runtime = Path(settings["runtime"])
    updates = type(setup.Host.updates)(root)  # No real lock, rules or fstab.
    setup, keys, library = root / "s", root / "k", root / "lib"
    docker, socket = str(root / "bin/docker"), str(root / "docker.sock")

    def check(self):
        for path in (self.system, self.commands, self.tmpfiles):
            path.mkdir(parents=True, exist_ok=True)

    def account(self, name, home):
        self.home = str(home)

    def own(self, path):
        pass

    def space(self, path):
        return 1, 2 ** 50  # One large filesystem, whatever the test host has.

    def identity(self):
        return {}

    def environment(self, home):
        return {**super().environment(home), "TMPDIR": str(root / "tmp")}

    def port_free(self, port):
        return True

    def interactive(self):
        return settings.get("interactive", False)

    def run(self, argv, **options):
        with open(root / "commands.jsonl", "a") as log:
            log.write(json.dumps(argv) + "\n")
        if any(settings.get("fail", "\0") in part for part in argv):
            raise setup.Stop("injected_failure")
        if argv[0] == self.docker:
            status, value = self.engine(argv[3:])
            if status not in options.get("allow", (0,)):
                raise setup.Stop("command_failed")
            return status, value if type(value) is str else json.dumps(value)
        if argv[0] == "/usr/bin/dpkg-query":  # The stand-in has no automatic updates.
            return 1, ""
        if argv[0] == "/usr/bin/systemctl":
            for unit in argv[2:] if argv[1] == "enable" and argv[2] != "--now" else ():
                wants = self.system / "multi-user.target.wants"
                wants.mkdir(exist_ok=True)
                if not os.path.lexists(wants / unit):
                    (wants / unit).symlink_to("../" + unit)
            if argv[1] == "start":
                (root / "agent-started").touch()
            if argv[1] == "show":
                return 0, "ActiveState=" + ("active" if (root / "attended.json").exists() else "inactive") + "\n"
            if argv[1] == "is-active":
                return (0, "active\n") if "agent" in argv[2] and (root / "agent-started").exists() else (3, "inactive\n")
            return 0, ""
        if argv[0] == "/usr/bin/systemd-run":  # No service starts. Only its output appears.
            output = next(a for a in argv if a.startswith("--property=StandardOutput=file:")).partition("file:")[2]
            with open(output, "r+b") as out:
                out.write(b"Private pairing code: " + b"A" * 43 + b"\n")
            (root / "attended.json").write_text(json.dumps(argv))
            return 0, ""
        if argv[0] == "/usr/bin/systemd-tmpfiles":
            Path(Path(argv[2]).read_text().split()[1]).mkdir(mode=0o700, exist_ok=True)
            return 0, ""
        if "funding" in argv:  # It would contact the chain.
            row = json.loads(Path(argv[-1]).read_text())["accounts"][0]
            return 0, json.dumps([{**row, "funded": settings.get("funded", False)}])
        if any(part.endswith("web2-provisioning-preflight.ts") for part in argv):
            # It would contact DNS, the chain and three services.
            return 1, json.dumps({"ok": False, "waiting": [], "refusals": [
                {"check": c, "status": "REFUSE_MISSING_EVIDENCE"} for c in ("storage_provider", "speech_provider")]})
        script = next((i for i, part in enumerate(argv) if part.endswith((".py", ".ts"))), 0)
        phase = " ".join([os.path.basename(argv[script]), *(argv[script + 1:script + 3] if script else [])])[:80]
        phase = " ".join(part for part in phase.split(" ") if "/" not in part)
        if "timing" in settings and argv[script].endswith(RECEIVER_FILE):
            argv = [*argv[:script], "-c", RECEIVER, settings["timing"], *argv[script:]]
        began, ok = time.monotonic(), False
        note(phase, "start")
        try:
            value = super().run(argv, **options)
            ok = True
            return value
        finally:
            note(phase, "end", ok=ok, ms=round((time.monotonic() - began) * 1000))

    def engine(self, args):
        state = root / "engine.json"
        db = json.loads(state.read_text()) if state.exists() else {"image": None, "network": None, "container": None}
        def save(**change):
            state.write_text(json.dumps({**db, **change}))
        kind, action = args[0], args[1]
        if kind == "info":
            return 0, {"ID": "ENGINE", "Name": socket.gethostname(), "OSType": "linux", "Driver": "overlay2", "DriverStatus": []}
        if (kind, action) == ("image", "load"):
            with tarfile.open(args[3]) as tar:
                row, = json.load(tar.extractfile("manifest.json"))
                raw = tar.extractfile(row["Config"]).read()
            image = json.loads(raw)
            save(image={"Id": "sha256:" + setup.hashlib.sha256(raw).hexdigest(), "Os": image["os"],
                        "Architecture": image["architecture"], **image["config"]})
            return 0, ""
        if (kind, action) == ("image", "inspect"):
            return (0, db["image"]) if db["image"] else (1, "")
        if kind == "network":
            if action == "create":
                save(network={"Id": "n" * 64, "Driver": "bridge", "Labels": dict([args[5].split("=")])})
            return (0, [db["network"]]) if db["network"] or action == "create" else (1, "")
        if (kind, action) == ("container", "ls"):  # Setup asks only while its own container does not exist.
            return 0, ""
        if (kind, action) == ("container", "create"):
            labels = [args[i + 1].split("=") for i, a in enumerate(args) if a == "--label"]
            image = args.index("--entrypoint") + 2
            save(container={"Id": "c" * 64, "State": {"Status": "created"}, "Config": {
                "Hostname": args[args.index("--hostname") + 1], "Image": args[image], "User": args[args.index("--user") + 1],
                "Entrypoint": [args[image - 1]], "Cmd": args[image + 1:], "Labels": dict(labels)}})
            return 0, ""
        if (kind, action) == ("container", "rm"):
            save(container=None)
            return 0, ""
        assert kind == "inspect", args
        return (0, [db["container"]]) if db["container"] else (1, "")


class Traced(setup.Setup):
    """The program reports only an error's type. Keep the rest for the test."""
    def main(self, *args):
        try:
            super().main(*args)
        except setup.Stop:
            raise
        except Exception:
            (root / "traceback.txt").write_text(traceback.format_exc())
            raise


setup.Setup = Traced
sys.exit(setup.main(sys.argv[3:], Machine()))
