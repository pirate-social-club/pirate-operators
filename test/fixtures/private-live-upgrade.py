"""Run the real switch with successive generations of the signed fixture and disposable installed writer files."""
import json
import os
import subprocess
from pathlib import Path
import runpy
import sys
import time
import socketserver
import threading
from unittest.mock import patch

model = runpy.run_path(str(Path(__file__).with_name("web2-upgrade-host-model.py")))
base, host, command = (model[k] for k in ("base", "host", "command"))
account, live = model["account"], host.live
prior, successor, third, fourth, changed, site = json.loads(sys.argv[2])
root = Path(sys.argv[1])
host.SYSTEM, host.WRITER_LIB, host.WRITER_ETC, host.WRITER_STATE = (root / p for p in ("system", "lib", "etc", "state"))
for folder in (host.SYSTEM, host.WRITER_LIB, host.WRITER_ETC, host.WRITER_STATE):
    folder.mkdir(mode=0o700)
lib, etc = host.WRITER_LIB, host.WRITER_ETC
for name in host.WRITER_FILES:
    (lib / name).write_bytes((model["LINUX"].parent / "bee-writer" / name).read_bytes())
expected = {name: host.writer_digest(lib / name) for name in host.WRITER_FILES}
(lib / "node").write_bytes(b"node")
(host.SYSTEM / host.WRITER_UNIT).write_bytes(b"[Service]")
(etc / "sites.json").write_text(json.dumps([site]))
(etc / "public.json").write_text(json.dumps(dict(sites=[site], writerHost="writer.example", gatewayHost="gateway.example")))
parts = [host.writer_digest(p) for p in (host.SYSTEM / host.WRITER_UNIT, lib / "bee-proxy.mjs",
                                       lib / "viewer-pieces.mjs", etc / "public.json", lib / "node")]
stamp = host.WRITER_STATE / "started-pirate-writer-proxy.json"
stamp.write_text(json.dumps(base.digest("".join(parts))))
stamp.chmod(0o600)


def private(path, value):
    path.write_text(value if isinstance(value, str) else json.dumps(value))
    path.chmod(0o600)


# The root-owned preparation record names the staged receipt. The peer
# reads a different file under the site's state directory on every boot.
host.SETUP = live.SETUP = root / "setup"
setup = host.SETUP / prior["installationId"]
stage = setup / "public/host-abc"
playback = Path(prior["stateRoot"]) / "private-playback"
reader = Path(prior["socketDirectory"]) / "private-live"
for folder in (stage, playback, reader):
    folder.mkdir(mode=0o700, parents=True)
private(setup / "steps.json", {"prepare": {"host": str(stage)}})
service = Path(prior["service"])
policy = json.loads((service.parent / "service-secrets/backend.json").read_text())["bindingPolicy"]["body"]
identity = dict(hostname=prior["names"]["primary"]["name"], communityId=prior["communityId"],
                durableScope=policy["graph"]["durableScope"], swarmTokenSha256=site["serviceHash"],
                addresses={"live-feed": "0x" + site["feedOwner"]})
config, token = playback / "private-live.json", playback / "token"
private(config, dict(policy=policy, identities=identity, trust=json.loads(service.read_text())["trust"], writerFiles=expected))
pins = {config.name: host.writer_digest(config)}
for name in ("private-live-units.json", "private-author.json", "private-author-units.json"):
    private(stage / name, {"fixture": name})
    pins[name] = host.writer_digest(stage / name)
private(stage / "receipt.json", {"files": pins})
private(setup / "steps.json", {"prepare": {"host": str(stage)}, "playback": {"host": str(stage), "files": pins}})
private(token, "fixture-" * 5 + "\n")


# The original unit keeps its first tree and signed inventory through both upgrades.
host.KEYS = root / "keys"
inventory = host.KEYS / prior["installationId"] / "signed/bootstrap.json"
inventory.parent.mkdir(parents=True)
private(inventory, json.loads(service.read_text())["release"])
control = reader.parent / "private-live.sock"
private(control, "")
node = Path("toolchain/node")
program = Path("source/deploy/bee-writer/private-live-service.ts")
peer = program.with_name("private-live-peer.ts")
installed = Path("source/deploy/linux/private-live-installed.ts")
first = Path(prior["priorRoot"])
durations = []
author_program = program.with_name("private-live-author.ts")
boot_dir = reader.parent / "boot-123456"
boot_dir.mkdir(mode=0o700)
author = boot_dir / "author.sock"


class Endpoint(socketserver.BaseRequestHandler):
    def handle(self):
        data = self.request.recv(8192)
        assert data.startswith(b"HEAD /pirate-writer/identity HTTP/1.1")
        proof = self.server.proof if self.server.authorized else "invalid"
        self.request.sendall(("HTTP/1.1 204 No Content\r\nx-pirate-writer-lifetime: " + proof + "\r\n\r\n").encode())


