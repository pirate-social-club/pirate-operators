"""Offline end-to-end host watcher join using the real CLI, locks, supervisor and return path.

Machine effects, manager registration, activation receipts and public readiness are
simulated. The pinned CLI loader, draft launcher, Ed25519 site evidence, site and
setup flocks, Supervisor, Watcher, machine snapshot over disposable proc/cgroup
tables, pinned community-open, and kernel Unix SOCK_SEQPACKET + SO_PEERCRED are real.
Run from the repository root with /usr/bin/python3 -IB and Node 24.
"""
from contextlib import redirect_stdout
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
from queue import Queue
import re
import runpy
import socket
import tempfile
import threading
import unittest
from unittest.mock import patch

BASE = runpy.run_path(str(Path(__file__).with_name("web2-host-setup-first-run.py")))
SITE_TEST = runpy.run_path(str(Path(__file__).with_name("web2-host-setup-site.py")))
LINUX, SERVICE, DRAFT = (BASE[k] for k in ("LINUX", "SERVICE", "DRAFT"))
spec = importlib.util.spec_from_file_location("launcher_watcher", LINUX / BASE["CLI"])
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)

import web2_host_setup_first_run as first
import web2_host_setup_local as local
import web2_host_setup_machine as machine
import web2_host_setup_start as start
from web2_host_setup_attended import ATTENDED

SITE = "community-example"
WEB = f"pirate-web2-{SITE}.service"
AGENT = f"pirate-web2-agent-{SITE}.service"
COMMITMENT = "7" * 64
PUBLISHER = "0x" + "2" * 40
DRAWING = "0x" + "3" * 40
COMMUNITY = "0x" + "4" * 64
SOURCE_HEAD = "a" * 40
ARTIFACT = "0x" + "5" * 64
ISSUER_DIGEST = "8" * 64
PROVISION_SHA = "6" * 64
PLAN_DIGEST = "a" * 64
ACTIVATION_DIGEST = "b" * 64
CUSTODY_DIGEST = "c" * 64
REGISTRATION_DIGEST = "d" * 64
RECEIPT_HEX = "0x" + "e" * 64


class SimulatedHost(cli.Host):
    def __init__(self, folder, installer_info, controller_addr):
        super().__init__()
        self.folder = folder
        self.setup = folder / "host"
        self.keys = folder / "keys"
        self.library = folder / "library"
        self.runtime = folder / "run"
        self.system = folder / "system"
        self.commands = folder / "commands"
        self.proc = folder / "proc"
        self.groups = folder / "groups"
        self.state_dir = folder / "state"
        self.release_dir = folder / "release"
        for d in (self.keys, self.library, self.runtime, self.system, self.commands,
                  self.proc / "net", self.groups, self.state_dir / "plans",
                  self.state_dir / "control", self.state_dir / "inputs",
                  self.release_dir / "source/deploy/linux/web2-upgrade-host",
                  self.release_dir / "toolchain"):
            d.mkdir(parents=True, exist_ok=True)
        open_bytes = (LINUX / "web2-upgrade-host/open.py").read_bytes()
        (self.release_dir / "source/deploy/linux/web2-upgrade-host/open.py").write_bytes(open_bytes)
        (self.commands / "community-open").write_bytes(open_bytes)
        (self.commands / "community-open").chmod(0o755)
        self.installer_info = installer_info
        self.controller_addr = controller_addr
        self.boot = "1" * 32
        self.enabled_units = []
        self.web_enabled = "disabled"
        self.agent_state = "inactive"
        self.attended_state = "inactive"
        self.web_state = "inactive"
        self.web_job = ""
        self.service_uid = 1000
        self.activation_state = "confirmation_required"
        self.now = 150
        self.registration = None
        self.register_calls = 0
        self.lost_register = False
        self.fault = None
        self.effects = []
        self.links = []
        self.setup_manager = self
        self.units_info = {}
        self.funding_rows = [
            dict(name="publisher", address=PUBLISHER, minimumWei="1000000000000000", balanceWei="0",
                 funded=False, chainId=6343),
        ]
        self.readback = dict(commitment=RECEIPT_HEX, handbackDigest=RECEIPT_HEX, sealDigest=RECEIPT_HEX,
                             recordDigest=RECEIPT_HEX, credentialDigest=RECEIPT_HEX)
        self.current_authority = dict(
            controller=controller_addr, publisher=PUBLISHER, communityId=COMMUNITY,
            installationId=SITE, planDigest=PLAN_DIGEST, custodyBindingDigest=CUSTODY_DIGEST,
            registrationDigest=REGISTRATION_DIGEST, pending=False,
        )
        self.agent_unit_bytes = f"[Unit]\n[Service]\nUser=pirate\nExecStart=/bin/true\n".encode()
        self.web_unit_bytes = f"[Unit]\n[Service]\nUser=pirate\nExecStart=/bin/true\n".encode()
        self.emitted_agent = folder / "emitted-agent.service"
        self.emitted_web = folder / "emitted-web.service"
        self.emitted_agent.write_bytes(self.agent_unit_bytes)
        self.emitted_web.write_bytes(self.web_unit_bytes)
        self.saved = None
        self.review = None
        self.receipt = None
        self.inspect_override = None

    def check(self):
        pass

    def identity(self):
        return {}

    def resident(self):
        return "pirate"

    def own(self, path):
        pass

    def account(self, *args):
        pass

    def hold_updates(self):
        pass

    def low_ports_restricted(self):
        return False

    def port_free(self, port):
        return not (self.attended_state == "active" or self.web_state == "active")

    def interactive(self):
        return False

    def tools(self, release):
        return ["/usr/bin/node"], release / "source/deploy/linux"

    def boot_id(self):
        return self.boot

    def clock(self):
        return self.now

    def registered(self):
        return self.registration

    def register(self, pin):
        self.register_calls += 1
        self.registration = pin
        if self.lost_register:
            raise InterruptedError("lost_manager_reply")

    def verified(self, s):
        return self.review

    def authority(self, s):
        return self.current_authority

    def activation(self, s):
        return self.activation_state, self.receipt, (str(self.folder / "receiver.json"), str(self.folder / "packet.json"))

    def public(self, s, operation):
        return dict(
            installationId=SITE, origin="https://community.example", communityId=COMMUNITY,
            releaseSourceHead=SOURCE_HEAD, releaseArtifactDigest=ARTIFACT, revision=1,
            operationId=operation, infrastructure="provisioned", signIn="available",
            signedOut=True, ownerAccess=True,
        )

    def refresh(self, s):
        prefix, linux = self.tools(self.release_dir)
        agent_argv = [*prefix, str(linux / "web2-host-agent-cli.ts"), "--action", "serve",
                      "--config", str(self.folder / "host-cfg/agent.json")]
        web_argv = [*prefix, str(linux / "web2-service-boot.ts"), str(self.state_dir / "service/install.json")]
        for name, state, pid, argv in (
            (AGENT, self.agent_state, 41, agent_argv),
            (ATTENDED, self.attended_state, 51, web_argv),
            (WEB, self.web_state, 61, web_argv),
        ):
            live = state == "active"
            self.units_info[name] = dict(
                Id=name, ActiveState=state, LoadState="loaded", User="pirate",
                MainPID=str(pid if live else 0),
                Job=self.web_job if name == WEB else "",
                NeedDaemonReload="no",
                ExecStart="{ path=" + argv[0] + " ; argv[]=" + " ".join(argv) + " ; ignore_errors=no ; }",
                ControlGroup="/system.slice/" + name if live else "",
                FragmentPath=str(self.system / name),
                DropInPaths=str(self.system / (WEB + ".d/site.conf")) if name == WEB else "",
            )
            group = self.groups / name
            group.mkdir(parents=True, exist_ok=True)
            (group / "cgroup.procs").write_text(str(pid) if live else "")
            process = self.proc / str(pid)
            descriptors = process / "fd"
            descriptors.mkdir(parents=True, exist_ok=True)
            for link in descriptors.iterdir():
                link.unlink()
            if not live:
                continue
            (process / "exe").unlink(missing_ok=True)
            (process / "exe").symlink_to(argv[0])
            (process / "cmdline").write_bytes(("\0".join(argv) + "\0").encode())
            (process / "status").write_text("Uid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\n")
            if name != AGENT:
                for inode in (91, 92, 93):
                    (descriptors / str(inode)).symlink_to(f"socket:[{inode}]")
        rows = "header\n"
        if self.attended_state == "active" or self.web_state == "active":
            rows += "0: 0100007F:2255 peer 0A - - - 1000 - 91\n"
            rows += "1: 00000000:01BB peer 0A - - - 1000 - 92\n"
            rows += "2: 00000000:0050 peer 0A - - - 1000 - 93\n"
        (self.proc / "net/tcp").write_text(rows)

    def snapshot_for(self, s, orig_snapshot):
        self.refresh(s)
        return orig_snapshot(s, self.proc, self.groups, lambda user: (self.service_uid, 1000))

    def root(self, argv, **options):
        if argv == ["/usr/bin/systemctl", "daemon-reload"]:
            return 0, ""
        if argv[:2] == ["/usr/bin/systemctl", "enable"]:
            self.enabled_units.append(argv[2:])
            return 0, ""
        if argv == ["/usr/bin/systemctl", "is-enabled", WEB]:
            return (0 if self.web_enabled == "enabled" else 1), self.web_enabled
        if argv[:3] == ["/usr/bin/systemctl", "show", "--all"]:
            return 0, "\n".join(k + "=" + v for k, v in self.units_info[argv[-1]].items())
        if argv == ["/usr/bin/systemctl", "show", "--property=ActiveState", ATTENDED]:
            return 0, f"ActiveState={self.attended_state}\n"
        if argv[:2] == ["/usr/bin/systemctl", "is-active"]:
            unit = argv[2]
            state = self.agent_state if unit == AGENT else self.web_state if unit == WEB else self.attended_state
            return (0 if state == "active" else 3), state + "\n"
        if argv == ["/usr/bin/systemctl", "start", AGENT]:
            self.agent_state = "active"
            self.effects.append("start-agent")
            return 0, ""
        if argv == ["/usr/bin/systemctl", "start", WEB]:
            self.web_state = "active"
            self.effects.append("start-web")
            return 0, ""
        if argv == ["/usr/bin/systemctl", "kill", "--kill-whom=main", "--signal=SIGTERM", ATTENDED]:
            if self.fault == "before-stop":
                raise InterruptedError("interrupted_before_stop")
            self.attended_state = "inactive"
            self.effects.append("stop-attended")
            if self.fault == "after-stop":
                raise InterruptedError("interrupted_after_stop")
            return 0, ""
        if argv[0] == "/usr/bin/systemd-run":
            output = next(arg.split("file:", 1)[1] for arg in argv if arg.startswith("--property=StandardOutput=file:"))
            Path(output).write_text("Private pairing code: " + "X" * 43 + "\n")
            self.attended_state = "active"
            self.effects.append("attend")
            return 0, ""
        raise AssertionError(f"unexpected root command: {argv}")


