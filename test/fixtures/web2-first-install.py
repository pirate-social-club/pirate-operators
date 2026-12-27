"""Exercise Setup.steps and its journal. Only the test parent computes ingress.
The host has no command runner, services, credentials or network.
"""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile

spec = importlib.util.spec_from_file_location("setup", "deploy/linux/web2-host-setup-cli.py")
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)


class Host:
    def __init__(self, root):
        self.setup = self.keys = self.library = self.runtime = self.system = self.writer_etc = root
        self.docker = self.socket = str(root / "unused")

    def account(self, *args): pass
    def own(self, path): pass
    def identity(self): return {}
    def low_ports_restricted(self): return False
    def interactive(self): return False


class Order(setup.Setup):
    def space(self): pass
    def owned(self, adopt): pass

    def writer_command(self, *args):
        assert args == ("--status",)
        return 0, {"status": "ready", "site": self.c["hostname"], "public": {
            "swarmNodeUrl": "https://writer.example", "swarmGatewayUrl": "https://gateway.example",
            "paidOwner": "0x" + "7" * 40}}

    def node(self, script, flag, action, request_flag, request):
        assert script == "web2-host-compose-cli.ts" and (flag, request_flag) == ("--action", "--request")
        if action == "primary-trust":
            return {"state": "challenge-only"}  # Assume a future release with registrar pins.
        assert action == "compose"
        self.trace.append(action)
        print(json.dumps({"request": request}), file=sys.__stdout__, flush=True)
        reply = json.loads(input())
        if "error" in reply:
            raise setup.Stop(reply["error"])
        return reply

    def check(self): self.trace.append("check")
    def preflight(self): self.trace.append("preflight")

    def provision(self, action, flag, attempt):
        assert (action, flag) == ("prepare", "--attempt")
        self.trace.append(attempt)
        return {"attemptId": attempt, "commitmentDigest": "a" * 64, "dockerSocketGid": 1}

    def step(self, name, action):
        # Simulate external effects as journal markers. Never call a signer or an agent.
        if name in ("signed", "temporary_agent", "provisioned", "credential", "agent_unit", "units", "ready"):
            def marker():
                if "hostnameMode" in self.c and "live" in self.c["features"]:
                    assert name == "signed"
                    raise setup.Stop("fixture_before_signing")
                self.trace.append(name)
                return True
            return super().step(name, marker)
        return super().step(name, action)

    def attend(self):
        self.trace.append("attend")


