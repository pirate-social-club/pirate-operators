"""Exercise Setup.steps and its journal. The parent runs ingress or full composition.
The host has no command runner, services, credentials or network.
"""
import contextlib
import fcntl
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import shutil
import tempfile

spec = importlib.util.spec_from_file_location("setup", "deploy/linux/web2-host-setup-cli.py")
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)


sys.path.insert(0, str(Path("deploy/bee-writer").resolve()))
from one_server import PlaybackAdmission


class PairWitness(PlaybackAdmission):
    """Inert independent inputs. Nothing here runs or configures a writer."""
    def __init__(self, pair):
        self.pair = pair
        self.observation = None

    def pending(self):
        return json.dumps(self.pair).encode()

    def current(self):
        return self.observation


class Host:
    def __init__(self, root):
        self.setup = self.keys = self.library = self.runtime = self.system = self.writer_etc = root
        self.docker = self.socket = str(root / "unused")
        self.writer = root / "no-writer"
        self.programs = root / "programs"

    @property
    def updates(self): return self
    def on(self, hold): return contextlib.nullcontext()
    def hold_updates(self): pass
    def account(self, *args): pass
    def own(self, path): pass
    def identity(self): return {}
    def low_ports_restricted(self): return False
    def interactive(self): return False
    def check(self): pass
    def dance_tools(self):
        """The real check, on the two programs of this test."""
        real = setup.Host()
        real.ffmpeg, real.ffprobe = str(self.programs / "ffmpeg"), str(self.programs / "ffprobe")
        real.dance_tools()


# A private primary after its approval, and each later run. Both programs are
# installed before the site's own units and checked again before every Wizard.
LAST = ["private_live", "credential", "agent_unit", "units", "ready", "private_ready", "attend"]
AGAIN = ["compose", "private_live", "private_ready", "attend"]


class Order(setup.Setup):
    interrupt = False
    bee = "ready"
    started = False

    def space(self): pass
    def owned(self, adopt): pass

    def writer_command(self, *args):
        if args[0] in ("--reserve-playback", "--bind-playback"):
            return super().writer_command(*args)
        assert args == ("--status",)
        return 0 if self.bee == "ready" else 3, {"status": self.bee, "site": self.c["hostname"], "public": {
            "swarmNodeUrl": "https://writer.example", "swarmGatewayUrl": "https://gateway.example",
            "paidOwner": "0x" + "7" * 40}}

    def node(self, script, flag, action, request_flag, request, installed=False, **options):
        if script == "web2-host-names-cli.ts":
            assert installed and action == "serve" and options["allow"] == (0, 2)
            self.trace.append("review" if "member" in json.loads(Path(request).read_bytes()) else "names")
            print(json.dumps(dict(review=request, decision=self.interrupt)), file=sys.__stdout__, flush=True)
            answer = json.loads(input())
            return (2 if answer["status"] == "closed" else 0), json.dumps(answer)
        assert script == "web2-host-compose-cli.ts" and (flag, request_flag) == ("--action", "--request")
        if action in ("ens", "validate-member", "member-proposal", "issue-member"):
            assert installed
            self.trace.append(action)
            print(json.dumps(dict(ens=request, action=action, observedKey=self.observed_key)), file=sys.__stdout__, flush=True)
            reply = json.loads(input())
            if "error" in reply:
                raise setup.Stop(reply["error"])
            if (action, self.interrupt) in (("member-proposal", "unconfirmed"), ("issue-member", "issued")):
                raise setup.Stop("fixture_interrupted")
            if action == "ens" and self.interrupt == "archive":
                raise setup.Stop("fixture_after_archive")
            return reply
        if action == "primary-trust":
            return {"state": "challenge-only"}
        if action == "identities":
            self.trace.append(action)
            assert json.loads((self.root / "steps.json").read_bytes())["playback_pair"] == self.h.playback_admission.pair
            sent = json.loads(Path(request).read_bytes())
            assert sent["serviceHash"] == "2" * 64 and "playbackHash" not in sent
            if self.interrupt == "reserved":
                raise setup.Stop("fixture_reserved")
            if hasattr(self.h, "identified"):
                print(json.dumps(dict(identify=request)), file=sys.__stdout__, flush=True)
                reply = json.loads(input())
                if "error" in reply:
                    raise setup.Stop(reply["error"])
                self.h.identified(reply["identities"])
                return reply
            return self.h.synthetic_identity
        if action == "validate-playback" and self.interrupt == "pair":
            self.trace.append(action)
            raise setup.Stop("fixture_before_compose")
        if action == "playback-attempt":
            print(json.dumps(dict(evidence=str(request))), file=sys.__stdout__, flush=True)
            reply = json.loads(input())
            if "error" in reply:
                raise setup.Stop(reply["error"])
            return reply
        if action == "validate-playback":
            # The ingress-only control has no installed release or full services.
            if not (self.inbox / "bootstrap-body.json").exists():
                return {"identities": self.done["identities"]["identities"], "servicesSha256": self.c["services"]["sha256"]}
            print(json.dumps(dict(validate=request)), file=sys.__stdout__, flush=True)
            reply = json.loads(input())
            if "error" in reply:
                self.trace.append(action)
                raise setup.Stop(reply["error"])
            return reply
        assert action == "compose"
        self.trace.append(action)
        print(json.dumps({"request": request, "interruptPlan": self.interrupt == "plan"}), file=sys.__stdout__, flush=True)
        reply = json.loads(input())
        if "error" in reply:
            raise setup.Stop(reply["error"])
        if self.interrupt == "receipt":
            raise setup.Stop("fixture_after_receipt")
        return reply

    def check(self): self.trace.append("check")
    def preflight(self): self.trace.append("preflight")

    def provision(self, action, flag=None, attempt=None):
        if action == "status":
            # Stand in for the provisioner's independent recomputation on a real host.
            attempt = self.state / "provision/attempts/setup-1"
            starts = [json.loads((attempt / f"start-{kind}.json").read_bytes()) for kind in ("bootstrap", "binding-policy")]
            public = self.keys / "issuer/issuer-public.json"
            issuer_digest = json.loads(public.read_bytes())["issuerDigest"] if public.exists() else "4" * 64
            return dict(installationId=self.id, issuerDigest=issuer_digest, commitmentDigest="a" * 64,
                        incompleteStarts=starts, reusableSignatures=[], signingPairs=[])
        assert (action, flag) == ("prepare", "--attempt")
        if self.interrupt == "before-prepare":
            raise setup.Stop("fixture_before_prepare")
        self.trace.append(attempt)
        if (self.host / "provision.json").exists():
            print(json.dumps(dict(provision=str(self.host / "provision.json"))), file=sys.__stdout__, flush=True)
            return json.loads(input())
        return {"attemptId": attempt, "commitmentDigest": "a" * 64, "dockerSocketGid": 1}

    def save(self, name, result):
        if name == "prepare" and self.interrupt == "after-prepare":
            raise setup.Stop("fixture_after_prepare")
        saved = super().save(name, result)
        if name == "playback_intent" and self.interrupt == "intent":
            raise setup.Stop("fixture_after_intent")
        return saved

    def step(self, name, action):
        # Simulate external effects as journal markers. Never call a signer or an agent.
        if name in getattr(self.h, "layout_markers", {}):
            return super().step(name, lambda: self.h.layout_markers[name])
        if name in ("signed", "temporary_agent", "provisioned", "credential", "agent_unit", "units", "ready"):
            def marker():
                if self.interrupt and name == "signed":
                    raise setup.Stop("fixture_before_signing")
                self.trace.append(name)
                return True
            return super().step(name, marker)
        return super().step(name, action)

    # test/web2-private-live-install.test.ts has the real ones.
    def private_start(self): self.started = True
    def private_live(self): self.trace.append("private_live")
    def private_ready(self): self.trace.append("private_ready")

    def attend(self):
        self.trace.append("attend")