listener = socketserver.UnixStreamServer(str(author), Endpoint)
author.chmod(0o600)
threading.Thread(target=listener.serve_forever, daemon=True).start()


def simulated_units(h, stage_path, selected):
    assert stage_path == stage and selected == pins
    if h.fault[0] == "stopped author":
        raise base.Stop("private_live_playback_unavailable")


host.private_units = simulated_units


def publish(facts):
    live = policy["live"]
    current = dict(hostInstallationId=facts["installationId"], generation=facts["generation"],
                   durableScope=identity["durableScope"], originalDigest="8" * 64, bootId=os.urandom(32).hex(),
                   feedOwner=site["feedOwner"], nodeUrl=live["swarmNodeUrl"], gatewayUrl=live["swarmGatewayUrl"],
                   paidOwner=live["paidOwner"], hostWallet=live["hostWallet"])
    private(reader / "reader.json", current)
    app = {**current, "bootId": os.urandom(32).hex()}
    release = json.loads(Path(facts["service"]).read_text())["release"]["body"]
    private(boot_dir / "serve-readback.json", dict(installationId=facts["installationId"], generation=facts["generation"],
            originalDigest=current["originalDigest"], artifactDigest=release["artifactDigest"], reply=dict(bootId=app["bootId"], initialized=True)))
    listener.proof = "0x" + base.canonical_digest({**app, "role": "author"})
    listener.authorized = True
    return "0x" + base.canonical_digest(current)


class Installed(model["Server"]):
    installed_facts, get = host.Host.installed_facts, host.Host.get
    id = prior["installationId"]

    piece = "whole piece"
    fault = (None, None)

    def as_service(self, args, *_, **__):
        with patch.object(account, "UID", os.getuid()):
            return account.files([str(a) for a in args])

    def completed_generation(self, binding=None):
        generation = self.facts["generation"] + self.boot - 1
        return generation if generation > 1 else None

    def save_stage(self, stage):
        if stage in ("done", "rolled_back"):
            facts = self.answers[self.boot - 1]
            self.lifetime = publish(facts)
            host.check_private_boot(self, stage)
        super().save_stage(stage)

    def helper(self, action, **kwargs):
        if action == "private-playback":
            kwargs["current"] = self.answers[self.boot - 1]["service"]
            listener.authorized = self.fault[0] not in ("wrong author", "missing author", "replaced author")
            cli = model["LINUX"] / "web2-upgrade-host-facts.ts"
            transport = Path(__file__).with_name("private-live-upgrade-http.mjs")
            started = time.monotonic()
            result = subprocess.run([sys.argv[3], "--import", transport, cli, action],
                                    input=json.dumps(kwargs), text=True, capture_output=True, check=True,
                                    env=dict(os.environ, FIXTURE_READER=str(reader), FIXTURE_PIECE=self.piece,
                                             FIXTURE_LIFETIME=self.lifetime, FIXTURE_ROOT=str(root),
                                             FIXTURE_FAULT=json.dumps(self.fault)))
            durations.append(time.monotonic() - started)
            assert "fixture-" not in result.stdout + result.stderr
            if self.fault[0] in ("missing", "no listener", "corrupt", "substitute"):
                assert "probe HEAD\nprobe GET\nprobe HEAD" in result.stderr, result.stderr
            return json.loads(result.stdout)
        if action == "facts":
            return self.answers[self.boot - 1]
        return super().helper(action, **kwargs)


def server(rollback=False, current=prior):
    s = Installed(phases=model["ROTATED"], fail_at="starting" if rollback else None, always=True)
    incoming = successor if current is prior else third if current is successor else fourth
    s.answers, s.facts = [current, incoming], None
    s.lifetime = publish(current)
    s.done["facts"] = s.facts = s.installed_facts(current["service"])
    s.done.update(place={"root": incoming["priorRoot"]}, release={"root": incoming["priorRoot"], "writerFiles": expected})
    return s


def refuses(s, reason):
    assert command(s) == 1 and reason in s.said, (reason, s.said)
    assert s.boot == 1 and s.running == model["WHOLE"][0] and not s.trace and s.site_answers(), s.trace


