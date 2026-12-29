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
prior, successor, third, changed, site = json.loads(sys.argv[2])
root = Path(sys.argv[1])
host.DOWN_WAIT = 0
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
host.SETUP = root / "setup"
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


# test/fixtures/web2-upgrade-author-executable.py runs the real one as root.
def simulated_units(h, stage_path, selected, running=True):
    assert stage_path == stage and selected == pins
    if h.fault[0] == "stopped author" or (running and not h.site_up()):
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
    installed_facts = host.Host.installed_facts
    id = prior["installationId"]

    piece = "whole piece"
    fault = (None, None)
    republish = True
    half_republish = False

    def completed_generation(self, binding=None):
        generation = self.facts["generation"] + self.boot - 1
        return generation if generation > 1 else None

    def status(self):
        # The model counts from its first boot, and this site can start at a later generation.
        return dict(super().status(), activeGeneration=self.facts["generation"] + self.boot - 1)

    def save_stage(self, stage):
        if stage in ("done", "rolled_back"):
            facts = self.answers[self.boot - 1]
            if self.half_republish:
                current = json.loads((reader / "reader.json").read_text())
                app = {**current, "bootId": os.urandom(32).hex()}
                release = json.loads(Path(facts["service"]).read_text())["release"]["body"]
                private(boot_dir / "serve-readback.json", dict(installationId=facts["installationId"], generation=facts["generation"],
                        originalDigest=current["originalDigest"], artifactDigest=release["artifactDigest"], reply=dict(bootId=app["bootId"], initialized=True)))
                listener.proof = "0x" + base.canonical_digest({**app, "role": "author"})
            elif self.republish:
                self.lifetime = publish(facts)
            host.check_private_boot(self, stage)
        super().save_stage(stage)

    def helper(self, action, **kwargs):
        if action == "private-playback":
            kwargs["current"] = self.answers[self.boot - 1]["service"]
            listener.authorized = self.site_up() and self.fault[0] not in ("wrong author", "missing author", "replaced author")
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
            if kwargs.get("running", True) and self.fault[0] in ("missing", "no listener", "corrupt", "substitute"):
                assert "probe HEAD\nprobe GET\nprobe HEAD" in result.stderr, result.stderr
            return json.loads(result.stdout)
        if action == "facts":
            return self.answers[self.boot - 1]
        return super().helper(action, **kwargs)


def server(rollback=False, current=prior):
    s = Installed(phases=model["ROTATED"], fail_at="starting" if rollback else None, always=True)
    incoming = successor if current is prior else third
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
refuses(server(), "live_writer_outdated")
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

# Refusal before the journal or at "staged" (before stopping) on a Handshake
# site with private Live leaves the old container running, so both marks stay
# equal to privateBoot and rolled_back returns exit 4 with the true reason.
# One old and one new mark stays refused with the first refusal reason, and
# "done" still demands new marks.
s = server(current=prior)
s.refuse.add("upgrade")
s.done["refused"] = "web2_upgrade_activation_receipt_unsettled"
s.republish = False
assert command(s) == 4 and s.stage() == "rolled_back" and s.boot == 1 and s.site_answers(), s.said
assert '"reason": "web2_upgrade_activation_receipt_unsettled"' in s.said, s.said

# Refusal at "staged" after the journal exists, with the container never stopped.
s = server(current=prior)
s.fail_at = "staged"
s.done["refused"] = "web2_live_paid_capture_active"
s.republish = False
assert command(s) == 4 and s.stage() == "rolled_back" and s.boot == 1 and s.site_answers(), s.said
assert '"reason": "web2_live_paid_capture_active"' in s.said, s.said

# An approval that runs out in upgrade() before any journal also goes back cleanly.
s = server(current=prior)
s.republish = False
expiring = iter([False, True])
s.approval_expired = lambda: next(expiring, True)
assert command(s) == 4 and s.stage() == "rolled_back" and s.boot == 1 and s.site_answers(), s.said

# One old and one new mark is refused on rolled_back and prints the first refusal reason.
s = server(current=prior)
s.refuse.add("upgrade")
s.done["refused"] = "web2_upgrade_activation_receipt_unsettled"
s.republish = False
s.half_republish = True
assert command(s) == 5 and "private_live_playback_unavailable" in s.said, s.said
assert '"refused": "web2_upgrade_activation_receipt_unsettled"' in s.said, s.said

# Container stopped and started again: new marks succeed with exit 4 and the true reason.
s = server(rollback=True, current=prior)
s.done["refused"] = "web2_upgrade_activation_receipt_unsettled"
s.republish = True
assert command(s) == 4 and s.stage() == "rolled_back" and s.boot == 1 and s.site_answers(), s.said
assert '"reason": "web2_upgrade_activation_receipt_unsettled"' in s.said, s.said

# The way forward ("done") still refuses unchanged marks.
s = server(rollback=False, current=prior)
s.republish = False
assert command(s) == 5 and "private_live_playback_unavailable" in s.said, s.said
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


def down(rollback=False, current=prior):
    """The container stopped. Its end took both programs and the reader's record away."""
    s = server(rollback, current)
    s.running.pop(model["WEB"])
    s.lock, s.container_running = None, False
    (reader / "reader.json").unlink()
    return s


with patch.object(model["Owner"], "all", lambda *_: None):
    for current in (prior, successor):
        for rollback in (False, True):
            s = down(rollback, current)
            code = command(s)
            if code != (4 if rollback else 0) or s.boot != (1 if rollback else 2):
                failures.append(("down", current["generation"], rollback, code, s.said[-300:]))
        # Everything that the next start needs is still read by the real helper.
        for fault in (("ENOENT", policy["live"]["feedKeyFile"]), ("EACCES", str(etc / "sites.json")), ("no listener", str(control)),
                      ("missing", str(control)), ("missing", str(first / node)), ("missing", str(first / author_program))):
            s, path = down(current=current), Path(fault[1])
            s.fault = fault
            if fault[0] == "missing":
                mode = path.parent.stat().st_mode & 0o777
                path.parent.chmod(0o700)
                path.rename(root / "held-file")
                path.parent.chmod(mode)
            try:
                code = command(s)
            finally:
                if fault[0] == "missing":
                    path.parent.chmod(0o700)
                    (root / "held-file").rename(path)
                    path.parent.chmod(mode)
            if code != 1 or "private_live_playback_unavailable" not in s.said or s.trace:
                failures.append(("down", current["generation"], fault[0], path.name, code, s.trace[:5]))
listener.shutdown()
listener.server_close()
print(f"{len(durations)} private playback helpers, slowest {max(durations):.3f}s", file=sys.stderr)
assert not failures, failures
print("writer checked before stop, upgrade, restart, rollback and identity change")