def every_feature(root, run, layout, choices, path, journal, initial):
    """One new site with everything, from the first run to a run after its first visit. Ways this can fail:
    1. A step refuses a combination that each feature passes by itself.
    2. The one request for the keys leaves out the drawing key, the entrance or the writer's right.
    3. The approved files differ from the choices, or a later run changes a file, a key or the journal.
    4. Dance without ffmpeg goes on to the first approval, or stops only after something was made.
    """
    keys, state = initial.keys, root / "state"

    def entrance(*flags):
        """Setup's own entrance. This test holds the lock, so no step can begin."""
        with open(initial.root / "lock", "a") as lock, contextlib.redirect_stderr(io.StringIO()) as errors:
            fcntl.flock(lock, fcntl.LOCK_EX)
            before = {(str(f), f.lstat().st_ino, f.lstat().st_ctime_ns) for f in root.rglob("*")}
            assert setup.main([str(path), *flags], initial.h) == 1
            assert {(str(f), f.lstat().st_ino, f.lstat().st_ctime_ns) for f in root.rglob("*")} == before
        return json.loads(errors.getvalue())["error"]

    path.write_text(json.dumps({k: v for k, v in choices.items() if k not in ("services", "ensName")}))
    assert entrance("--require-discussion", initial.agreed) == "dance_tools_missing"
    initial.h.programs.mkdir()
    for name in ("ffmpeg", "ffprobe"):
        program = initial.h.programs / name
        program.write_text(f"""#!/bin/sh
if [ "$1" = -version ]; then echo "{name} version 6.1.1 Copyright"; exit; fi
echo " V....D libx264 H.264"
echo " A....D aac AAC"
""")
        program.chmod(0o755)
    begun = run("awaiting_services", ["identities"])
    sent = json.loads((initial.root / "requests/identities.json").read_bytes())
    assert {"serviceHash", "drawing", "redirect", "communityKey"} <= sent.keys()
    drawing = begun.done["identities"]["drawing"]
    shown = begun.report["public"]
    assert shown["drawingWallet"] == drawing["drawingWallet"] and shown["hnsRecords"]
    assert drawing["drawingWallet"] not in (*shown["addresses"].values(), layout["services"]["controller"])
    assert begun.done["choices"]["discussionAppId"] == layout["services"]["songEngagement"]["veryAppId"]
    before = journal.read_bytes()
    assert run("awaiting_services", []).report["public"] == shown and journal.read_bytes() == before

    path.write_text(json.dumps({k: v for k, v in choices.items() if k != "services"}))
    named = run("awaiting_services", ["member-proposal", "review", "issue-member", "validate-member", "ens"], asking=True)
    assert run("awaiting_services", ["ens"]).done == named.done

    path.write_text(json.dumps(choices))
    composed = run("awaiting_recognition_check", ["ens", "compose"])
    composed.save("recognition", {"checkedSha256": composed.saved["files"]["provision.json"]})
    prepared = run("awaiting_review", ["ens", "compose", "check", "preflight", "setup-1"])
    commitment = prepared.done["prepare"]["commitment"]
    # The first approval: with ffmpeg it gets as far as the lock, without it no further than the check.
    assert entrance("--approve", commitment) == "setup_already_running"
    ffmpeg = initial.h.programs / "ffmpeg"
    ffmpeg.rename(ffmpeg.with_name("gone"))
    assert entrance("--approve", commitment) == "dance_tools_missing"
    ffmpeg.with_name("gone").rename(ffmpeg)
    run("approved_commitment_mismatch", ["compose"], "b" * 64)
    installed = run("returned", ["compose", "signed", "temporary_agent", "provisioned", *LAST], commitment)
    assert installed.done["review"] == commitment and installed.done["attempts"] == 1

    provision, identities = prepared.host / "provision.json", initial.root / "public/identities.json"
    tracked = [journal, path, identities, Path(choices["services"]["file"]), Path(drawing["drawingKeyFile"]),
               keys / "ens/member.json", state / "phone/address-ed25519.pkcs8.der", Path(named.done["ens"]["admissionFile"]),
               *sorted(prepared.host.iterdir()), *sorted((state / "inputs").iterdir()), *sorted((keys / "roles").iterdir())]

    def kept():
        return [(str(f), f.stat().st_ino, f.stat().st_ctime_ns, setup.sha256(f)) for f in tracked]

    before = kept()
    if sys.argv[3:] == ["journey"]:
        print(json.dumps(dict(approved=str(provision), issuer=str(keys / "issuer"), choices=str(path),
                              identities=str(identities))), file=sys.__stdout__, flush=True)
        assert input() == "done" and kept() == before
    for _ in range(2):
        assert run("returned", AGAIN).done == installed.done
    assert kept() == before