proxy = lib / "bee-proxy.mjs"
good = proxy.read_bytes()
proxy.write_bytes(b"old")
refuses(damaged := server(), "live_writer_outdated")
assert "not the new one" in damaged.said and "/path/to/running-release/" in damaged.said, damaged.said
proxy.write_bytes(good)
stopped = server()
stopped.writer_ok = False
refuses(stopped, "live_writer_not_running")
(etc / "sites.json").write_text("[]")
refuses(server(), "live_writer_admission_changed")
(etc / "sites.json").write_text(json.dumps([site]))
for reason in ("web2_live_paid_capture_active", "web2_live_paid_replay_unsettled"):
    busy = server()
    busy.live = reason
    refuses(busy, reason)
for rollback in (False, True):
    code, boot = (4, 1) if rollback else (0, 2)
    for current in (prior, successor):
        s = server(rollback, current)
        assert command(s) == code and s.boot == boot and s.site_answers(), s.said
        s.restart()
        assert command(s, "--continue") == code and s.running == model["WHOLE"][boot - 1], s.said
    s = server(rollback)
    s.answers[boot - 1] = dict(s.answers[boot - 1], primaryPlacement=changed["primaryPlacement"])
    assert command(s) == 5 and "installed_site_changed" in s.said and model["WEB"] not in s.running, s.said
# Repeat the last check from either running generation. Collect both
# regressions even when the unguarded switch succeeds on the first one.
raw = config.read_text()
source = lib / "writer_binding.py"
original = source.read_bytes()
failures = []
for current in (prior, successor):
    s = server(current=current)
    s.check_writer(root)
    token.unlink()
    for fault in ("missing token", "wrong token", "missing config", "changed config", "missing piece", "wrong piece",
                  "incoming writer changed", "installed writer changed too"):
        reason = "private_live_playback_unavailable"
        if fault == "wrong token":
            private(token, "wrong-" * 8)
        elif fault == "missing config":
            private(token, "fixture-" * 5)
            config.unlink()
        elif fault == "changed config":
            private(config, raw + " ")
        elif fault == "missing piece":
            private(config, raw)
            s.piece = ""
        elif fault == "wrong piece":
            s.piece = "other piece"
        elif "writer" in fault:
            # This source is absent from the startup stamp. Even a matching
            # incoming and on-disk set must satisfy the retained peer.
            reason = "private_live_writer_incompatible"
            s.done["release"]["writerFiles"] = dict(expected, **{"writer_binding.py": base.digest(b"new")})
            if fault.startswith("installed"):
                source.write_bytes(b"new")
        code = command(s)
        if not (code == 1 and reason in s.said and "install-writer.py" not in s.said and not s.trace
                and s.boot == 1 and s.running == model["WHOLE"][0] and s.site_answers()):
            failures.append((current["generation"], fault, code, s.trace[:5], s.said[-200:]))
        s = server(current=current)
    source.write_bytes(original)


def prepare(owner, ask, units):
    s = owner.h
    s.done["release"].update(planDirectory=s.facts["bindingDirectory"])
    copy = model["prepare"].Copy(s, root)
    copy.service_file = lambda: s.facts["service"]
    copy.look()


# With no publications, settlement reports no conflict even for a different
# valid feed. Change only what the next process can open or read.
faults = [(error, policy["live"][field]) for field in ("feedKeyFile",)
          for error in ("ENOENT", "EACCES", "changed")]
faults += [(fault, str(author)) for fault in ("stopped author", "wrong author", "missing author", "replaced author")]
canonical = [*(lib / name for name in host.WRITER_FILES), host.SYSTEM / host.WRITER_UNIT, lib / "node"]
faults += [("EACCES", str(path)) for path in [*canonical, etc / "public.json", etc / "sites.json"]]
faults += [("relocated", str(path)) for path in canonical]
faults += [("missing", str(path)) for path in (control, first / node, first / program, first / author_program)]
faults.append(("no listener", str(control)))
for current in (prior, successor):
    for checkpoint in ("prepare", "switch"):
        # A loaded module can disappear or change without disturbing the reader.
        # A valid signature from the next generation cannot attest to the first.
        retained = [("missing", str(first / peer)), ("missing", str(first / installed)),
                    ("corrupt", str(first / peer)), ("substitute", str(inventory))]
        for fault in faults + (retained if current is successor else []):
            s = server(current=current)
            if checkpoint == "switch":
                with patch.object(model["Owner"], "all", prepare):
                    assert command(s, "--check") == 0 and not s.trace, s.said
            s.fault = fault
            path = Path(fault[1])
            if fault in retained:
                for newer in (successor, third):
                    release = json.loads(Path(newer["service"]).read_text())["release"]["body"]
                    assert all(host.writer_digest(Path(release["root"]) / name) == pin for name, pin in release["files"].items())
            if fault[0] in ("missing", "corrupt", "substitute"):
                mode = path.parent.stat().st_mode & 0o777
                path.parent.chmod(0o700)
                path.rename((root / "held-file"))
                if fault[0] == "corrupt":
                    path.write_bytes(b"changed module")
                    path.chmod(0o444)
                if fault[0] == "substitute":
                    private(path, json.loads(Path(successor["service"]).read_text())["release"])
                path.parent.chmod(mode)
            try:
                if checkpoint == "prepare":
                    with patch.object(model["Owner"], "all", prepare):
                        code = command(s, "--check")
                else:
                    code = command(s)
            finally:
                if fault[0] in ("missing", "corrupt", "substitute"):
                    path.parent.chmod(0o700)
                    (root / "held-file").rename(path)
                    path.parent.chmod(mode)
            if not (code == 1 and "private_live_playback_unavailable" in s.said and not s.trace
                    and s.boot == 1 and s.running == model["WHOLE"][0] and s.site_answers()):
                failures.append((current["generation"], checkpoint, fault[0], Path(fault[1]).name, code, s.trace[:5]))