def witness(root, primary, live):
    hostname = "site.example"
    ip = "192.0.2.1"
    host = Host(root)
    services = root / "services"
    services.write_text(json.dumps({"live": {} if primary else {"swarmNodeUrl": "https://writer.example"}} if live else {}))
    choices = dict(schema="pirate.web2-host-setup/1", hostname=hostname, serverIpv4=ip, serviceUser="operator",
                   shipment=dict(directory=str(root), sha256="1" * 64), features=["live"] if live else [],
                   services=dict(file=str(services), sha256=setup.sha256(services)))
    if primary:
        choices["hostnameMode"] = "hns-primary"
    path = root / "choices"
    path.write_text(json.dumps(choices))
    if primary:
        with contextlib.redirect_stderr(io.StringIO()) as errors:
            assert setup.main([str(path)], host) == 1
        assert json.loads(errors.getvalue()) == {"error": "hns_primary_trust_unavailable"}

    # Start at the measured layout boundary with inert public facts. No key files exist.
    initial = Order(host, setup.load_choices(path))
    initial.root.mkdir()
    initial.recorded()
    wizard = root / "wizard"
    wizard.mkdir(mode=0o700)
    ids = dict(hostname=hostname, upstreamCaSha256="b" * 64, communityId="0x" + "c" * 64,
               swarmTokenSha256="2" * 64, addresses={"live-feed": "0x" + "4" * 40})
    tls = dict(hnsHostname=hostname, tlsCertFile=str(root / "tls/cert"), tlsKeyFile=str(root / "tls/leaf"),
               tlsCertSha256="d" * 64, allowedSpkiSha256=["e" * 64])
    if primary and live:
        site = dict(serviceIP=ip, serviceHash=ids["swarmTokenSha256"], playbackHash="3" * 64,
                    feedOwner="4" * 40, id=initial.id, allowedOrigins=["https://" + hostname])
        for name, value in {
            "sites": [site], "public": dict(sites=[site], writerHost="writer.example", gatewayHost="gateway.example"),
            "playback-probe": dict(probeReference="5" * 64, probeSha256="6" * 64),
        }.items():
            (root / (name + ".json")).write_text(json.dumps(value))
    initial.done.update(shipment=True, engine=dict(daemonId="fixture", gid=1), caddy=str(path),
                        verify=dict(plans=str(root / "plans"), release=str(root)), clear=True,
                        tools=str(root), image=True, folders=True, issuer={}, measure=dict(network="fixture", config={}),
                        identities=dict(identities=ids, redirect=dict(tls=tls)))
    initial.done["install"] = True
    # Use the actual fixed choices and persisted selection on each subsequent invocation.
    initial.save("choices", initial.fixed)
    journal = initial.root / "steps.json"
    request = initial.root / "requests/compose.json"

    def run(expected, trace, approve=None, **changes):
        current = Order(host, {**setup.load_choices(path), **changes}, approve)
        current.trace = []
        result = "returned"
        try:
            current.recorded()
            current.steps()
        except setup.Stop as stop:
            result = str(stop)
        assert (result, current.trace) == (expected, trace), (result, current.trace)
        return current

    before = journal.read_bytes()
    if primary and live:
        probe = root / "playback-probe.json"
        original = probe.read_bytes()
        probe.unlink()
        run("hns_primary_live_refused", [])
        probe.write_bytes(original)
        run("hns_primary_approval_missing", ["compose"])
        selected = request.read_bytes()
        output = Path(json.loads(selected)["output"])
        assert not output.exists() and not list(wizard.iterdir())
        run("hns_primary_approval_missing", ["compose"])
        assert request.read_bytes() == selected and journal.read_bytes() == before
        run("choices_changed", [], features=[])
        # Interrupted delivery: only the current file survived. No signature or archive.
        current = wizard / "primary-approval.json"
        initial.write(current, json.dumps({"body": {"sequence": 1}}))
        run("hns_primary_approval_damaged", ["compose"])
        assert journal.read_bytes() == before and not output.exists()

        # Independently model recovery after a prior host review. The receipt can
        # preserve a preparation but cannot attest the primary or authorize start.
        output.mkdir(mode=0o700)
        provision = output / "provision.json"
        initial.write(provision, "{}")
        pin = setup.sha256(provision)
        initial.write(output / "receipt.json", json.dumps({"files": {"provision.json": pin}, "review": {}}))
        initial.save("recognition", {"checkedSha256": pin})
        initial.save("attempts", 1)
        initial.save("prepare", dict(host=str(output), attempt="setup-1", commitment="a" * 64))
        initial.save("review", "a" * 64)
        reviewed = journal.read_bytes()
        run("fixture_before_signing", ["compose"])
        current.unlink()
        run("fixture_before_signing", ["compose"])
        assert journal.read_bytes() == reviewed and not list(wizard.iterdir())
        probe.write_text(json.dumps({**json.loads(original), "probeSha256": "9" * 64}))
        run("inputs_changed_after_prepare", [])
        probe.write_bytes(original)
        initial.write(provision, "changed")
        run("host_setup_composed_files_changed", ["compose"])
        assert journal.read_bytes() == reviewed
        return

    # Ordinary Live and a primary without Live both reach the attended call
    # after the review pause, without repeating preparation.
    run("awaiting_recognition_check", ["compose"])
    initial.save("recognition", {"checkedSha256": "f" * 64})
    paused = run("awaiting_review", ["compose", "check", "preflight", "setup-1"])
    prepared = paused.done["prepare"]
    run("approved_commitment_mismatch", ["compose"], "b" * 64)
    resumed = run("returned", ["compose", "signed", "temporary_agent", "provisioned", "credential",
                               "agent_unit", "units", "ready", "attend"], prepared["commitment"])
    assert resumed.done["prepare"] == prepared and resumed.done["attempts"] == 1
    assert resumed.done["review"] == prepared["commitment"] and not list(wizard.iterdir())


with tempfile.TemporaryDirectory(dir="/tmp") as folder, contextlib.redirect_stdout(io.StringIO()):
    witness(Path(folder), sys.argv[1] == "primary", sys.argv[2] == "live")