def witness(root, primary, live, mode, everything=False):
    full = mode not in ("primary", "ordinary", "playback-pair")
    hostname = "club.eth" if mode == "member-preset" else "club.77c" if full else "site.example"
    journey = sys.argv[3:] == ["journey"]
    if journey:
        hostname = "upstream.test"  # Match the isolated HTTPS upstream and support ordinary publisher login.
    ip = "192.0.2.1"
    host = Host(root)
    services = root / "services"
    services.write_text(json.dumps({"live": {} if primary else {"swarmNodeUrl": "https://writer.example"}} if live else {}))
    if full:
        # The renderer needs the installed path. No directory or unit is created there.
        host.runtime = setup.Host.runtime
        print(json.dumps(dict(root=str(root), hostname=hostname)), file=sys.__stdout__, flush=True)
        layout = json.loads(input())
        services.write_text(json.dumps(layout["services"]))
    choices = dict(schema="pirate.web2-host-setup/1", hostname=hostname, serverIpv4=ip, serviceUser="operator",
                   shipment=dict(directory=str(root), sha256="1" * 64),
                   features=layout["features"] if everything else ["live"] if live else [],
                   services=dict(file=str(services), sha256=setup.sha256(services)))
    if primary:
        choices["hostnameMode"] = "hns-primary"
    if everything:
        choices.update(drawingSender=True, installDocker=True)
    if journey or everything:
        # Exercise choices.py validation, Setup.fixed persistence and choices_changed refusal.
        # Setup.identities() is bypassed below by preseeded initial.done["identities"].
        choices["communityKey"] = "0x" + "a" * 64
    if mode.startswith("member"):
        if mode not in ("member-visits", "member-pointer", "member-resolver"):
            choices["ensName"] = "site.eth"
        member = layout["member"]
        layout["bootstrap"]["files"].update(member["files"])
        layout["bootstrap"]["sourceHead"] = member["sourceHead"]
        shutil.copytree(member["release"], root / "release")
    path = root / "choices"
    path.write_text(json.dumps(choices))
    if primary:
        pin, setup.PRIMARY_REGISTRAR_SHA256 = setup.PRIMARY_REGISTRAR_SHA256, None
        with contextlib.redirect_stderr(io.StringIO()) as errors:
            assert setup.main([str(path)], host) == 1
        setup.PRIMARY_REGISTRAR_SHA256 = pin
        assert json.loads(errors.getvalue()) == {"error": "hns_primary_trust_unavailable"}

    # Start at the measured layout boundary. Only the full case has a disposable TLS leaf.
    if everything:  # The first run names the app for comments, and no services file yet.
        path.write_text(json.dumps({k: v for k, v in choices.items() if k not in ("services", "ensName")}))
    initial = Order(host, setup.load_choices(path))
    if everything:
        initial.agreed = layout["services"]["songEngagement"]["veryAppId"]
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
        if mode == "playback-authority":
            fixture_right = b"fixture-playback-" * 3
            site["playbackHash"] = hashlib.sha256(fixture_right).hexdigest()
        piece = sys.modules["one_server"].PIECE
        endpoints = dict(writerHost="writer.example", gatewayHost="gateway.example")
        pair = dict(site=hostname, serviceIP=ip, serviceHash=site["serviceHash"], playbackHash=site["playbackHash"],
                    paidOwner="0x" + "7" * 40, **endpoints, **piece)
        admission = PairWitness(pair)

        def observe():
            rows = json.dumps([site]).encode()
            proxy = json.dumps(dict(sites=[site], **endpoints)).encode()
            for name, data in (("sites", rows), ("public", proxy)):
                (root / (name + ".json")).write_bytes(data)
            files = ("a" * 64, "b" * 64, "c" * 64, hashlib.sha256(proxy).hexdigest(), "d" * 64)
            bound = json.dumps(dict(pair, feedOwner=ids["addresses"]["live-feed"])).encode()
            admission.observation = (bound, rows, proxy, files, hashlib.sha256("".join(files).encode()).hexdigest())

        if everything:
            def identified(made):
                ids["addresses"] = made["addresses"]
                site["feedOwner"] = made["addresses"]["live-feed"].removeprefix("0x")
                observe()
            host.playback_admission, host.identified = admission, identified
        elif mode != "playback-pair":
            # Existing witnesses start after the identities step.
            host.playback_admission = admission
            initial.done["playback_pair"] = admission.reserve(hostname, ip)
            observe()
    initial.done.update(shipment=True, engine=dict(daemonId="fixture", gid=1), caddy=str(path),
                        verify=dict(plans=str(root / "plans"), release=str(root)), clear=True,
                        tools=str(root), image=True, folders=True, issuer={}, measure=dict(network="fixture", config={}),
                        identities=dict(identities=ids, redirect=dict(tls=tls)))
    if full:
        state = root / "state"
        state.mkdir(mode=0o700)
        wizard.rename(state / "wizard")
        wizard = state / "wizard"
        inputs = state / "inputs"
        inputs.mkdir(mode=0o700)
        if not everything:
            initial.write(inputs / "upstream-ca.crt", "fixture")
        initial.write(inputs / "ingress-ca.pem", "fixture")
        initial.write(Path(host.docker), "fixture")
        if not everything:
            ids.update(schema="pirate.web2-host-identities/1", communityKey="0x" + "a" * 64,
                       durableScope="fixture", upstreamCaSha256=setup.sha256(inputs / "upstream-ca.crt"))
        if journey:
            ids["communityId"] = layout["services"]["communityId"]
        ids["addresses"]["publisher"] = layout["publisher"] if journey else "0x" + "1" * 40
        initial.inbox.mkdir(mode=0o700)
        (initial.root / "public").mkdir(mode=0o700)
        initial.write(initial.inbox / "bootstrap-body.json", json.dumps(layout["bootstrap"]))
        if not everything:
            initial.write(initial.root / "public/identities.json", json.dumps(ids))
        initial.done.update(verify=dict(plans=str(state / "plans"), release=str(root / "release")),
                            issuer=dict(issuerDigest="4" * 64, trust=dict(keyId="host", spki="fixture")),
                            identities=dict(identities=ids, redirect=dict(tls=layout["tls"])))
    fresh = mode in ("member-visits", "member-pointer", "member-resolver", "member-preset", "member-reentry", "member-resume",
                     "member-fresh", "member-unconfirmed", "member-conflict", "member-approved", "member-local")
    if everything:
        shutil.copytree(member["issuer"], initial.keys / "issuer")
        initial.done["issuer"] = json.loads((initial.keys / "issuer/issuer-public.json").read_bytes())
        for name in ("roles", "drawing", "redirect", "ens"):
            (initial.keys / name).mkdir(mode=0o700, exist_ok=True)
        # The real identities step makes every key. Docker's measurement and the import stay markers.
        del initial.done["identities"]
        host.layout_markers = dict(measure=initial.done.pop("measure"), install=True)
    elif mode.startswith("member"):
        initial.done["identities"]["redirect"]["records"] = layout["records"]
        shutil.copytree(member["issuer"], initial.keys / "issuer")
        initial.done["issuer"] = json.loads((initial.keys / "issuer/issuer-public.json").read_bytes())
        if not fresh:
            (state / "phone").mkdir(mode=0o700)
            (root / "phone-fixture").rename(state / "phone/address-ed25519.pkcs8.der")
    if not everything:
        initial.done["install"] = True
    if mode == "playback-pair":
        host.synthetic_identity = initial.done.pop("identities")
        host.synthetic_identity["redirect"]["records"] = []
        host.layout_markers = {k: initial.done.pop(k) for k in ("measure", "install")}
        later = choices.pop("services")
        path.write_text(json.dumps(choices))
    # Use the actual fixed choices and persisted selection on each subsequent invocation.
    initial.save("choices", initial.fixed)
    journal = initial.root / "steps.json"
    request = initial.root / "requests/compose.json"

    def run(expected, trace, approve=None, interrupt=False, observed_key=False, asking=False, **changes):
        current = Order(host, {**setup.load_choices(path), **changes}, approve)
        current.trace, current.interrupt, current.asking = [], interrupt, asking
        current.observed_key = observed_key
        result = "returned"
        try:
            current.recorded()
            current.steps()
        except setup.Stop as stop:
            result = str(stop)
            current.report = stop.report
            if result == "private_live_attempt_incomplete":
                assert stop.report["ready"] is False and "setup-1" in stop.report["next"]
        if expected == "ens_mirror_config_invalid":
            assert "issuing" not in json.loads(journal.read_bytes()).get("member", {}), (result, current.trace, "reserved")
        assert (result, current.trace) == (expected, trace), (result, current.trace)
        return current

    if everything:
        return every_feature(root, run, layout, choices, path, journal, initial)

    if mode == "playback-pair":
        run("hns_primary_live_refused", [])
        host.playback_admission = admission
        run("fixture_reserved", ["identities"], interrupt="reserved")
        reserved = journal.read_bytes()
        pair.update(serviceHash="3" * 64, playbackHash="2" * 64)
        run("live_writer_admission_changed", [])
        assert journal.read_bytes() == reserved
        pair.update(serviceHash="2" * 64, playbackHash="3" * 64)
        run("awaiting_services", ["identities"])
        run("awaiting_services", [])
        paused = journal.read_bytes()
        run("hns_primary_live_refused", [], services=later)
        # Both lists and the stamp agree with the substituted pair. The reservation must still win.
        site["playbackHash"] = pair["playbackHash"] = "8" * 64
        observe()
        run("hns_primary_live_refused", [], services=later)
        assert journal.read_bytes() == paused and not request.exists()
        site["playbackHash"] = pair["playbackHash"] = "3" * 64
        observe()
        del host.playback_admission
        run("hns_primary_live_refused", [], services=later)
        host.playback_admission = admission
        run("fixture_before_compose", ["validate-playback"], interrupt="pair", services=later)
        chosen = json.loads(request.read_bytes())["facts"]["playback"]["privateWriter"]
        assert chosen == dict(piece, serviceIP=ip, serviceHash="2" * 64, playbackHash="3" * 64, feedOwner="0x" + "4" * 40)
        assert journal.read_bytes() == paused and not list(wizard.iterdir())
        return

    if mode.startswith("member"):
        selection = initial.keys / "ens/member.json"
        if fresh:
            # Neither paired names nor delivery of services authorizes phone access.
            key = state / "phone/address-ed25519.pkcs8.der"
            review = ["member-proposal", "review"]
            def refuse_choices(data, error):
                before = journal.read_bytes()
                path.write_text(json.dumps(data))
                try:
                    setup.load_choices(path)
                except setup.Stop as stop:
                    assert str(stop) == error, str(stop)
                else:
                    raise AssertionError("accepted invalid choices: " + error)
                assert journal.read_bytes() == before

            if mode == "member-preset":
                refuse_choices({**choices, "ensName": hostname}, "choices_ens_name_invalid")
                assert not key.parent.exists() and not (initial.keys / "names/names.json").exists()
                path.write_text(json.dumps({k: v for k, v in choices.items() if k != "services"}))
                paused = run("awaiting_services", [*review, "issue-member", "validate-member", "ens"], asking=True)
                assert paused.done["ens"]["chosen"]["ensName"] == "site.eth" and key.exists()
                return
            if mode in ("member-visits", "member-pointer", "member-resolver"):
                empty = {k: v for k, v in choices.items() if k != "services"}
                path.write_text(json.dumps(empty))
                cancelled = run("awaiting_names", ["names", *review], asking=True, interrupt="cancel")
                assert cancelled.done["names"]["ens"] == "site.eth" and not list(selection.parent.iterdir())
                original = setup.sha256(key)
                run("host_setup_ens_member_required", [])
                assert not list(selection.parent.iterdir())
                trace = [*review, "issue-member", "validate-member", "ens"]
                if mode == "member-visits":
                    paused = run("awaiting_services", trace, asking=True)
                elif mode == "member-resolver":
                    stopped = run("ens_name_unread", trace, asking=True)
                    assert stopped.report["reason"] == "ens_rpc_unavailable"
                    assert list(selection.parent.iterdir()) == [selection] and "ens" not in stopped.done
                    assert stopped.done["member"] == {"digest": stopped.done["member_input"]["approved"]}
                    signed = selection.read_bytes()
                    retry = {**empty, "ensName": "site.eth", "ensRpcUrl": "https://rpc.example/"}
                    refuse_choices({**retry, "ensMirrorAdmissionFile": str(root / "external")}, "hns_primary_selection_invalid")
                    path.write_text(json.dumps({**retry, "ensName": "other.eth"}))
                    run("names_chosen_twice", [])
                    path.write_text(json.dumps(retry))
                    initial.write(selection, json.dumps(member["selected"]))
                    run("host_setup_ens_member_changed", ["validate-member"])
                    assert list(selection.parent.iterdir()) == [selection]
                    initial.write(selection, signed)
                    paused = run("awaiting_services", ["validate-member", "ens"])
                    assert paused.done["member_input"] == stopped.done["member_input"] and selection.read_bytes() == signed
                    body = json.loads(Path(paused.done["ens"]["admissionFile"]).read_bytes())["body"]
                    assert body["receipt"]["member"] == json.loads(signed)["body"]
                    assert body["ensConfig"]["rpcUrl"] == retry["ensRpcUrl"] and body["ensConfig"]["allowCreate"] is True
                    assert len(list(selection.parent.glob("*/admission.json"))) == 1
                else:
                    pointer = member["ensKey"]
                    stopped = run("ens_key_not_named", trace, asking=True, observed_key=True)
                    assert stopped.report["ipns"] == pointer["ipns"]
                    signed = selection.read_bytes()
                    keyed = {**empty, "ensName": "site.eth", "ensKey": pointer}
                    path.write_text(json.dumps({**keyed, "ensName": "other.eth"}))
                    run("names_chosen_twice", [], observed_key=True)
                    wrong = pointer["ipns"][:-1] + ("0" if pointer["ipns"][-1] != "0" else "1")
                    path.write_text(json.dumps({**keyed, "ensKey": {**pointer, "ipns": wrong}}))
                    run("ens_key_differs", ["validate-member", "ens"], observed_key=True)
                    assert list(selection.parent.iterdir()) == [selection] and selection.read_bytes() == signed
                    path.write_text(json.dumps(keyed))
                    paused = run("awaiting_services", ["validate-member", "ens"], observed_key=True)
                    assert selection.read_bytes() == signed
                    config = json.loads(Path(paused.done["ens"]["admissionFile"]).read_bytes())["body"]["ensConfig"]
                    assert config["expectedIpns"] == pointer["ipns"] and config["allowCreate"] is False
                assert setup.sha256(key) == original
                assert json.loads(selection.read_bytes())["body"]["phone"]["origins"] == ["https://site.eth"]
                admission = Path(paused.done["ens"]["admissionFile"])
                saved = admission.stat().st_ctime_ns
                assert run("awaiting_services", ["ens"], observed_key=mode == "member-pointer").done == paused.done
                assert admission.stat().st_ctime_ns == saved and setup.sha256(key) == original
                return

            before = journal.read_bytes()
            for supplied in (True, False):
                path.write_text(json.dumps({k: v for k, v in choices.items() if supplied or k != "services"}))
                absent = run("host_setup_ens_member_required", ["validate-member"])
                assert journal.read_bytes() == before and not list(selection.parent.iterdir())
                assert not key.parent.exists() and not (state / "provision").exists()
            if mode == "member-fresh":
                assert "--names" in absent.report.get("next", ""), str(absent.report.get("error"))
            if mode == "member-local":
                # Local ENS validation precedes creation. A definite refusal must
                # still allow a corrected choice on this same installation.
                invalid = {**member["ensKey"], "label": "self"}
                run("ens_mirror_config_invalid", ["member-proposal"], asking=True, ensKey=invalid)
                assert not key.parent.exists() and not selection.exists()
                run("awaiting_names", ["member-proposal", "review"], asking=True, interrupt="cancel")
                assert key.is_file() and not selection.exists()
                run("host_setup_ens_member_required", [])
                assert not list(selection.parent.iterdir())
                return
            if mode == "member-conflict":
                key.parent.mkdir(mode=0o700)
                (root / "phone-fixture").rename(key)
                original = setup.sha256(key)
                run("host_setup_ens_phone_changed", [], asking=True)
                assert setup.sha256(key) == original and not selection.exists() and journal.read_bytes() == before
                return
            if mode == "member-unconfirmed":
                run("fixture_interrupted", ["member-proposal"], asking=True, interrupt="unconfirmed")
                original = setup.sha256(key)
                stopped = run("host_setup_ens_phone_interrupted", [], asking=True)
                assert "interrupted" in stopped.report.get("next", "") and "new or emptied server" in stopped.report.get("next", "")
                assert setup.sha256(key) == original and not selection.exists()
                without_names = run("host_setup_ens_phone_interrupted", [], asking=False)
                assert "interrupted" in without_names.report.get("next", "") and "new or emptied server" in without_names.report.get("next", "")
                key.unlink()
                gone = run("host_setup_ens_phone_interrupted", [], asking=True)
                assert "interrupted" in gone.report.get("next", "")
                assert not key.exists()
                return

            run("awaiting_names", review, asking=True, interrupt="cancel")
            saved = journal.read_bytes()
            assert not selection.exists() and not list(selection.parent.iterdir())
            original = setup.sha256(key)
            def replace_name(approved):
                preset = path.read_bytes()
                path.write_text(json.dumps({k: v for k, v in choices.items() if k not in ("ensName", "services")}))
                if approved:
                    run("host_setup_ens_member_changed", ["names"], asking=True, interrupt="replace")
                else:
                    run("host_setup_ens_phone_changed", ["names", "member-proposal"], asking=True, interrupt="replace")
                path.write_bytes(preset)

            if mode == "member-reentry":
                replace_name(False)
                assert not selection.exists() and setup.sha256(key) == original
                run("awaiting_names", review, asking=True, interrupt="cancel")
                assert journal.read_bytes() == saved
            run("choices_changed", [], asking=True, serverIpv4="192.0.2.2")
            if journey:
                run("choices_changed", [], asking=True, communityKey="0x" + "b" * 64)
            key.rename(root / "original")
            (root / "phone-fixture").rename(key)
            run("host_setup_ens_phone_changed", ["member-proposal"], asking=True)
            assert not selection.exists() and journal.read_bytes() == saved
            (root / "original").replace(key)
            run("host_setup_ens_phone_changed", ["member-proposal"], asking=True, ensName="other.eth")
            assert journal.read_bytes() == saved
            if mode == "member-approved":
                run("fixture_interrupted", [*review, "issue-member"], asking=True, interrupt="issued")
                saved = journal.read_bytes()
                selection.rename(root / "held")
                run("host_setup_ens_member_required", ["validate-member"])
                assert journal.read_bytes() == saved and not selection.exists()
                initial.write(selection, json.dumps(member["selected"]))
                run("host_setup_ens_member_changed", ["validate-member"])
                (root / "held").replace(selection)
                trace = []
            else:
                trace = [*review, "issue-member"]
            paused = run("awaiting_services", [*trace, "validate-member", "ens"], asking=bool(trace))
            approved = json.loads(selection.read_bytes())["body"]
            origins = ["https://site.eth"] + (["https://site.eth.limo"] if mode == "member-approved" else [])
            assert approved["phone"]["origins"] == origins and setup.sha256(key) == original
            assert approved["phone"]["publicKey"].encode() not in journal.read_bytes()
            admission = Path(paused.done["ens"]["admissionFile"])
            assert json.loads(admission.read_bytes())["body"]["receipt"]["member"] == approved
            def unchanged():
                return [(f.stat().st_ino, f.stat().st_ctime_ns, setup.sha256(f)) for f in (selection, key, admission)]
            snapshot = unchanged()
            if mode == "member-resume":
                replace_name(True)
            assert run("awaiting_services", ["ens"]).done == paused.done and unchanged() == snapshot
            path.write_text(json.dumps(choices))
            first = run("awaiting_recognition_check", ["ens", "compose"])
            assert json.loads((first.host / "provision.json").read_bytes())["bindingPolicyBody"]["ingress"]["phone"] == approved["phone"]
            first.save("recognition", {"checkedSha256": first.saved["files"]["provision.json"]})
            prepared = run("awaiting_review", ["ens", "compose", "check", "preflight", "setup-1"])
            assert prepared.done["attempts"] == 1 and unchanged() == snapshot
            if journey:
                provision = prepared.host / "provision.json"
                identities_file = initial.root / "public/identities.json"
                assert json.loads(journal.read_bytes())["choices"]["communityKey"] == choices["communityKey"]
                tracked = (selection, key, admission, provision, path, services, identities_file, journal,
                           prepared.host / "receipt.json", prepared.host / "application-profile.json",
                           prepared.host / "private-live.json", prepared.host / "private-live-units.json",
                           prepared.host / "private-author.json", prepared.host / "private-author-units.json")
                journey_snapshot = [(f.stat().st_ino, f.stat().st_ctime_ns, setup.sha256(f)) for f in tracked]
                print(json.dumps(dict(approved=str(provision), issuer=str(initial.keys / "issuer"),
                                      choices=str(path), identities=str(identities_file))),
                      file=sys.__stdout__, flush=True)
                assert input() == "done" and unchanged() == snapshot
                assert [(f.stat().st_ino, f.stat().st_ctime_ns, setup.sha256(f)) for f in tracked] == journey_snapshot
            return
        if mode != "member":
            initial.directory(selection.parent)
            initial.write(selection, json.dumps(member["selected"]))
            without_services = {k: v for k, v in choices.items() if k != "services"}
            path.write_text(json.dumps(without_services))
            keyed = {**without_services, "ensKey": member["ensKey"]}

            def artifacts():
                return {file: (file.stat().st_ino, file.stat().st_ctime_ns, setup.sha256(file))
                        for pattern in ("*/page/car/site.car", "*/admission.json")
                        for file in selection.parent.glob(pattern)}

            if mode in ("member-visible", "member-empty"):
                # An explicit key is valid in both cases. Only the observation changes.
                visible = mode == "member-visible"
                path.write_text(json.dumps(keyed))
                run("fixture_after_archive", ["validate-member", "ens"], interrupt="archive", observed_key=visible)
                pending = journal.read_bytes()
                assert "ens" not in json.loads(pending)
                snapshot = artifacts()
                assert sorted(file.name for file in snapshot) == ["admission.json", "site.car"]
                stopped = run("host_setup_ens_member_changed", ["ens"], observed_key=not visible)
                assert "restore" in stopped.report["next"].lower()
                assert journal.read_bytes() == pending and artifacts() == snapshot
                assert not (state / "provision").exists()

                admission = next(file for file in snapshot if file.name == "admission.json")
                incomplete = json.loads(pending)
                del incomplete["member"]["issuing"]
                initial.write(journal, json.dumps(incomplete))
                run("host_setup_ens_admission_changed", [], observed_key=visible)
                assert json.loads(journal.read_bytes()) == incomplete and artifacts() == snapshot
                initial.write(journal, pending)
                admission.parent.rename(root / "missing")
                run("host_setup_ens_admission_changed", [], observed_key=visible)
                assert not artifacts() and journal.read_bytes() == pending
                (root / "missing").rename(admission.parent)
                assert artifacts() == snapshot
                admission.rename(root / "held")
                run("host_setup_ens_admission_changed", ["ens"], observed_key=visible)
                assert not admission.exists() and journal.read_bytes() == pending
                (root / "held").rename(admission)
                assert setup.sha256(admission) == snapshot[admission][2]
                snapshot = artifacts()

                paused = run("awaiting_services", ["ens"], observed_key=visible)
                assert paused.done["ens"]["content"] == ("ipns" if visible else "none")
                assert paused.done["ens"]["admissionFile"] == str(admission)
                assert run("awaiting_services", ["ens"], observed_key=visible).done == paused.done
                assert artifacts() == snapshot and not (state / "provision").exists()
                path.write_text(json.dumps({**choices, "ensKey": member["ensKey"]}))
                first = run("awaiting_recognition_check", ["ens", "compose"], observed_key=visible)
                assert first.done["ens"] == paused.done["ens"]
                policy = json.loads((first.host / "provision.json").read_bytes())["bindingPolicyBody"]
                assert policy["ensMirrorAdmissionSha256"] == setup.sha256(admission)
                first.save("recognition", {"checkedSha256": first.saved["files"]["provision.json"]})
                prepared = run("awaiting_review", ["ens", "compose", "check", "preflight", "setup-1"], observed_key=visible)
                assert prepared.done["attempts"] == 1
                path.write_text(json.dumps(choices))
                run("inputs_changed_after_prepare", [])
                path.write_text(json.dumps({**choices, "ensKey": member["ensKey"]}))
                assert run("awaiting_review", ["compose"]).done == prepared.done
                assert artifacts() == snapshot
                return

            if mode.startswith(("member-first-", "member-retry-")):
                _, stage, field = mode.split("-")
                key = member["ensKey"]
                if stage == "retry":
                    stopped = run("ens_key_not_named", ["validate-member", "ens"], observed_key=True)
                    assert stopped.report["ipns"] == key["ipns"]
                    assert set(stopped.done["member"]) == {"digest"}
                before = journal.read_bytes()
                valid = {**keyed, "ensRpcUrl": "https://rpc.example/"}
                invalid = dict(valid)
                if field == "rpc":
                    invalid["ensRpcUrl"] += "a" * (513 - len(valid["ensRpcUrl"]))
                elif field == "ipns":
                    invalid["ensKey"] = {**key, "ipns": "k51" + "0" * 40}
                else:
                    invalid["ensKey"] = {**key, "label": {"self": "self", "dot": ".", "dots": ".."}[field]}
                path.write_text(json.dumps(invalid))
                run("ens_mirror_config_invalid", ["validate-member"], observed_key=True)
                assert journal.read_bytes() == before and not artifacts() and not (state / "provision").exists()

                path.write_text(json.dumps(valid))
                if stage == "retry" and field == "self":
                    initial.write(selection, json.dumps(member["changed"]))
                    run("host_setup_ens_member_changed", ["validate-member"], observed_key=True)
                    assert journal.read_bytes() == before and not artifacts()
                    initial.write(selection, json.dumps(member["selected"]))
                paused = run("awaiting_services", ["validate-member", "ens"], observed_key=True)
                if stage == "retry":
                    assert paused.done["member"]["digest"] == json.loads(before)["member"]["digest"]
                snapshot = artifacts()
                assert sorted(file.name for file in snapshot) == ["admission.json", "site.car"]
                body = json.loads(Path(paused.done["ens"]["admissionFile"]).read_bytes())["body"]
                assert body["ensConfig"]["expectedIpns"] == key["ipns"] and body["receipt"]["member"] == member["selected"]["body"]
                path.write_text(json.dumps({**valid, "services": choices["services"]}))
                first = run("awaiting_recognition_check", ["ens", "compose"], observed_key=True)
                first.save("recognition", {"checkedSha256": first.saved["files"]["provision.json"]})
                prepared = run("awaiting_review", ["ens", "compose", "check", "preflight", "setup-1"], observed_key=True)
                assert prepared.done["attempts"] == 1 and artifacts() == snapshot
                assert run("awaiting_review", ["compose"]).done == prepared.done and artifacts() == snapshot
                return

            if mode == "member-key":
                stopped = run("ens_key_not_named", ["validate-member", "ens"], observed_key=True)
                assert stopped.report["ipns"] == member["ensKey"]["ipns"] and not artifacts()
                assert "ensKey" in stopped.report["next"] and "remove" not in stopped.report["next"]
                path.write_text(json.dumps(keyed))
                paused = run("awaiting_services", ["validate-member", "ens"], observed_key=True)
                config = json.loads(Path(paused.done["ens"]["admissionFile"]).read_bytes())["body"]["ensConfig"]
                assert config["expectedIpns"] == member["ensKey"]["ipns"] and config["allowCreate"] is False
                snapshot = artifacts()
                assert sorted(file.name for file in snapshot) == ["admission.json", "site.car"]
                assert "attempts" not in paused.done
                saved = journal.read_bytes()
                missing = run("host_setup_ens_member_changed", ["ens"])
                assert "restore" in missing.report["next"].lower() and journal.read_bytes() == saved
                assert run("awaiting_services", ["ens"], observed_key=True).done == paused.done
                assert artifacts() == snapshot
                return

            run("fixture_after_archive", ["validate-member", "ens"], interrupt="archive")
            snapshot = artifacts()
            assert sorted(file.name for file in snapshot) == ["admission.json", "site.car"]
            pending = journal.read_bytes()
            path.write_text(json.dumps(keyed))
            run("host_setup_ens_admission_changed", ["ens"], observed_key=True)
            assert journal.read_bytes() == pending and artifacts() == snapshot
            path.write_text(json.dumps(without_services))
            paused = run("awaiting_services", ["ens"])
            saved = journal.read_bytes()
            assert "attempts" not in paused.done and "playback_intent" not in paused.done
            assert run("awaiting_services", ["ens"]).done == paused.done and artifacts() == snapshot
            stopped = run("ens_key_not_named", ["ens"], observed_key=True)
            assert stopped.report["ipns"] == member["ensKey"]["ipns"]
            path.write_text(json.dumps(keyed))
            try:
                run("host_setup_ens_member_changed", [], observed_key=True)
            finally:
                assert artifacts() == snapshot, (len(snapshot), len(artifacts()))
            assert "restore" in stopped.report["next"].lower() and "remove" not in stopped.report["next"]
            path.write_text(json.dumps({k: v for k, v in without_services.items() if k != "ensName"}))
            run("inputs_changed_after_prepare", [])
            assert journal.read_bytes() == saved and not (state / "provision").exists()
            admission = Path(paused.done["ens"]["admissionFile"])
            admission.rename(root / "held")
            path.write_text(json.dumps(without_services))
            run("host_setup_ens_admission_changed", ["ens"])
            assert not admission.exists() and journal.read_bytes() == saved
            (root / "held").rename(admission)
            snapshot = artifacts()
            path.write_text(json.dumps(choices))
            first = run("awaiting_recognition_check", ["ens", "compose"])
            assert first.done["ens"] == paused.done["ens"] and artifacts() == snapshot
            first.save("recognition", {"checkedSha256": first.saved["files"]["provision.json"]})
            prepared = run("awaiting_review", ["ens", "compose", "check", "preflight", "setup-1"])
            assert prepared.done["attempts"] == 1
            saved = journal.read_bytes()
            run("inputs_changed_after_prepare", [], ensKey=member["ensKey"])
            assert run("awaiting_review", ["compose"]).done == prepared.done
            assert journal.read_bytes() == saved and artifacts() == snapshot
            return

        no_selection = journal.read_bytes()
        run("host_setup_ens_member_required", ["validate-member"])
        assert journal.read_bytes() == no_selection and not list(wizard.iterdir())
        initial.write(selection, "{}")
        run("host_setup_ens_member_invalid", ["validate-member"])
        assert journal.read_bytes() == no_selection
        for field, error in (("otherSite", "host_setup_ens_member_changed"), ("otherKey", "host_setup_ens_phone_changed")):
            initial.write(selection, json.dumps(member[field]))
            run(error, ["validate-member"])
            assert journal.read_bytes() == no_selection and not list(selection.parent.glob("*/page"))
        initial.write(selection, json.dumps(member["selected"]))
        key = state / "phone/address-ed25519.pkcs8.der"
        key.rename(root / "away")
        run("host_setup_ens_phone_changed", ["validate-member"])
        assert journal.read_bytes() == no_selection
        (root / "away").rename(key)
        # Stop after packing but before setup can record the admission.
        run("fixture_after_archive", ["validate-member", "ens"], interrupt="archive")
        archive, = selection.parent.glob("*/page/car/site.car")
        original = archive.read_bytes()
        assert original and not list(wizard.iterdir())
        pending = journal.read_bytes()
        initial.write(selection, json.dumps(member["changed"]))
        run("host_setup_ens_member_changed", ["ens"])
        assert journal.read_bytes() == pending and list(selection.parent.glob("*/page/car/site.car")) == [archive]
        initial.write(selection, json.dumps(member["selected"]))
        first = run("awaiting_recognition_check", ["ens", "compose"])
        saved = journal.read_bytes()
        admission = Path(first.done["ens"]["admissionFile"])
        receipt = json.loads(admission.read_bytes())["body"]["receipt"]
        assert receipt["schema"] == "pirate.member-offline-check/1"
        assert receipt["member"] == member["selected"]["body"] and receipt["carSha256"] == setup.sha256(archive)
        assert first.done["ens"]["rootCid"] == receipt["rootCid"]
        policy = json.loads((first.host / "provision.json").read_bytes())["bindingPolicyBody"]
        assert policy["ingress"]["phone"] == member["phone"]
        assert policy["ensMirrorAdmissionSha256"] == setup.sha256(admission)
        listed = next(row["text"] for row in policy["graph"]["applicationBindings"] if row["name"] == "COMMUNITY_MIRRORS_JSON")
        assert json.loads(listed) == [receipt["rootCid"]]
        assert not list(wizard.iterdir()) and "attempts" not in first.done
        initial.write(selection, json.dumps(member["changed"]))
        run("host_setup_ens_member_changed", ["ens"])
        assert journal.read_bytes() == saved and list(selection.parent.glob("*/page/car/site.car")) == [archive]
        initial.write(selection, json.dumps(member["selected"]))
        assert run("awaiting_recognition_check", ["ens", "compose"]).done == first.done
        assert archive.read_bytes() == original
        return

    if mode in ("services", "funding", "validFrom", "expiresAt", "metadata", "closure", "freshness"):
        # A selection the composer rejects must still be correctable.
        before = journal.read_bytes()
        original = services.read_bytes()
        if mode in ("validFrom", "expiresAt"):
            window = layout["services"]["publishingWindow"]
            invalid = {"publishingWindow": {**window, mode: window[mode] * 1000}}
            error = "host_setup_publishing_window_invalid"
        elif mode == "closure":
            signing = layout["services"]["signing"]
            invalid = {"signing": {**signing, "closureSha256": signing["closureSha256"].removeprefix("0x")}}
            error = "host_setup_closure_invalid"
        elif mode == "freshness":
            deployment = layout["services"]["deployment"]
            age = int(deployment["freshness"]["maxSafeBlockAgeSeconds"])
            assert age > 0
            invalid = {"deployment": {**deployment, "freshness": {"maxSafeBlockAgeSeconds": str(age + 1)}}}
            error = "host_setup_block_age_mismatch"
        elif mode == "metadata":
            invalid = {"managedInputsTrust": {**layout["services"]["managedInputsTrust"], "spki": "AA=="}}
            error = "host_setup_trust_invalid"
        elif mode == "services":
            invalid = {"schema": "pirate.web2-host-services/2"}
            error = "host_setup_services_schema_invalid"
        else:
            invalid = {"funding": {**layout["services"]["funding"], "publisherMinimumWei": "0"}}
            error = "host_setup_funding_invalid"
        services.write_text(json.dumps({**layout["services"], **invalid}))
        run(error, ["validate-playback"], services=dict(file=str(services), sha256=setup.sha256(services)))
        rejected = journal.read_bytes()
        assert not (inputs / "probe-plan.json").exists() and not (state / "provision").exists()
        assert not list((initial.root / "public").glob("host-*")) and not list(wizard.iterdir())
        services.write_bytes(original)
        if mode == "funding":
            copy = initial.root / "public/identities.json"
            initial.write(copy, json.dumps({**ids, "durableScope": "another"}))
            run("private_live_identities_changed", ["validate-playback"])
            assert journal.read_bytes() == before and not (inputs / "probe-plan.json").exists()
            initial.write(copy, json.dumps(ids))
        if mode in ("closure", "freshness"):
            intent = run("fixture_after_intent", [], interrupt="intent")
            pinned = journal.read_bytes()
            replacement = {**layout["services"]["signing"], "closureSha256": "0x" + "6" * 64}
            services.write_text(json.dumps({**layout["services"], "signing": replacement}))
            run("inputs_changed_after_prepare", [], services=dict(file=str(services), sha256=setup.sha256(services)))
            assert journal.read_bytes() == pinned and not Path(intent.done["playback_intent"]["host"]).exists()
            services.write_bytes(original)
        corrected = run("awaiting_recognition_check", ["compose"])
        assert rejected == before and corrected.done["playback_intent"]["servicesSha256"] == setup.sha256(services)
        assert (corrected.host / "receipt.json").is_file() and "attempts" not in corrected.done
        return

    if mode == "publisher":
        # The public copy can change while the setup journal still names the original publisher.
        copy = initial.root / "public/identities.json"
        original = copy.read_bytes()
        changed = {**ids, "addresses": {**ids["addresses"], "publisher": "0x" + "8" * 40}}
        stopped = run("fixture_after_intent", [], interrupt="intent")
        output = Path(stopped.done["playback_intent"]["host"])
        pending = journal.read_bytes()
        assert not output.exists() and not (inputs / "probe-plan.json").exists()
        services_bytes = services.read_bytes()
        services.write_bytes(services_bytes + b" ")
        run("inputs_changed_after_prepare", [], services=dict(file=str(services), sha256=setup.sha256(services)))
        assert journal.read_bytes() == pending
        services.write_bytes(services_bytes)
        initial.write(copy, json.dumps(changed))
        run("private_live_identities_changed", ["compose"])
        assert journal.read_bytes() == pending and not list(output.parent.glob("host-*")) and not list(wizard.iterdir())
        assert not (inputs / "probe-plan.json").exists()
        initial.write(copy, original)
        run("fixture_after_receipt", ["compose"], interrupt="receipt")
        published = {f.name: f.read_bytes() for f in output.iterdir()}
        initial.write(copy, json.dumps(changed))
        run("private_live_identities_changed", ["compose"])
        assert journal.read_bytes() == pending and {f.name: f.read_bytes() for f in output.iterdir()} == published
        initial.write(copy, original)
        resumed = run("awaiting_recognition_check", ["compose"])
        assert resumed.saved["review"]["addresses"] == ids["addresses"]
        assert json.loads(published["private-live.json"])["identities"] == ids
        assert json.loads(published["funding.json"])["accounts"][0]["address"] == ids["addresses"]["publisher"]
        assert "attempts" not in resumed.done and not list(wizard.iterdir())
        pinned = journal.read_bytes()
        initial.write(copy, json.dumps(changed))
        run("private_live_identities_changed", ["compose"])
        assert journal.read_bytes() == pinned
        initial.write(copy, original)
        assert run("awaiting_recognition_check", ["compose"]).done == resumed.done
        return

    if mode == "plan":
        plan = inputs / "probe-plan.json"
        run("fixture_plan_write", ["compose"], interrupt="plan")
        pending = journal.read_bytes()
        output = Path(json.loads(pending)["playback_intent"]["host"])
        assert not output.exists() and not list(wizard.iterdir())
        assert not plan.exists(), ("partial plan published", plan.read_bytes())
        # Never replace or repair an unexplained existing plan.
        for data in (b"", b"[", b"[1]"):
            initial.write(plan, data)
            inode = plan.stat().st_ino
            run("private_live_probe_plan_invalid", ["compose"])
            assert plan.read_bytes() == data and plan.stat().st_ino == inode
            assert not output.exists() and journal.read_bytes() == pending
            plan.unlink()
        first = run("awaiting_recognition_check", ["compose"])
        assert json.loads(plan.read_bytes()) == [] and "attempts" not in first.done
        # Reconstruct the published receipt with a valid preexisting empty plan.
        initial.write(journal, pending)
        initial.write(plan, b"[ ]")
        inode = plan.stat().st_ino
        recovered = run("awaiting_recognition_check", ["compose"])
        assert recovered.done == first.done and plan.stat().st_ino == inode and plan.read_bytes() == b"[ ]"
        recovered.save("recognition", {"checkedSha256": first.saved["files"]["provision.json"]})
        paused = run("awaiting_review", ["compose", "check", "preflight", "setup-1"])
        assert run("awaiting_review", ["compose"]).done == paused.done
        assert paused.done["attempts"] == 1 and "review" not in paused.done and not list(wizard.iterdir())
        return

    if mode == "receipt":
        run("fixture_after_receipt", ["compose"], interrupt=mode)
        output = Path(json.loads(request.read_bytes())["output"])
        saved = (output / "receipt.json").read_bytes()
        pending = journal.read_bytes()
        assert "playback" not in json.loads(pending)
        original = services.read_bytes()
        services.write_bytes(original + b" ")
        run("inputs_changed_after_prepare", [], services=dict(file=str(services), sha256=setup.sha256(services)))
        assert list(output.parent.glob("host-*")) == [output] and journal.read_bytes() == pending
        services.write_bytes(original)
        resumed = run("awaiting_recognition_check", ["compose"])
        assert resumed.host == output and (output / "receipt.json").read_bytes() == saved
        return

    if mode == "playback-authority":
        first = run("awaiting_recognition_check", ["compose"])
        first.save("recognition", {"checkedSha256": first.saved["files"]["provision.json"]})
        paused = run("awaiting_review", ["compose", "check", "preflight", "setup-1"])
        prepared = paused.done["prepare"]
        stopped = run("returned", ["compose", "signed", "temporary_agent", "provisioned", *LAST], prepared["commitment"])
        saved = journal.read_bytes()
        assert stopped.done["attempts"] == 1 and stopped.done["review"] == prepared["commitment"]

        # Even if the reviewed bytes and a matching right had reached their
        # destinations, the installed peer needs independent launch authority.
        folder = initial.directory(state / "private-playback")
        config = folder / "private-live.json"
        initial.write(config, (first.host / config.name).read_bytes())
        initial.write(folder / "token", fixture_right)
        initial.directory(state / "plans")
        assert setup.sha256(config) == first.saved["files"][config.name]
        print(json.dumps(dict(playbackConfig=str(config))), file=sys.__stdout__, flush=True)
        assert json.loads(input()) == {"closed": True}
        run("returned", AGAIN)
        assert journal.read_bytes() == saved and not list(wizard.iterdir())
        assert not list((state / "plans").iterdir()) and (folder / "token").read_bytes() == fixture_right
        return

    if mode == "saved-commitment":
        first = run("awaiting_recognition_check", ["compose"])
        first.save("recognition", {"checkedSha256": first.saved["files"]["provision.json"]})
        paused = run("awaiting_review", ["compose", "check", "preflight", "setup-1"])
        paused.save("prepare", {**paused.done["prepare"], "commitment": "b" * 64})
        run("private_live_preparation_changed", ["compose"], "b" * 64, interrupt=True)
        assert "review" not in json.loads(journal.read_bytes())
        return

    if mode in ("before-prepare", "after-prepare"):
        first = run("awaiting_recognition_check", ["compose"])
        first.save("recognition", {"checkedSha256": first.saved["files"]["provision.json"]})
        before = mode == "before-prepare"
        run("fixture_" + mode.replace("-", "_"), ["compose", "check", "preflight"] + ([] if before else ["setup-1"]),
            interrupt=mode)
        counted = json.loads(journal.read_bytes())
        assert counted["attempts"] == 1 and "prepare" not in counted
        if before:
            assert not (state / "provision/commitment.json").exists()
            run("private_live_attempt_incomplete", ["compose"], "a" * 64)
            assert json.loads(journal.read_bytes()) == counted
            return
        attempt = state / "provision/attempts/setup-1"
        evidence = {f.name: f.read_bytes() for f in attempt.iterdir()}
        assert len(evidence) == 5
        commitment = state / "provision/commitment.json"
        for item, field, other in (
            (commitment, "dockerSocketGid", 2),
            (attempt / "attempt.json", "installationId", "another"),
            (attempt / "request-bootstrap.json", "body", {}),
            (attempt / "start-binding-policy.json", "candidateDigest", "b" * 64),
        ):
            saved = item.read_bytes()
            initial.write(item, json.dumps({**json.loads(saved), field: other}))
            run("private_live_attempt_incomplete", ["compose"], "a" * 64)
            assert json.loads(journal.read_bytes()) == counted
            initial.write(item, saved)
        # Internally consistent substitution must still fail the independent status check.
        original = {item: item.read_bytes() for item in [commitment, *attempt.iterdir()]}
        for item, data in original.items():
            initial.write(item, json.dumps({**json.loads(data), "commitmentDigest": "b" * 64}))
        run("private_live_attempt_incomplete", ["compose"], "b" * 64)
        assert json.loads(journal.read_bytes()) == counted
        for item, data in original.items():
            initial.write(item, data)
        initial.write(journal, json.dumps({**counted, "recognition": {"checkedSha256": "b" * 64}}))
        run("private_live_preparation_changed", ["compose"])
        initial.write(journal, json.dumps(counted))
        resumed = run("awaiting_review", ["compose"])
        assert resumed.done["prepare"] == dict(host=str(first.host), attempt="setup-1", commitment="a" * 64)
        assert resumed.done["attempts"] == 1 and not {"review", "signed", "ready"} & resumed.done.keys()
        assert {f.name: f.read_bytes() for f in attempt.iterdir()} == evidence
        run("approved_commitment_mismatch", ["compose"], "b" * 64)
        return

    if full:
        # A missing current decision with retained history is not a fresh Wizard.
        decision = wizard / "primary-approval.json"
        initial.write(decision, json.dumps({"body": {"sequence": 1}}))
        run("hns_primary_approval_damaged", ["validate-playback"])
        archive = wizard / "primary-approval-1.json"
        decision.rename(archive)
        run("hns_primary_approval_missing", ["validate-playback"])
        archive.unlink()
        bootstrap = initial.inbox / "bootstrap-body.json"
        inventory = json.loads(bootstrap.read_bytes())
        del inventory["files"]["source/deploy/bee-writer/viewer-pieces.mjs"]
        initial.write(bootstrap, json.dumps(inventory))
        run("private_live_writer_inventory_missing", ["compose"])
        initial.write(bootstrap, json.dumps(layout["bootstrap"]))
        before_pin = journal.read_bytes()
        first = run("awaiting_recognition_check", ["compose"])
        output = first.host
        receipt = output / "receipt.json"
        saved = receipt.read_bytes()
        # Simulate interruption between renaming the output and recording it.
        initial.write(journal, before_pin)
        recovered = run("awaiting_recognition_check", ["compose"])
        assert recovered.done == first.done and receipt.read_bytes() == saved
        files = first.saved["files"]
        policy = json.loads((output / "provision.json").read_bytes())["bindingPolicyBody"]
        assert policy["ingress"]["tls"]["kind"] == "hns-primary" and "writer" not in policy["ingress"]
        assert policy["ingress"]["tls"]["placement"] == dict(ipv4=ip, ipv6=None, hostFingerprint=policy["hostFingerprint"])
        assert policy["live"]["privateWriter"]["playbackHash"] == "3" * 64
        assert json.loads((output / "private-live.json").read_bytes())["policy"] == policy
        assert "nodeAuthTokenFile" not in policy["live"]
        author = json.loads((output / "private-author.json").read_bytes())
        assert author["role"] == "author" and author["uid"] not in (0, 1000)
        assert author["policy"] == policy and author["identities"] == ids
        assert author["bootstrap"]["files"] == inventory["files"] | {
            "source/deploy/bee-writer/viewer-pieces.mjs": layout["bootstrap"]["files"]["source/deploy/bee-writer/viewer-pieces.mjs"]}
        assert author["files"] == {name: inventory["files"][name] for name in (
            "source/deploy/bee-writer/private-live-author.ts", "toolchain/node")}
        units = json.loads((output / "private-author-units.json").read_bytes())
        control = "/run/pirate-live-author/" + initial.id
        assert {"source": control, "target": control, "readOnly": True} in policy["target"]["containers"][0]["mounts"]
        assert "ListenStream=" + control + "/author.sock" in units["socket"].splitlines()
        assert set(["Accept=yes", "SocketMode=0600", "SocketUser=1000", "MaxConnections=1", "RemoveOnStop=yes"]) <= set(units["socket"].splitlines())
        assert set(["User=" + str(author["uid"]), "Restart=no", "StandardInput=socket",
                    "BindsTo=pirate-writer-proxy.service", "NoNewPrivileges=yes"]) <= set(units["service"].splitlines())
        runtime = "/opt/pirate-live-author/" + initial.id
        assert ("ExecStart=!/usr/bin/unshare --pid --fork --mount-proc /usr/bin/setpriv --reuid=986 --regid=986 --clear-groups "
                + "--bounding-set=-all " + runtime + "/toolchain/node " + runtime + "/source/deploy/bee-writer/private-live-author.ts "
                + "/etc/pirate-live-author/" + initial.id + "/private-author.json " + files["private-author.json"]
                + " --installed") in units["service"].splitlines()
        for name in ("private-author.json", "private-author-units.json", "private-live.json", "private-live-units.json", "provision.json"):
            assert setup.sha256(output / name) == files[name]
        assert not list(wizard.iterdir())
        first.save("recognition", {"checkedSha256": files["provision.json"]})
        paused = run("awaiting_review", ["compose", "check", "preflight", "setup-1"])
        assert paused.started  # This server can start both units. Later it is too late to leave out Live.
        prepared = paused.done["prepare"]
        run("awaiting_review", ["compose"])
        run("approved_commitment_mismatch", ["compose"], "b" * 64)
        run("choices_changed", [], features=[])
        run("choices_changed", [], serverIpv4="192.0.2.2")
        # A copied receipt, changed approval, or partial file must never permit attendance.
        original = services.read_bytes()
        services.write_bytes(original + b" ")
        run("services_digest_mismatch", [])
        run("inputs_changed_after_prepare", [], services=dict(file=str(services), sha256=setup.sha256(services)))
        services.write_bytes(original)
        receipt.unlink()
        run("private_live_preparation_changed", ["compose"])
        assert not receipt.exists()
        initial.write(receipt, saved)
        missing = output / "private-live-units.json"
        units = missing.read_bytes()
        missing.unlink()
        run("private_live_preparation_changed", ["compose"])
        initial.write(missing, units)
        for name, key in (("private-author.json", "authorSha256"), ("private-author-units.json", "authorUnitsSha256")):
            config = output / name
            content = config.read_bytes()
            assert first.saved["review"][key] == setup.sha256(config)
            initial.write(config, content + b" ")
            altered = json.loads(saved)
            altered["files"][name] = altered["review"][key] = setup.sha256(config)
            initial.write(receipt, json.dumps(altered))
            run("private_live_preparation_changed", ["compose"])
            initial.write(config, content)
            initial.write(receipt, saved)
        config = output / "private-live.json"
        content = config.read_bytes()
        initial.write(config, content + b" ")
        altered = json.loads(saved)
        altered["files"][config.name] = altered["review"]["playbackSha256"] = setup.sha256(config)
        initial.write(receipt, json.dumps(altered))
        run("private_live_preparation_changed", ["compose"])
        initial.write(config, content)
        initial.write(receipt, saved)
        initial.write(journal, json.dumps({**paused.done, "prepare": {**prepared, "attempt": "setup-2"}}))
        run("private_live_preparation_changed", ["compose"], prepared["commitment"])
        initial.write(journal, json.dumps({k: v for k, v in paused.done.items() if k != "prepare"}))
        start = state / "provision/attempts/setup-1/start-bootstrap.json"
        event = start.read_bytes()
        start.unlink()
        run("private_live_attempt_incomplete", ["compose"], prepared["commitment"])
        initial.write(start, event)
        assert run("awaiting_review", ["compose"]).done == paused.done
        interrupted = run("fixture_before_signing", ["compose"], prepared["commitment"], interrupt=True)
        assert interrupted.done["review"] == prepared["commitment"] and "signed" not in interrupted.done
        reviewed = journal.read_bytes()
        initial.write(journal, json.dumps({**interrupted.done, "review": "b" * 64}))
        run("approved_commitment_mismatch", ["compose"])
        initial.write(journal, reviewed)
        run("approved_commitment_mismatch", ["compose"], "b" * 64)
        # A damaged delivery cannot change or authorize the reviewed attempt.
        initial.write(decision, json.dumps({"body": {"sequence": 1}}))
        run("fixture_before_signing", ["compose"], interrupt=True)
        decision.unlink()
        run("fixture_before_signing", ["compose"], interrupt=True)
        assert journal.read_bytes() == reviewed
        stopped = run("returned", ["compose", "signed", "temporary_agent", "provisioned", *LAST])
        assert stopped.done["review"] == prepared["commitment"] and stopped.done["prepare"] == prepared
        assert stopped.done["attempts"] == 1
        reviewed = journal.read_bytes()
        initial.write(decision, json.dumps({"body": {"sequence": 1}}))
        run("returned", AGAIN)
        assert json.loads(decision.read_bytes()) == {"body": {"sequence": 1}}
        decision.unlink()
        # The node hangs or still starts. The owner already chose Live, so the Wizard opens without it.
        for Order.bee in ("starting", "synchronizing", "ready"):
            run("returned", AGAIN)
        assert journal.read_bytes() == reviewed and receipt.read_bytes() == saved and not list(wizard.iterdir())
        return

    before = journal.read_bytes()
    if primary and live:
        listed = root / "sites.json"
        original = listed.read_bytes()
        listed.unlink()
        run("hns_primary_live_refused", [])
        listed.write_bytes(original)
        Order.bee = "synchronizing"
        run("live_writer_not_ready", [])  # Nothing is reviewed yet, so setup waits.
        Order.bee = "ready"
        run("hns_primary_approval_missing", ["compose"])
        selected = request.read_bytes()
        output = Path(json.loads(selected)["output"])
        intended = json.loads(journal.read_bytes())
        intent = intended.pop("playback_intent")
        initial.done["playback_intent"] = intent
        assert intended == json.loads(before) and intent["host"] == str(output)
        assert intent["servicesSha256"] == setup.sha256(services)
        before = journal.read_bytes()
        assert not output.exists() and not list(wizard.iterdir())
        run("hns_primary_approval_missing", ["compose"])
        assert request.read_bytes() == selected and journal.read_bytes() == before
        run("choices_changed", [], features=[])
        # Interrupted delivery: only the current file survived. No signature or archive.
        current = wizard / "primary-approval.json"
        initial.write(current, json.dumps({"body": {"sequence": 1}}))
        run("hns_primary_approval_damaged", ["compose"])
        assert journal.read_bytes() == before and not output.exists()

        # The old one-file receipt has no checked playback pair. Even if a host
        # review exists it must now stop before reaching the signing step.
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
        receipt = output / "receipt.json"
        saved = receipt.read_bytes()
        run("private_live_preparation_changed", ["compose"])
        current.unlink()
        run("private_live_preparation_changed", ["compose"])
        assert journal.read_bytes() == reviewed and not list(wizard.iterdir())
        listed.write_text(json.dumps([{**json.loads(original)[0], "playbackHash": "9" * 64}]))
        run("live_writer_admission_changed", [])
        assert journal.read_bytes() == reviewed and receipt.read_bytes() == saved
        listed.write_bytes(original)
        # Keep the local writer selection intact while changing the prepared services digest.
        original_services = services.read_bytes()
        services.write_bytes(original_services + b" ")
        changed = setup.sha256(services)
        assert changed != intent["servicesSha256"]
        run("inputs_changed_after_prepare", [], services=dict(file=str(services), sha256=changed))
        assert journal.read_bytes() == reviewed and receipt.read_bytes() == saved
        services.write_bytes(original_services)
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