# A changed writer crosses the switch only with both sides prepared. Each check here is
# the real one: the files on the disk, the installed settings and the running reader.
newer = {name: b"newer " + name.encode() for name in ("bee-proxy.mjs", "writer_binding.py")}
incoming_writer = {**expected, **{name: base.digest(data) for name, data in newer.items()}}
older = {name: (lib / name).read_bytes() for name in newer}
stages = live.stages(server()) / "new"
row = {"host": str(stage), "files": pins}
stages.mkdir(parents=True, mode=0o700)
renewed = {**json.loads(raw), "writerFiles": incoming_writer}
new_pins = {**pins, config.name: base.digest(json.dumps(renewed).encode())}
private(stages / "receipt.json", {"files": new_pins})


def stamped():
    parts[1] = host.writer_digest(lib / "bee-proxy.mjs")
    stamp.write_text(json.dumps(base.digest("".join(parts))))


for path in (node, program, author_program):  # Root's own copy, from which a renewed reader starts.
    (root / "author" / path).parent.mkdir(parents=True, exist_ok=True)
    (root / "author" / path).write_bytes(b"program")
    (root / "author" / path).chmod(0o755)


class Renewing(Installed):
    def place_live(self, side):
        assert model["WEB"] not in self.running
        self.placed.append(side)
        if side == "new" and self.broken_programs:
            raise base.Stop("private_live_programs_not_placed")
        for name in newer:
            (lib / name).write_bytes(newer[name] if side == "new" else older[name])
        stamped()
        private(config, json.dumps(renewed) if side == "new" else raw)
        chosen = {"host": str(stages), "files": new_pins} if side == "new" else row
        record = json.loads((setup / "steps.json").read_bytes())
        private(setup / "steps.json", {**record, live.ROW: chosen})
        self.live_side = side


def units_of_either(h, stage_path, selected):
    assert (stage_path, selected) in ((stage, pins), (stages, new_pins))


host.private_units = units_of_either
Installed, plain = Renewing, Installed
for broken, rollback, code, boot in ((False, False, 0, 2), (False, True, 4, 1), (True, False, 4, 1)):
    s = server(rollback, third)
    s.placed, s.broken_programs = [], broken
    s.done["release"]["writerFiles"] = incoming_writer
    refuses(s, "private_live_writer_incompatible")  # Nothing prepared, so nothing stops.
    s = server(rollback, third)
    s.placed, s.broken_programs = [], broken
    s.done["release"]["writerFiles"], s.done["live"] = incoming_writer, {"writer": True}
    assert command(s) == code and s.boot == boot and s.site_answers(), (broken, rollback, s.said)
    assert s.placed[-1] == ("new" if boot == 2 else "old"), s.placed
    if boot == 2:  # The next upgrade asks the renewed reader, which needs root's copy and no older release.
        s.boot, held = 2, root / "author" / program
        host.private_proofs(s, fourth["generation"])
        held.rename(root / "held-program")
        try:
            host.private_proofs(s, fourth["generation"])
            raise AssertionError("the reader's own program is missing")
        except base.Stop as stop:
            assert stop.reason == "private_live_playback_unavailable", stop.reason
        (root / "held-program").rename(held)
    assert (lib / "bee-proxy.mjs").read_bytes() == (newer if boot == 2 else older)["bee-proxy.mjs"]
    # The next case begins with the first release's programs again.
    for name in older:
        (lib / name).write_bytes(older[name])
    stamped()
    private(config, raw)
    private(setup / "steps.json", {"prepare": {"host": str(stage)}, "playback": row})
listener.shutdown()
listener.server_close()
print(f"{len(durations)} private playback helpers, slowest {max(durations):.3f}s", file=sys.stderr)
assert not failures, failures
print("writer checked before stop, upgrade, restart, rollback and identity change")