class HostWatcherJoin(BASE["PrivateSetup"]):
    def test_full_join_lost_reply_authority_boot_and_reconnect(self):
        keys = SITE_TEST["issue"]()
        draft_dir = self.home / ".pirate-private-setup"
        # Prepare a shipment whose bootstrap-body.json pins the actual CLI + all 22 parts.
        probe_host = cli.Host()
        files = cli.Setup(probe_host, DRAFT).program()
        files["service-interface.json"] = BASE["digest"](
            runpy.run_path(str(LINUX.parents[1] / "installer/fixture.py"))["SERVICE"])
        body = json.dumps(dict(sourceHead=SOURCE_HEAD, files=files)).encode()
        (self.inbox / "bootstrap-body.json").write_bytes(body)
        index = json.loads((self.inbox / "shipment.json").read_bytes())
        index["files"]["bootstrap-body.json"] = dict(size=len(body), sha256=BASE["digest"](body))
        for name in index["files"]:
            (self.inbox / name).touch()
        data = json.dumps(index).encode()
        (self.inbox / "shipment.json").write_bytes(data)
        for file in self.inbox.iterdir():
            file.chmod(0o600)
        self.pin = BASE["digest"](data)

        # 1. Unprivileged draft via real launcher.
        self.invoke()
        self.pair()
        self.save(DRAFT)
        install_id = self.invoke(status=True)["installationId"]
        installer_info = dict(uid=os.getuid(), installationId=install_id, shipmentSha256=self.pin)

        # 2. Bind site via real cli.private_site with Ed25519 sign-in evidence.
        self.enterContext(patch.object(first, "ROOT_UID", os.getuid()))
        self.enterContext(patch.object(first, "listeners", lambda: []))
        self.enterContext(patch.object(cli, "SHARED_SERVICE", dict(origin="https://service.example", trust=keys["trust"])))

        controller_box = {}
        def observe_site(request):
            signed = SITE_TEST["issue"](request=request, keys=keys, change={})
            controller_box["controller"] = signed["body"]["controller"]
            return signed

        # First verify a host explicitly missing its watcher manager refuses shared setup immediately.
        bare = cli.Host()
        bare.setup = self.home / "bare-host"
        bare.library = self.home / "bare-lib"
        bare.setup_manager = None
        bare.check = lambda: None
        bare.identity = lambda: {}
        bare.resident = lambda: "pirate"
        bare.site_evidence = observe_site
        with self.assertRaises(cli.Stop) as proposed:
            cli.private_site(bare, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE)
        self.assertEqual(str(proposed.exception), "awaiting_site_consent")
        bare_setup = cli.private_site(bare, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE,
                                      confirmation=proposed.exception.report["confirmation"])
        with self.assertRaisesRegex(cli.Stop, "host_join_unavailable"):
            bare_setup.main()

        # 3. Full simulated host using real Host(Supervisor), real Setup, real locks.
        host = SimulatedHost(self.home / "machine", installer_info, controller_box["controller"])
        host.site_evidence = observe_site
        with self.assertRaises(cli.Stop) as proposed2:
            cli.private_site(host, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE)
        self.assertEqual(str(proposed2.exception), "awaiting_site_consent")
        setup = cli.private_site(host, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE,
                                 confirmation=proposed2.exception.report["confirmation"])

        # Seed durable pre-units steps as if compose/sign/provision finished, then run real install_units + arm_setup_start + attend.
        site_root = setup.root
        services_file = site_root / "shared-services.json"
        services_file.write_text('{"songEngagement":{"requested":true,"veryAppId":"app-1"}}')
        services_sha = hashlib.sha256(services_file.read_bytes()).hexdigest()
        host_cfg = host.folder / "host-cfg"
        host_cfg.mkdir(parents=True, exist_ok=True)
        identities = dict(communityId=COMMUNITY, addresses=dict(publisher=PUBLISHER))
        saved_compose = dict(
            review=dict(
                installationId=SITE, origin="https://community.example", communityId=COMMUNITY,
                sourceHead=SOURCE_HEAD, artifactDigest=ARTIFACT, addresses=identities["addresses"],
                features=["telegram"], issuerDigest=ISSUER_DIGEST, servicesSha256=services_sha,
                provisionSha256=PROVISION_SHA,
                funding=[dict(name="publisher", address=PUBLISHER, minimumWei="1000000000000000")],
                serverIpv4="203.0.113.9", signingOrigin="https://community.example",
            ),
            files={"provision.json": PROVISION_SHA},
        )
        host.saved = saved_compose

        # Compute real consent digest via real Setup.shared_consent.
        with setup.site_lock():
            setup.recorded(adopt=False)
            setup.done.update(
                shipment=self.pin,
                verify=dict(action="verify", shipmentSha256=self.pin,
                            release=str(host.release_dir), plans=str(host.state_dir / "plans")),
                clear=True, tools=str(host.release_dir), image=True, folders=True,
                engine=dict(gid=1001),
                issuer=dict(issuerDigest=ISSUER_DIGEST),
                identities=dict(identities=identities),
                measure=True, install=True,
                recognition=dict(servicesSha256=services_sha, checkedSha256=PROVISION_SHA),
                prepare=dict(host=str(host_cfg), commitment=COMMITMENT),
                review=COMMITMENT,
                signed=True,
                temporary_agent=["--agent"],
                provisioned=dict(unitName=WEB, emittedUnitPath=str(host.emitted_web),
                                 unitSha256=hashlib.sha256(host.web_unit_bytes).hexdigest(),
                                 installation=str(host.state_dir / "service/install.json")),
                credential=dict(ref="service-auth"),
                agent_unit=dict(unitName=AGENT, emittedUnitPath=str(host.emitted_agent),
                                unitSha256=hashlib.sha256(host.agent_unit_bytes).hexdigest()),
                ready=True,
            )
            setup.saved = saved_compose
            setup.shared_proof = setup.done["recognition"]
            setup.shared_settings(None)
            with self.assertRaises(cli.Stop) as consent_stop:
                setup.shared_consent(COMMITMENT)
            self.assertEqual(str(consent_stop.exception), "awaiting_setup_consent")
            consent_digest = setup.done["consent"]
            setup.save("ready", True)
            setup.sync_steps()

        # Patch only the external Node CLI calls, state_owner, updates, and snapshot adapter; keep real Setup, Supervisor, Watcher, local, start.
        def fake_node(self_setup, script, *args, **kwargs):
            if script == "web2-host-agent-cli.ts" and "verify-unit" in args:
                return dict(self_setup.done["agent_unit"])
            if script == "web2-host-compose-cli.ts" and "funding" in args:
                return host.funding_rows
            if script == "web2-host-inspect-cli.ts":
                active_pid = 51 if host.attended_state == "active" else 61 if host.web_state == "active" else None
                op = "web2-service-" + ("a" if host.attended_state == "active" else "b") * 36
                lease = (dict(present=True, ownerKind="web2-service", installationIdMatch=True, operationId=op,
                              holder=dict(lifetime="alive", uid=1000, hostPid=active_pid))
                         if active_pid else dict(present=False))
                ops = [dict(installationIdMatch=True, operationId=op, holder=lease["holder"])] if active_pid else []
                report = dict(
                    schema="pirate.web2-host-inspect/1", readOnly=True,
                    installation=dict(origin="https://community.example", installationId=SITE,
                                      communityId=COMMUNITY, releaseSourceHead=SOURCE_HEAD,
                                      releaseArtifactDigest=ARTIFACT, generation=1,
                                      configurationRevision=dict(activeRevision=1, planRevision=1, source="web2-original.json")),
                    publisher=dict(address=PUBLISHER),
                    policy=dict(activeAtInspection=True, admission=dict(activeAtInspection=True)),
                    journals=dict(
                        upgradeJournal=dict(present=False), restoreJournal=dict(present=False),
                        wizardOriginal=dict(present=True, initializedMarkerPresent=True, markerValid=True,
                                            phase="running", registrationState="consumed", hasReselection=False),
                    ),
                    leases=dict(controlLock=lease, operationLeases=ops, maintenanceGuard=dict(present=False)),
                    ownerWindow=dict(activationGrant=dict(present=True, status="active",
                                                          managedProfileGeneration=1, validFrom=100, expiresAt=200)),
                    application=dict(status="no_open_stop" if active_pid else "not_running", failure=None),
                )
                if host.inspect_override:
                    host.inspect_override(report)
                return report
            if script == "web2-managed-delivery-cli.ts":
                return host.readback
            raise AssertionError(f"unexpected node call: {script} {args}")

        self.enterContext(patch.object(cli.Setup, "node", fake_node))
        self.enterContext(patch.object(cli.Setup, "state_owner", lambda self_setup: SITE))
        self.enterContext(patch.object(cli.Setup, "owned", lambda self_setup, adopt=True: None))
        def fake_compose(self_setup):
            self_setup.host = host_cfg
            return saved_compose

        self.enterContext(patch.object(cli.Setup, "compose", fake_compose))
        self.enterContext(patch.object(cli.Setup, "space", lambda self_setup: None))
        self.enterContext(patch.object(cli.Setup, "together", lambda self_setup, *a: None))
        self.enterContext(patch.object(cli.Setup, "check_names", lambda self_setup: None))
        self.enterContext(patch.object(cli.Setup, "ens", lambda self_setup: None))
        self.enterContext(patch.object(cli.Setup, "updates", create=True))
        self.enterContext(patch.object(host.updates, "write_rules", lambda *a: None))
        self.enterContext(patch.object(host.updates, "release", lambda *a: None))
        orig_snapshot = machine.snapshot
        self.enterContext(patch.object(machine, "snapshot", lambda s: host.snapshot_for(s, orig_snapshot)))

        # Run real install_units for shared setup first (via Setup.main) and check only agent is enabled, NOT web!
        # First verify non-shared install_units still enables BOTH agent and web (unrelated installations unchanged).
        plain_host = SimulatedHost(self.home / "plain", installer_info, controller_box["controller"])
        plain_setup = cli.Setup(plain_host, dict(
            hostname="plain.example", serverIpv4="203.0.113.11", features=[], drawingSender=False,
            serviceUser="pirate", ports=dict(front=8789, inner=8790),
            shipment=dict(directory=str(self.inbox), sha256=self.pin),
        ))
        plain_setup.release, plain_setup.state, plain_setup.host = plain_host.release_dir, plain_host.state_dir, plain_host.folder / "host-cfg"
        plain_setup.done.update(
            agent_unit=dict(unitName=plain_setup.units["agent"], emittedUnitPath=str(plain_host.emitted_agent),
                            unitSha256=hashlib.sha256(plain_host.agent_unit_bytes).hexdigest()),
            provisioned=dict(unitName=plain_setup.units["web"], emittedUnitPath=str(plain_host.emitted_web),
                             unitSha256=hashlib.sha256(plain_host.web_unit_bytes).hexdigest()),
        )
        plain_setup.install_units()
        self.assertEqual(plain_host.enabled_units, [[plain_setup.units["agent"], plain_setup.units["web"]]])

        # Now run shared Setup.main(): install_units runs first, then arm_setup_start.
        # Prepare host.review once site.conf exists (or compute its exact sha256).
        drop_bytes = f"[Service]\nEnvironment=HOME={host.state_dir}\n".encode()
        host.review = dict(
            installer=installer_info, installationId=SITE, origin="https://community.example",
            controller=controller_box["controller"], commitment=COMMITMENT, consent=consent_digest,
            communityId=COMMUNITY, publisher=PUBLISHER, releaseSourceHead=SOURCE_HEAD,
            releaseArtifactDigest=ARTIFACT, dropSha256=hashlib.sha256(drop_bytes).hexdigest(),
            funding=saved_compose["review"]["funding"], signedReviewSha256=start.digest(saved_compose),
        )
        attached = dict(activationDigest=ACTIVATION_DIGEST, handbackDigest=RECEIPT_HEX, sealDigest=RECEIPT_HEX)
        host.receipt = dict(
            installationId=SITE, origin="https://community.example", communityId=COMMUNITY,
            releaseSourceHead=SOURCE_HEAD, releaseArtifactDigest=ARTIFACT,
            publisher=PUBLISHER, controller=controller_box["controller"], commitment=COMMITMENT,
            chainId=6343, revision=1, planDigest=PLAN_DIGEST, activationDigest=ACTIVATION_DIGEST,
            practiceDigest=None, grant=dict(validFrom=100, expiresAt=200),
            delivery=host.readback, attached=attached, healthy=attached,
            authority=host.current_authority.copy(),
        )

        # Auto-enabled web unit is refused at arm_setup_start.
        host.web_enabled = "enabled"
        with self.assertRaisesRegex(cli.Stop, "unguarded_permanent_unit"):
            with redirect_stdout(io.StringIO()):
                setup.main()
        # Shared install_units enabled ONLY agent, never web.
        self.assertEqual(host.enabled_units, [[AGENT]])
        self.assertEqual(host.register_calls, 0)
        self.assertFalse((host.setup / "watcher.json").exists())
        host.web_enabled = "disabled"

        # 4. Lost manager reply on register(), then resume via real cli.private_site(..., resume=True) + setup.main().
        host.lost_register = True
        with self.assertRaises(InterruptedError):
            with redirect_stdout(io.StringIO()):
                setup.main()
        self.assertTrue((host.setup / "watcher.json").exists())
        self.assertEqual(host.register_calls, 1)
        self.assertEqual(host.effects, [])

        host.lost_register = False
        resumed = cli.private_site(host, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE, resume=True)
        with redirect_stdout(io.StringIO()):
            resumed.main()
        self.assertEqual(host.register_calls, 1)  # Reconciled by readback, never registered twice.
        self.assertEqual(host.effects, ["start-agent", "attend"])
        self.assertEqual(host.attended_state, "active")

        # 5. Absent listener while watcher.json exists: first_run refuses, no second launcher fallback!
        channel_path = self.home / "watcher-run/reopen.sock"
        self.enterContext(patch.object(local, "CHANNEL", str(channel_path)))
        self.enterContext(patch.object(Path, "home", classmethod(lambda cls: self.home)))
        with self.assertRaisesRegex(cli.Stop, first.UNSAFE):
            first.private_setup(["--private-setup-status", str(self.inbox), self.pin, SERVICE], host)
        with self.assertRaisesRegex(cli.Stop, first.UNSAFE):
            first.private_setup(["--private-setup", str(self.inbox), self.pin, SERVICE, "--resume", install_id], host)

        # 6. Altered registration and auto-enabled web refused by real Watcher.
        watcher = cli.setup_watcher(host)
        known_pin = host.registration
        host.registration = "0" * 64
        with self.assertRaisesRegex(cli.Stop, "watcher_binding_changed"):
            watcher.tick()
        host.registration = known_pin
        host.web_enabled = "enabled"
        with self.assertRaisesRegex(cli.Stop, "unguarded_permanent_unit"):
            watcher.tick()
        host.web_enabled = "disabled"

        # 7. Pending effects and zero publisher balance.
        host.activation_state = "activation_pending"
        self.assertEqual(watcher.tick(), "activation_pending")
        host.activation_state = "confirmed"
        for field, bad in (("pending", True), ("controller", PUBLISHER),
                           ("custodyBindingDigest", "0" * 64), ("registrationDigest", "0" * 64)):
            old = host.current_authority[field]
            host.current_authority[field] = bad
            with self.assertRaisesRegex(cli.Stop, "activation_authority_changed"):
                watcher.tick()
            host.current_authority[field] = old
        # Zero publisher balance blocks cutover even with confirmed activation and valid authority.
        with self.assertRaisesRegex(cli.Stop, "balance_unconfirmed"):
            watcher.tick()

        # Fund publisher for pre-confirmation reboot and cutover.
        host.funding_rows[0]["balanceWei"] = "2000000000000000"
        host.funding_rows[0]["funded"] = True

        # 8. Pre-confirmation reboot: real Watcher.setup() restores installer + saved and restarts attended!
        host.attended_state = "inactive"
        host.activation_state = "confirmation_required"
        host.boot = "2" * 32
        self.assertEqual(watcher.tick(), "confirmation_required")
        self.assertEqual(host.attended_state, "active")
        self.assertEqual(host.effects, ["start-agent", "attend", "attend"])

        # 9. Interrupted stop blocks reconnect and unrequested web start.
        host.activation_state = "confirmed"
        host.fault = "before-stop"
        with self.assertRaises(InterruptedError):
            watcher.tick()
        host.fault = None
        host.attended_state, host.web_state = "inactive", "active"
        with self.assertRaisesRegex(cli.Stop, "start_state_conflict"):
            watcher.tick()
        host.attended_state, host.web_state = "active", "inactive"

        # 10. Real Watcher.serve() with wake pipe + real first_run reconnect + refusal of other accounts + boot!
        def deliver_owner(program, request):
            program.RUN = host.setup / "open"
            program.own = lambda path: path.mkdir(parents=True, exist_ok=True)
            program.write = lambda path, text, *args: path.write_text(text)

            def send(port):
                self.assertEqual(port, 8789)
                row = json.loads((program.RUN / SITE / "request.json").read_bytes())
                host.links.append(row)
                return dict(codeSha256=row["codeSha256"], localhost=True, expiresAt=(host.now + 60) * 1000)

            return orig_owner_request(program, request, send)

        orig_owner_request = local.owner_request
        self.enterContext(patch.object(local, "owner_request", deliver_owner))

        # Only adapt the client-side root-UID assertion to os.getuid() for unprivileged test;
        # the server side (local.handle) still uses real kernel SO_PEERCRED unmodified!
        real_peer_uid = local.peer_uid
        def client_request(mode, pin, installation):
            with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as channel:
                channel.settimeout(10)
                channel.connect(local.CHANNEL)
                self.assertEqual(real_peer_uid(channel), os.getuid())
                channel.sendall(json.dumps([mode, pin, installation]).encode())
                data = channel.recv(4097)
                if not (0 < len(data) <= 4096):
                    raise cli.Stop("pending_operation_conflict")
                answer = json.loads(data)
                if mode == local.STATUS:
                    return json.dumps(answer)
                return answer

        self.enterContext(patch.object(local, "request", client_request))

        reader, writer = os.pipe()
        results = Queue()
        def run_serve():
            try:
                cli.setup_watcher(host).serve(reader, results.put)
            except Exception as error:
                results.put(error)

        thread = threading.Thread(target=run_serve, daemon=True)
        thread.start()
        try:
            # First tick completes cutover (stops attended, starts permanent web, verifies public).
            self.assertEqual(results.get(timeout=10), "permanent_ready")
            self.assertEqual(host.web_state, "active")
            self.assertEqual(host.attended_state, "inactive")

            # Once permanentStart exists, ordinary Setup.main() is permanently refused.
            with self.assertRaisesRegex(cli.Stop, "pending_operation_conflict"):
                cli.private_site(host, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE, resume=True).main()

            # Real first_run.launch status and resume over real Unix SOCK_SEQPACKET channel!
            buf = io.StringIO()
            with redirect_stdout(buf):
                self.assertEqual(first.private_setup(["--private-setup-status", str(self.inbox), self.pin, SERVICE], host), 0)
            status_out = json.loads(buf.getvalue())
            self.assertEqual(status_out["installationId"], install_id)
            self.assertEqual(status_out["uid"], os.getuid())
            self.assertEqual(status_out["shipmentSha256"], self.pin)
            self.assertEqual([r["port"] for r in status_out["listeners"]], [80, 443])

            buf = io.StringIO()
            with redirect_stdout(buf):
                self.assertEqual(first.private_setup(["--private-setup", str(self.inbox), self.pin, SERVICE, "--resume", install_id], host), 0)
            link1 = buf.getvalue().strip()
            self.assertRegex(link1, r"^http://localhost:8789/#[A-Za-z0-9_-]{43}$")

            # Installed --inspect stays closed.
            with self.assertRaisesRegex(cli.Stop, "pending_operation_conflict"):
                first.private_setup(["--private-setup", str(self.inbox), self.pin, SERVICE, "--inspect", install_id], host)

            # Refusal of other accounts (UID mismatch against real kernel SO_PEERCRED), wrong shipment, wrong draft.
            for mode, bad_pin, bad_id in (
                ("--resume", "0" * 64, install_id),
                ("--resume", self.pin, "0" * 32),
            ):
                with self.assertRaisesRegex(cli.Stop, "pending_operation_conflict"):
                    client_request(mode, bad_pin, bad_id)
            host.review["installer"]["uid"] = os.getuid() + 1
            with self.assertRaisesRegex(cli.Stop, "pending_operation_conflict"):
                client_request("--resume", self.pin, install_id)
            host.review["installer"]["uid"] = os.getuid()
            self.assertEqual(len(host.links), 1)

            # Post-cutover reboot: new boot_id restarts permanent web and reconnect issues a fresh owner link.
            host.web_state = "inactive"
            host.boot = "3" * 32
            os.write(writer, b"w")
            self.assertEqual(results.get(timeout=10), "permanent_ready")
            self.assertEqual(host.web_state, "active")

            buf = io.StringIO()
            with redirect_stdout(buf):
                self.assertEqual(first.private_setup(["--private-setup", str(self.inbox), self.pin, SERVICE, "--resume", install_id], host), 0)
            link2 = buf.getvalue().strip()
            self.assertRegex(link2, r"^http://localhost:8789/#[A-Za-z0-9_-]{43}$")
            self.assertNotEqual(link1, link2)
            self.assertEqual(len(host.links), 2)
        finally:
            os.close(writer)
            thread.join(timeout=10)
            os.close(reader)
        self.assertFalse(thread.is_alive())
        self.assertFalse(os.path.lexists(channel_path))

        # Same-boot unexpected web stop refuses automatic restart.
        host.web_state = "inactive"
        with self.assertRaisesRegex(cli.Stop, "start_state_conflict"):
            cli.setup_watcher(host).tick()

    def test_stock_host_real_manager_and_hooks_through_cli(self):
        """Exercise an UNSUBCLASSED stock cli.Host() through Setup.main(),
        SystemdWatcherManager, Host.verified/authority/activation/public/clock,
        and --setup-watcher with ZERO hand-attached verification methods."""
        keys = SITE_TEST["issue"]()
        draft_dir = self.home / ".pirate-private-setup"
        probe_host = cli.Host()
        files = cli.Setup(probe_host, DRAFT).program()
        files["service-interface.json"] = BASE["digest"](
            runpy.run_path(str(LINUX.parents[1] / "installer/fixture.py"))["SERVICE"])
        body = json.dumps(dict(sourceHead=SOURCE_HEAD, files=files)).encode()
        (self.inbox / "bootstrap-body.json").write_bytes(body)
        index = json.loads((self.inbox / "shipment.json").read_bytes())
        index["files"]["bootstrap-body.json"] = dict(size=len(body), sha256=BASE["digest"](body))
        for name in index["files"]:
            (self.inbox / name).touch()
        data = json.dumps(index).encode()
        (self.inbox / "shipment.json").write_bytes(data)
        for file in self.inbox.iterdir():
            file.chmod(0o600)
        self.pin = BASE["digest"](data)

        self.invoke()
        self.pair()
        self.save(DRAFT)
        install_id = self.invoke(status=True)["installationId"]
        installer_info = dict(uid=os.getuid(), installationId=install_id, shipmentSha256=self.pin)

        self.enterContext(patch.object(first, "ROOT_UID", os.getuid()))
        self.enterContext(patch.object(first, "listeners", lambda: []))
        self.enterContext(patch.object(cli, "SHARED_SERVICE", dict(origin="https://service.example", trust=keys["trust"])))

        # Unsubclassed stock cli.Host()! Confirm real setup_manager & all 6 hooks exist natively.
        stock = cli.Host()
        folder = self.home / "stock-machine"
        stock.setup = folder / "host"
        stock.keys = folder / "keys"
        stock.library = folder / "library"
        stock.runtime = folder / "run"
        stock.system = folder / "system"
        stock.commands = folder / "commands"
        proc_dir = folder / "proc"
        groups_dir = folder / "groups"
        state_dir = folder / "state"
        release_dir = folder / "release"
        host_cfg = folder / "host-cfg"
        for d in (stock.keys, stock.library, stock.runtime, stock.system, stock.commands,
                  proc_dir / "net", groups_dir, state_dir / "plans", state_dir / "control",
                  state_dir / "inputs", host_cfg, release_dir / "source/deploy/linux/web2-upgrade-host",
                  release_dir / "toolchain"):
            d.mkdir(parents=True, exist_ok=True)
        open_bytes = (LINUX / "web2-upgrade-host/open.py").read_bytes()
        (release_dir / "source/deploy/linux/web2-upgrade-host/open.py").write_bytes(open_bytes)
        (stock.commands / "community-open").write_bytes(open_bytes)
        (stock.commands / "community-open").chmod(0o755)
        emitted_agent = folder / "emitted-agent.service"
        emitted_web = folder / "emitted-web.service"
        agent_unit_bytes = b"[Unit]\n[Service]\nUser=pirate\nExecStart=/bin/true\n"
        web_unit_bytes = b"[Unit]\n[Service]\nUser=pirate\nExecStart=/bin/true\n"
        emitted_agent.write_bytes(agent_unit_bytes)
        emitted_web.write_bytes(web_unit_bytes)

        # Verify stock Host passes Watcher.__init__ natively without any hand-attached hooks!
        self.assertIsNotNone(cli.setup_watcher(stock))

        # Simulate ONLY external boundaries (systemctl, curl, node, check/account/updates),
        # NEVER overriding verified, authority, activation, public, clock, or setup_manager!
        controller_addr = "0x" + "1" * 40
        state_box = dict(agent="inactive", attended="inactive", web="inactive",
                         enabled_watcher=False, public_ready=False, registration_consumed=False,
                         grant_active=False)
        readback = dict(commitment=RECEIPT_HEX, handbackDigest=RECEIPT_HEX, sealDigest=RECEIPT_HEX,
                        recordDigest=RECEIPT_HEX, credentialDigest=RECEIPT_HEX)
        units_info = {}

        def refresh_proc():
            prefix, linux = ["/usr/bin/node"], release_dir / "source/deploy/linux"
            agent_argv = [*prefix, str(linux / "web2-host-agent-cli.ts"), "--action", "serve",
                          "--config", str(host_cfg / "agent.json")]
            web_argv = [*prefix, str(linux / "web2-service-boot.ts"), str(state_dir / "service/install.json")]
            for name, st, pid, argv in (
                (AGENT, state_box["agent"], 41, agent_argv),
                (ATTENDED, state_box["attended"], 51, web_argv),
                (WEB, state_box["web"], 61, web_argv),
            ):
                live = st == "active"
                units_info[name] = dict(
                    Id=name, ActiveState=st, LoadState="loaded", User="pirate",
                    MainPID=str(pid if live else 0), Job="", NeedDaemonReload="no",
                    ExecStart="{ path=" + argv[0] + " ; argv[]=" + " ".join(argv) + " ; ignore_errors=no ; }",
                    ControlGroup="/system.slice/" + name if live else "",
                    FragmentPath=str(stock.system / name),
                    DropInPaths=str(stock.system / (WEB + ".d/site.conf")) if name == WEB else "",
                )
                grp = groups_dir / name
                grp.mkdir(parents=True, exist_ok=True)
                (grp / "cgroup.procs").write_text(str(pid) if live else "")
                pdir = proc_dir / str(pid)
                fds = pdir / "fd"
                fds.mkdir(parents=True, exist_ok=True)
                for link in fds.iterdir():
                    link.unlink()
                if not live:
                    continue
                (pdir / "exe").unlink(missing_ok=True)
                (pdir / "exe").symlink_to(argv[0])
                (pdir / "cmdline").write_bytes(("\0".join(argv) + "\0").encode())
                (pdir / "status").write_text("Uid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\n")
                if name != AGENT:
                    for inode in (91, 92, 93):
                        (fds / str(inode)).symlink_to(f"socket:[{inode}]")
            rows = "header\n"
            if state_box["attended"] == "active" or state_box["web"] == "active":
                rows += "0: 0100007F:2255 peer 0A - - - 1000 - 91\n"
                rows += "1: 00000000:01BB peer 0A - - - 1000 - 92\n"
                rows += "2: 00000000:0050 peer 0A - - - 1000 - 93\n"
            (proc_dir / "net/tcp").write_text(rows)

        def fake_root(argv, **options):
            if argv == ["/usr/bin/systemctl", "daemon-reload"]:
                return 0, ""
            if argv[:2] == ["/usr/bin/systemctl", "enable"]:
                if "pirate-web2-setup-watcher.service" in argv:
                    state_box["enabled_watcher"] = True
                return 0, ""
            if argv == ["/usr/bin/systemctl", "is-enabled", WEB]:
                return 1, "disabled"
            if argv[:3] == ["/usr/bin/systemctl", "show", "--all"]:
                return 0, "\n".join(k + "=" + v for k, v in units_info[argv[-1]].items())
            if argv == ["/usr/bin/systemctl", "show", "--property=ActiveState", ATTENDED]:
                return 0, f"ActiveState={state_box['attended']}\n"
            if argv[:2] == ["/usr/bin/systemctl", "is-active"]:
                unit = argv[2]
                st = state_box["agent"] if unit == AGENT else state_box["web"] if unit == WEB else state_box["attended"]
                return (0 if st == "active" else 3), st + "\n"
            if argv == ["/usr/bin/systemctl", "start", AGENT]:
                state_box["agent"] = "active"
                return 0, ""
            if argv == ["/usr/bin/systemctl", "start", WEB]:
                state_box["web"] = "active"
                return 0, ""
            if argv == ["/usr/bin/systemctl", "kill", "--kill-whom=main", "--signal=SIGTERM", ATTENDED]:
                state_box["attended"] = "inactive"
                return 0, ""
            if argv[0] == "/usr/bin/systemd-run":
                output = next(arg.split("file:", 1)[1] for arg in argv if arg.startswith("--property=StandardOutput=file:"))
                Path(output).write_text("Private pairing code: " + "Y" * 43 + "\n")
                state_box["attended"] = "active"
                return 0, ""
            if argv[0] == "/usr/bin/curl":
                if not state_box["public_ready"]:
                    return 7, ""
                op = "web2-service-" + "b" * 36
                return 0, json.dumps(dict(
                    installationId=SITE, origin="https://community.example", communityId=COMMUNITY,
                    releaseSourceHead=SOURCE_HEAD, releaseArtifactDigest=ARTIFACT, revision=1,
                    operationId=op, infrastructure="provisioned", signIn="available",
                    signedOut=True, ownerAccess=True,
                ))
            raise AssertionError(f"unexpected stock root cmd: {argv}")

        def fake_node(self_setup, script, *args, **kwargs):
            if script == "web2-host-agent-cli.ts" and "verify-unit" in args:
                return dict(self_setup.done["agent_unit"])
            if script == "web2-host-compose-cli.ts" and "funding" in args:
                return [dict(name="publisher", address=PUBLISHER, minimumWei="1000000000000000",
                             balanceWei="2000000000000000", funded=True, chainId=6343)]
            if script == "web2-host-inspect-cli.ts":
                active_pid = 51 if state_box["attended"] == "active" else 61 if state_box["web"] == "active" else None
                op = "web2-service-" + ("a" if state_box["attended"] == "active" else "b") * 36
                lease = (dict(present=True, ownerKind="web2-service", installationIdMatch=True, operationId=op,
                              holder=dict(lifetime="alive", uid=1000, hostPid=active_pid))
                         if active_pid else dict(present=False))
                ops = [dict(installationIdMatch=True, operationId=op, holder=lease["holder"])] if active_pid else []
                now_ts = stock.clock()
                return dict(
                    schema="pirate.web2-host-inspect/1", readOnly=True,
                    installation=dict(origin="https://community.example", installationId=SITE,
                                      communityId=COMMUNITY, releaseSourceHead=SOURCE_HEAD,
                                      releaseArtifactDigest=ARTIFACT, generation=1,
                                      configurationRevision=dict(activeRevision=1, planRevision=1, source="web2-original.json")),
                    publisher=dict(address=PUBLISHER),
                    policy=dict(activeAtInspection=True, admission=dict(activeAtInspection=True)),
                    journals=dict(
                        upgradeJournal=dict(present=False), restoreJournal=dict(present=False),
                        wizardOriginal=dict(present=state_box["registration_consumed"],
                                            initializedMarkerPresent=state_box["registration_consumed"],
                                            markerValid=state_box["registration_consumed"],
                                            phase="running" if state_box["registration_consumed"] else "empty",
                                            registrationState="consumed" if state_box["registration_consumed"] else "pending",
                                            hasReselection=False),
                    ),
                    leases=dict(controlLock=lease, operationLeases=ops, maintenanceGuard=dict(present=False)),
                    ownerWindow=dict(activationGrant=dict(present=state_box["grant_active"],
                                                          status="active" if state_box["grant_active"] else "missing",
                                                          managedProfileGeneration=1,
                                                          validFrom=now_ts - 60, expiresAt=now_ts + 3600)),
                    application=dict(status="no_open_stop" if active_pid else "not_running", failure=None),
                )
            if script == "web2-managed-delivery-cli.ts":
                return readback
            raise AssertionError(f"unexpected node call: {script} {args}")

        self.enterContext(patch.object(stock, "check", lambda: None))
        self.enterContext(patch.object(stock, "identity", lambda: {}))
        self.enterContext(patch.object(stock, "resident", lambda: "pirate"))
        self.enterContext(patch.object(stock, "own", lambda p: None))
        self.enterContext(patch.object(stock, "account", lambda *a: None))
        self.enterContext(patch.object(stock, "hold_updates", lambda: None))
        self.enterContext(patch.object(stock, "low_ports_restricted", lambda: False))
        self.enterContext(patch.object(stock, "port_free", lambda port: not (state_box["attended"] == "active" or state_box["web"] == "active")))
        self.enterContext(patch.object(stock, "interactive", lambda: False))
        self.enterContext(patch.object(stock, "tools", lambda rel: (["/usr/bin/node"], rel / "source/deploy/linux")))
        self.enterContext(patch.object(stock, "root", fake_root))
        self.enterContext(patch.object(stock.updates, "write_rules", lambda *a: None))
        self.enterContext(patch.object(stock.updates, "release", lambda *a: None))

        # Bind site via real private_site + Ed25519 evidence.
        def observe_stock(request):
            signed = SITE_TEST["issue"](request=request, keys=keys, change={"controller": controller_addr})
            return signed
        self.enterContext(patch.object(stock, "site_evidence", observe_stock, create=True))
        with self.assertRaises(cli.Stop) as prop:
            cli.private_site(stock, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE)
        setup = cli.private_site(stock, draft_dir, os.getuid(), install_id, self.inbox, self.pin, SERVICE,
                                 confirmation=prop.exception.report["confirmation"])

        services_file = setup.root / "shared-services.json"
        services_file.write_text('{"songEngagement":{"requested":true,"veryAppId":"app-1"}}')
        services_sha = hashlib.sha256(services_file.read_bytes()).hexdigest()
        identities = dict(communityId=COMMUNITY, addresses=dict(publisher=PUBLISHER))
        saved_compose = dict(
            review=dict(
                installationId=SITE, origin="https://community.example", communityId=COMMUNITY,
                sourceHead=SOURCE_HEAD, artifactDigest=ARTIFACT, addresses=identities["addresses"],
                features=["telegram"], issuerDigest=ISSUER_DIGEST, servicesSha256=services_sha,
                provisionSha256=PROVISION_SHA,
                funding=[dict(name="publisher", address=PUBLISHER, minimumWei="1000000000000000")],
                serverIpv4="203.0.113.9", signingOrigin="https://community.example",
            ),
            files={"provision.json": PROVISION_SHA},
        )
        with setup.site_lock():
            setup.recorded(adopt=False)
            setup.done.update(
                shipment=self.pin,
                verify=dict(action="verify", shipmentSha256=self.pin,
                            release=str(release_dir), plans=str(state_dir / "plans")),
                clear=True, tools=str(release_dir), image=True, folders=True,
                engine=dict(gid=1001), issuer=dict(issuerDigest=ISSUER_DIGEST),
                identities=dict(identities=identities), measure=True, install=True,
                recognition=dict(servicesSha256=services_sha, checkedSha256=PROVISION_SHA),
                prepare=dict(host=str(host_cfg), commitment=COMMITMENT),
                review=COMMITMENT, signed=True, temporary_agent=["--agent"],
                provisioned=dict(unitName=WEB, emittedUnitPath=str(emitted_web),
                                 unitSha256=hashlib.sha256(web_unit_bytes).hexdigest(),
                                 installation=str(state_dir / "service/install.json")),
                credential=dict(ref="service-auth"),
                agent_unit=dict(unitName=AGENT, emittedUnitPath=str(emitted_agent),
                                unitSha256=hashlib.sha256(agent_unit_bytes).hexdigest()),
                ready=True,
            )
            setup.saved = saved_compose
            setup.shared_proof = setup.done["recognition"]
            setup.shared_settings(None)
            with self.assertRaises(cli.Stop):
                setup.shared_consent(COMMITMENT)
            setup.save("ready", True)
            setup.sync_steps()

        orig_snapshot = machine.snapshot
        self.enterContext(patch.object(cli.Setup, "node", fake_node))
        self.enterContext(patch.object(cli.Setup, "state_owner", lambda s: SITE))
        self.enterContext(patch.object(cli.Setup, "owned", lambda s, adopt=True: None))
        def fake_compose(s):
            s.host = host_cfg
            return saved_compose
        self.enterContext(patch.object(cli.Setup, "compose", fake_compose))
        self.enterContext(patch.object(cli.Setup, "space", lambda s: None))
        self.enterContext(patch.object(cli.Setup, "together", lambda s, *a: None))
        self.enterContext(patch.object(cli.Setup, "check_names", lambda s: None))
        self.enterContext(patch.object(cli.Setup, "ens", lambda s: None))
        self.enterContext(patch.object(machine, "snapshot", lambda s: (refresh_proc(), orig_snapshot(s, proc_dir, groups_dir, lambda u: (1000, 1000)))[1]))

        # Run real Setup.main() on stock Host(): writes review.json, installs systemd watcher unit
        # via real SystemdWatcherManager.register(), and starts attended Wizard!
        with redirect_stdout(io.StringIO()):
            setup.main()
        self.assertTrue((setup.root / "review.json").is_file())
        self.assertTrue(state_box["enabled_watcher"])
        unit_file = stock.system / "pirate-web2-setup-watcher.service"
        self.assertTrue(unit_file.is_file())
        pin = stock.setup_manager.registered()
        self.assertRegex(pin, r"^[0-9a-f]{64}$")
        self.assertIn(f"--setup-watcher {pin}", unit_file.read_text())

        # Before registration/grant confirmation, stock Host.activation() returns confirmation_required.
        watcher = cli.setup_watcher(stock)
        self.assertEqual(watcher.tick(), "confirmation_required")

        # Now write durable local authority + activation proof files in state/control and mark public ready.
        now_ts = stock.clock()
        authority_doc = dict(
            pending=False, communityId=COMMUNITY, installationId=SITE,
            controller=controller_addr, publisher=PUBLISHER, planDigest=PLAN_DIGEST,
            custodyBindingDigest=CUSTODY_DIGEST, registrationDigest=REGISTRATION_DIGEST,
        )
        (state_dir / "control/activation-authority.json").write_text(json.dumps(authority_doc))
        (state_dir / "control/activation-authority.json").chmod(0o600)
        attached = dict(activationDigest=ACTIVATION_DIGEST, handbackDigest=RECEIPT_HEX, sealDigest=RECEIPT_HEX)
        proof_doc = dict(
            receiverPath=str(folder / "receiver.json"),
            packetPath=str(folder / "packet.json"),
            proof=dict(
                installationId=SITE, origin="https://community.example", communityId=COMMUNITY,
                releaseSourceHead=SOURCE_HEAD, releaseArtifactDigest=ARTIFACT,
                publisher=PUBLISHER, controller=controller_addr, commitment=COMMITMENT,
                chainId=6343, revision=1, planDigest=PLAN_DIGEST, activationDigest=ACTIVATION_DIGEST,
                practiceDigest=None, grant=dict(validFrom=now_ts - 60, expiresAt=now_ts + 3600),
                delivery=readback, attached=attached, healthy=attached, authority=authority_doc,
            ),
        )
        (state_dir / "control/activation-proof.json").write_text(json.dumps(proof_doc))
        (state_dir / "control/activation-proof.json").chmod(0o600)
        state_box["registration_consumed"] = True
        state_box["grant_active"] = True
        state_box["public_ready"] = True

        # Stock Watcher + stock Host.verified/authority/activation/public completes cutover to permanent_ready!
        self.assertEqual(watcher.tick(), "permanent_ready")
        self.assertEqual(state_box["web"], "active")
        self.assertEqual(state_box["attended"], "inactive")

        # Tampering with the watcher unit pin is refused by --setup-watcher CLI entry!
        out_err = io.StringIO()
        with patch("sys.stderr", out_err):
            rc = cli.main(["--setup-watcher", "0" * 64], stock)
        self.assertEqual(rc, 1)
        self.assertEqual(json.loads(out_err.getvalue())["error"], "watcher_binding_changed")


if __name__ == "__main__":
    unittest.main()