class Installed(Host, setup.Host):
    """The writer's own command runs as a process of its own, on folders of this test."""
    heard = ""

    def run(self, argv, **options):
        status, text = super().run(argv, **options)
        self.heard += text
        return status, text

    def refused(self, command, status, said):
        self.heard += said.decode()
        super().refused(command, status, said)


class Interrupted(BaseException):
    """The process is gone. No later line of setup may run."""


class Reserving(Order):
    def writer_command(self, *args):
        reply = super().writer_command(*args)
        if self.interrupt == "pending":
            raise Interrupted
        return reply

    def node(self, script, flag, action, request_flag, request, installed=False, **options):
        if action != "identities":
            return super().node(script, flag, action, request_flag, request, installed, **options)
        if self.interrupt == "journal":
            raise Interrupted
        self.trace.append(action)
        print(json.dumps(dict(identify=request)), file=sys.__stdout__, flush=True)
        reply = json.loads(input())
        if "error" in reply:
            raise setup.Stop(reply["error"])
        if self.interrupt == "identities":
            raise Interrupted
        return reply


# The installed program itself. Only the root folder and the two accounts differ, because a test has one account.
WRITER = """import os, runpy, sys
from pathlib import Path
library, root = Path({library!r}), Path({root!r})
accounts = tuple((number, os.getegid()) for number in {accounts!r})
sys.path.insert(0, str(library))
import one_server
real = one_server.command
def command(args, host, *rest):
    if args[0] == "--bind-playback":  # test/web2-writer-playback-bind.test.ts has the real one.
        (root.parent / "bound").write_text(" ".join(args[1:]))
        raise one_server.Stop("playback_binding_unproven")
    class Local(type(host)):
        author, service = accounts
        def check(self): pass
        def author_account(self): pass
    return real(args, Local(root), *rest)
one_server.command = command
runpy.run_path(str(library / "install-writer.py"), run_name="__main__")
"""


def reservation(root):
    """From two delivered rights to the identities that use one of them. Ways this can fail:
    1. Setup goes on without both rights, or takes one that another account could read or replace.
    2. An interruption leaves another pair, community or feed owner than the first run.
    3. A right that changed later replaces the reserved one, or a used writer is reserved again.
    4. A right reaches the journal, a request, the pending record or any output.
    5. The reservation admits a site, starts a proxy or lets setup compose.
    """
    hostname, ip, uid = "site.example", "192.0.2.1", os.geteuid()
    spec = importlib.util.spec_from_file_location("install_writer", "deploy/bee-writer/install-writer.py")
    writer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(writer)
    local = writer.Host(root / "writer")
    local.systemctl = lambda *args, **options: ""
    store = local.data.parent / "pirate-live-author"
    for folder, mode in ((local.state, 0o700), (local.etc, 0o755), (local.library, 0o755), (local.system, 0o755), (store, 0o755)):
        folder.mkdir(parents=True)
        folder.chmod(mode)
    joined = writer.Setup(local, dict(writerHost="writer.example", gatewayHost="gateway.example",
                                      gnosisRpcUrl="https://rpc.example/fixture", site=hostname, lineMbit=500), local.library)
    joined.root = (uid, os.getegid())
    paid = "0x" + "7" * 40
    joined.remember(dict(swarmNodeUrl="https://writer.example", swarmGatewayUrl="https://gateway.example", paidOwner=paid))
    joined.put_file(local.state, "node.json", json.dumps(dict(address=paid)), 0o600)

    host = Installed(root)
    host.keys, host.writer, host.writer_etc = root / "keys", root / "writer-command.py", local.etc
    host.layout_markers = dict(measure=dict(network="fixture", config={}), install=True)

    def command(author=uid, service=uid):
        host.writer.write_text(WRITER.format(library=str(local.library), root=str(root / "writer"), accounts=(author, service)))
        host.writer.chmod(0o644)

    path = root / "choices"
    path.write_text(json.dumps(dict(
        schema="pirate.web2-host-setup/1", hostname=hostname, serverIpv4=ip, serviceUser="operator", features=["live"],
        hostnameMode="hns-primary", shipment=dict(directory=str(root), sha256="1" * 64))))
    services = root / "services"
    services.write_text(json.dumps({"live": {}}))
    initial = Reserving(host, setup.load_choices(path))
    initial.root.mkdir()
    initial.recorded()
    state = root / "state"
    for folder in (state, state / "inputs", state / "wizard", initial.keys / "roles", initial.keys / "redirect"):
        initial.directory(folder)
    initial.done.update(shipment=True, engine=dict(daemonId="fixture", gid=1), caddy=str(path),
                        verify=dict(plans=str(state / "plans"), release=str(root / "release")), clear=True,
                        tools=str(root), image=True, folders=True, issuer={})
    initial.save("choices", initial.fixed)
    journal, identities = initial.root / "steps.json", initial.root / "public/identities.json"
    pending = local.state / "playback-pair.json"

    rights = dict(service="fixture-service-" * 3, playback="fixture-playback-" * 3)
    files = dict(service=store / "site-example/token", playback=state / "private-playback/token")
    pair = dict(site=hostname, serviceIP=ip, writerHost="writer.example", gatewayHost="gateway.example", paidOwner=paid,
                serviceHash=hashlib.sha256(rights["service"].encode()).hexdigest(),
                playbackHash=hashlib.sha256(rights["playback"].encode()).hexdigest(), **sys.modules["one_server"].PIECE)

    def deliver(**changed):
        for name, file in files.items():
            shutil.rmtree(file.parent, ignore_errors=True)
            file.parent.mkdir()
            file.parent.chmod(0o755 if name == "service" else 0o700)
            file.write_text({**rights, **changed}[name] + "\n")
            file.chmod(0o600)

    def run(expected, trace, reason=None, interrupt=False, **changes):
        current = Reserving(host, {**setup.load_choices(path), **changes})
        current.trace, current.interrupt, report = [], interrupt, {}
        try:
            current.recorded()
            current.steps()
        except Interrupted:
            report = dict(error="interrupted")
        except setup.Stop as stop:
            report = stop.report
        host.heard += json.dumps(report)
        seen = (report.get("error", report.get("status")), report.get("reason"), current.trace)
        assert seen == (expected, reason, trace), seen
        return report

    def kept():
        return [file.read_bytes() if file.exists() else None for file in (journal, pending, identities)]

    def refused(reason, change, restore=deliver, code="hns_primary_live_refused"):
        before = kept()
        change()
        run(code, [], reason)
        assert kept() == before, reason
        restore()

    def alone(reason, *args):
        """The writer refuses by itself, whatever setup checked before."""
        try:
            host.root(["/usr/bin/python3", "-I", "-B", str(host.writer), "--reserve-playback", *args])
        except setup.Stop as stop:
            assert stop.report["reason"] == reason, stop.report
        else:
            raise AssertionError("the writer accepted " + reason)

    def linked(file):
        file.rename(file.with_name("other"))
        file.symlink_to(file.with_name("other"))

    def refusals(reserved):
        for file in files.values():
            if reserved:  # Until then the writer makes a missing one.
                refused("playback_right_missing", file.unlink)
            for change in (lambda: file.chmod(0o640), lambda: linked(file), lambda: os.link(file, file.with_name("other")),
                           lambda: file.parent.chmod(0o777), lambda: file.write_text("short"),
                           lambda: file.write_text("two words " * 4)):
                refused("playback_right_unsafe", change)
        refused("playback_rights_equal", lambda: deliver(playback=rights["service"]))
        for account in ("author", "service"):
            refused("playback_right_unsafe", lambda: command(**{account: uid + 1}), command)
        lock = os.open(local.state, os.O_RDONLY)
        refused("setup_already_running", lambda: fcntl.flock(lock, fcntl.LOCK_EX), lambda: os.close(lock))
        here = (hostname, ip, str(state))
        for file in (local.etc / "sites.json", local.etc / "public.json"):
            def used():
                file.write_text("[]")
                alone("playback_writer_in_use", *here)
            refused(None, used, file.unlink, "live_writer_admission_changed")
        for file in (local.system / "pirate-writer-proxy.service", local.state / "started-pirate-writer-proxy.json"):
            refused("playback_writer_in_use", lambda: file.write_text("{}"), file.unlink)
        before = kept()
        alone("playback_site_changed", "other.example", ip, str(state))
        alone("playback_reservation_invalid", hostname, "192.0.2.256", str(state))
        assert kept() == before

    command()
    deliver()
    refusals(False)
    assert kept()[1:] == [None, None] and "playback_pair" not in json.loads(journal.read_bytes())

    # The writer kept the pair, but setup never heard of it.
    run("interrupted", [], interrupt="pending")
    assert json.loads(pending.read_bytes()) == pair and not identities.exists()
    assert "playback_pair" not in json.loads(journal.read_bytes())
    # Setup recorded the pair and made no key yet.
    run("interrupted", [], interrupt="journal")
    assert json.loads(journal.read_bytes())["playback_pair"] == pair and not identities.exists()
    # Every key exists, but the step is not recorded.
    run("interrupted", ["identities"], interrupt="identities")
    made = json.loads(identities.read_bytes())
    assert "identities" not in json.loads(journal.read_bytes()) and made["swarmTokenSha256"] == pair["serviceHash"]

    refusals(True)
    changed = "playback_reservation_changed"
    refused(changed, lambda: deliver(playback="fixture-changed-" * 3))
    refused(changed, lambda: deliver(service="fixture-changed-" * 3))
    refused(changed, lambda: deliver(service=rights["playback"], playback=rights["service"]))
    reserved = pending.read_bytes()

    def altered():
        pending.write_text(json.dumps({**pair, "playbackHash": "8" * 64}))
        alone(changed, hostname, ip, str(state))
        pending.write_bytes(reserved)
        pending.chmod(0o644)
        alone(changed, hostname, ip, str(state))
    altered()
    pending.chmod(0o600)

    shown = run("awaiting_services", ["identities"])["public"]
    assert (shown["communityId"], shown["addresses"]) == (made["communityId"], made["addresses"])
    done = json.loads(journal.read_bytes())
    assert done["playback_pair"] == pair and done["identities"]["identities"] == made
    paused = kept()
    assert run("awaiting_services", [])["public"] == shown and kept() == paused

    sent = (initial.root / "requests/identities.json").read_text()
    assert json.loads(sent)["serviceHash"] == pair["serviceHash"] and pair["playbackHash"] not in sent
    # Without the writer's proof the services take setup no further.
    run("hns_primary_live_refused", [], "playback_binding_unproven", services=dict(file=str(services), sha256=setup.sha256(services)))
    assert (root / "bound").read_text().split() == [hostname, ip, str(state), pair["serviceHash"], made["addresses"]["live-feed"]]
    assert kept() == paused and paused[1] == reserved and not (initial.root / "requests/compose.json").exists()
    assert not list((state / "wizard").iterdir()) and not (state / "inputs/swarm-auth.txt").exists()
    assert not any((local.etc / name).exists() for name in ("sites.json", "public.json", "public.json.next"))
    assert [file.read_text() for file in files.values()] == [right + "\n" for right in rights.values()]
    told = [host.heard, sys.stdout.getvalue(), *(file.read_bytes().decode("latin1") for file in root.rglob("*")
                                                 if file.is_file() and file not in files.values())]
    assert not any(right in text for right in rights.values() for text in told)


with tempfile.TemporaryDirectory(dir="/tmp") as folder, contextlib.redirect_stdout(io.StringIO()):
    if sys.argv[1] == "playback-reservation":
        reservation(Path(folder))
    else:
        witness(Path(folder), sys.argv[1] != "ordinary", sys.argv[2] in ("live", "all"), sys.argv[1], sys.argv[2] == "all")
