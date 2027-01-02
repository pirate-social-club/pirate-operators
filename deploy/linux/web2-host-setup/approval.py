"""Steps from the recognition check to the signed, provisioned installation."""
import hashlib
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import time

from web2_host_setup_base import Stop, require
from web2_host_setup_choices import KEY_AGAIN
from web2_host_setup_record import Record


class ApprovalSteps(Record):
    site_approved = False
    installer = None

    def confirm_site(self, confirmation):
        """No site directory or journal for a draft name. The paired first
        page can correct it and request another proposal without side effects."""
        if confirmation is None and os.path.lexists(self.root / "steps.json"):
            return  # recorded() must find an existing matching selection under lock.
        scope = ["site", self.c]
        if self.installer is not None:
            scope.append(self.installer)
        digest = hashlib.sha256(json.dumps(scope, sort_keys=True).encode()).hexdigest()
        if confirmation is None:
            shown = {k: self.c[k] for k in ("hostname", "serverIpv4", "hostnameMode", "hnsHostname", "ensName",
                     "features", "drawingSender", "installDocker", "reportUrl", "shared") if k in self.c}
            raise Stop("awaiting_site_consent", 3, choices=shown, confirmation=digest,
                       prompt="Check the address and choices before preparing this server. Once confirmed, they are fixed.")
        require(confirmation == digest, "site_consent_mismatch")
        self.site_approved = True

    def shared_settings(self, service):
        """Refresh until signing. A later restart uses only the exact signed inputs."""
        path = self.root / "shared-services.json"
        if "signed" in self.done:
            self.c["services"] = {"file": str(path), "sha256": self.done["recognition"]["servicesSha256"]}
            return
        public = self.done["identities"]
        made = public["identities"]
        files = json.loads((self.inbox / "bootstrap-body.json").read_bytes())["files"]
        intent = {
            "origin": "https://" + self.c["hostname"], "installationId": self.id,
            "hostnameMode": self.c.get("hostnameMode", "web2"), "features": self.c["features"],
            "shipmentSha256": self.c["shipment"]["sha256"], "serviceInterfaceSha256": files.get("service-interface.json"),
            "issuerDigest": self.done["issuer"]["issuerDigest"], **self.c["shared"],
            **{k: made[k] for k in ("communityId", "communityKey", "addresses", "rewardsProgramId")}}
        if "drawing" in public:
            intent["drawingWallet"] = public["drawing"]["drawingWallet"]
        def fetch_settings():
            return self.node("web2-host-compose-cli.ts", "--action", "shared-settings", "--request", "/dev/stdin",
                             installed=True, feed=json.dumps({**service, "intent": intent}).encode(), seconds=60)

        try:
            reply = fetch_settings()
        except Stop as err:
            reason = err.report.get("reason")
            can_refresh = (
                "signed" not in self.done
                and getattr(self, "site_context", None) is not None
                and err.report.get("error") == "command_failed"
                and reason in ("site_not_approved", "site_evidence_expired", "site_evidence_required", "shared_settings_refused", None)
            )
            if not can_refresh:
                raise
            import web2_host_setup_site as site_mod
            site_mod.refresh_site_evidence(self, service)
            reply = fetch_settings()
        data = reply["services"].encode()
        pin = hashlib.sha256(data).hexdigest()
        if "prepare" in self.done:
            require(self.done["recognition"]["servicesSha256"] == pin, "inputs_changed_after_prepare")
        self.shared_proof = {**reply["recognition"], "servicesSha256": pin, "expiresAt": reply["expiresAt"]}
        self.write(path, data)
        self.c["services"] = {"file": str(path), "sha256": pin}

    def require_current_settings(self):
        if "shared" in self.c and "signed" not in self.done:
            now_fn = getattr(self.h, "clock", time.time)
            if now_fn() < self.shared_proof["expiresAt"]:
                return
            ctx = getattr(self, "site_context", None)
            if ctx is not None:
                import web2_host_setup_site as site_mod
                site_mod.refresh_site_evidence(self, ctx["service"])
                self.shared_settings(ctx["service"])
                require(now_fn() < self.shared_proof["expiresAt"], "shared_evidence_expired",
                        next="Run setup again to refresh the checks. Your saved choices and approval stay in place.")
                return
            raise Stop("shared_evidence_expired",
                       next="Run setup again to refresh the checks. Your saved choices and approval stay in place.")

    def shared_consent(self, commitment):
        settings = json.loads(self.services())
        review = self.saved["review"]
        choices = {**self.fixed["shared"], "site": review["origin"], "features": review["features"],
                   "signingOrigin": review["signingOrigin"], "accounts": review["funding"], "network": "testnet",
                   "serverIpv4": review["serverIpv4"], "drawingSender": self.fixed["drawingSender"],
                   "hnsName": self.c.get("hnsHostname") or self.done.get("names", {}).get("hns"),
                   "ensName": (self.ens_choice() or {}).get("ensName"),
                   "discussionAppId": settings.get("songEngagement", {}).get("veryAppId")}
        confirmation = hashlib.sha256(json.dumps([self.fixed, choices, self.shared_proof["servicesSha256"],
                                                  commitment], sort_keys=True).encode()).hexdigest()
        if self.confirmation is not None:
            require(self.done.get("consent") == self.confirmation == confirmation, "setup_consent_mismatch")
        else:
            self.save("consent", confirmation)
            prompt = ("Confirm these permanent site settings. Omitted comments and activities cannot be added later. "
                      "This signs the host configuration only. No funds move.")
            if not self.h.interactive():
                raise Stop("awaiting_setup_consent", 3, choices=choices, prompt=prompt, confirmation=confirmation)
            print(json.dumps(choices, indent=2), flush=True)
            require(self.h.ask(prompt + " Type yes to continue: ") == "yes", "setup_consent_required")
        return commitment

    def recognition(self):
        """Refuse a profile that the provider key does not match, before any
        attempt, signature or registration. The result holds for one file."""
        pin = self.saved["files"]["provision.json"]
        if "shared" in self.c:
            self.require_current_settings()
            review = self.saved["review"]
            require(review["servicesSha256"] == self.shared_proof["servicesSha256"] and review["provisionSha256"] == pin
                    and review["communityId"] == self.done["identities"]["identities"]["communityId"]
                    and review["issuerDigest"] == self.done["issuer"]["issuerDigest"] and review["installationId"] == self.id
                    and review["origin"] == "https://" + self.c["hostname"], "shared_preparation_changed")
            if "prepare" in self.done:
                require(self.done["recognition"]["checkedSha256"] == pin, "shared_preparation_changed")
            self.save("recognition", {**self.shared_proof, "checkedSha256": pin})
            self.checked = True
            return
        if self.done.get("recognition", {}).get("checkedSha256") == pin:
            self.checked = True
            return
        if self.key is None:
            raise Stop("awaiting_recognition_check", 3, **KEY_AGAIN)
        self.done.pop("recognition", None)
        self.step("recognition", self.recognition_check)
        require(self.done["recognition"]["checkedSha256"] == pin, "recognition_checked_another_file")
        self.checked = True

    def recognition_check(self):
        chosen = self.c["recognition"]
        key, self.key = self.key, None
        try:
            binding = Path(chosen["binding"]).read_bytes()
        except OSError:
            raise Stop("recognition_binding_unreadable")
        # The binding names the provider project, so its copy does not stay.
        copy = self.root / "requests" / "recognition-binding.json"
        try:
            self.write(copy, binding, owned=True)
            return self.node("web2-host-compose-cli.ts", "--action", "recognition", "--request", self.request("recognition", {
                "provision": str(self.host / "provision.json"), "binding": str(copy), "credentials": "fd:0"}), installed=True, feed=key)
        finally:
            copy.unlink(missing_ok=True)

    def preflight(self):
        self.docker_held()  # A hold can be gone since Docker was checked.
        for script, bundle, *flags in (("web2-lifetime-preflight.ts", "lifetimes", "--require-host-admission"),
                                       ("web2-provisioning-preflight.ts", "preflight")):
            _, text = self.node(script, "--bundle", self.host / (bundle + ".json"), *flags, "--json", installed=True, allow=(0, 1))
            try:
                report = json.loads(text)
            except ValueError:
                raise Stop("preflight_failed", check=script)
            # The owner enters the two provider keys later, in the Wizard. A community
            # that comes back is registered, so the service for that can be gone.
            silent = [r for r in report["refusals"] if bundle == "preflight" and "returning" in self.c
                      and r["check"] == "endpoint_reachability" and r["status"] in ("REFUSE_UNREACHABLE", "REFUSE_MISMATCH")]
            later = silent + [r for r in report["refusals"] if bundle == "preflight" and r["check"] in ("storage_provider", "speech_provider")
                              and r["status"] == "REFUSE_MISSING_EVIDENCE"]
            refused = [{"check": r.get("check", r.get("name")), "status": r["status"]} for r in report["refusals"] if r not in later]
            require(not refused, "preflight_refused", refusals=refused)
            waiting = [r["check"] for r in report.get("waiting", [])]
            if waiting:
                raise Stop("waiting_for_current_block", 3, checks=waiting)
            require(report["ok"] or later, "preflight_refused", refusals=[])
            if silent:
                # A Handshake main address stays closed until its registrar has approved this very server.
                without = ("is registered, so setup goes on. But it opens only after the registrar has approved this server, and that needs the "
                           "registration service with its database: bring them back. " if "hostnameMode" in self.c else
                           "is registered and comes back without it. ")
                print(json.dumps({"status": "registration_service_silent", "next": "The registration service does not answer. This community "
                                  + without + "Check that the signing, publishing and recognition services are still there."}), flush=True)
        self.writers()  # One can have appeared since the folders were clear.
        return True

    def playback_attempt(self):
        """Only a complete unsigned setup-1 can fill a lost prepare entry."""
        try:
            row = self.node("web2-host-compose-cli.ts", "--action", "playback-attempt", "--request", self.host / "provision.json")
            status = self.provision("status")  # Independently recompute the commitment from the installed inputs.
            require(row["provisionSha256"] == self.saved["files"]["provision.json"]
                    and row["dockerSocketGid"] == self.done["engine"]["gid"]
                    and row["installationId"] == status["installationId"] == self.id
                    and row["issuerDigest"] == status["issuerDigest"] == self.done["issuer"]["issuerDigest"]
                    and row["commitmentDigest"] == status["commitmentDigest"]
                    and status["incompleteStarts"] == row["starts"]
                    and status["reusableSignatures"] == status["signingPairs"] == [], "private_live_preparation_changed")
        except (Stop, KeyError, ValueError, TypeError):
            raise Stop("private_live_attempt_incomplete", ready=False,
                       next="The site is closed. Recover the complete matching setup-1 records before retrying.") from None
        return {"attempt": "setup-1", "commitment": row["commitmentDigest"], "host": str(self.host)}

    def prepare(self):
        # A new attempt name each time. Stock provisioning keeps the old ones.
        count = self.done.get("attempts", 0) + 1
        self.done["attempts"] = count
        self.write(self.root / "steps.json", json.dumps(self.done))
        row = self.provision("prepare", "--attempt", f"setup-{count}")
        require(row["dockerSocketGid"] == self.done["engine"]["gid"], "docker_socket_group_changed")
        prepared = {"attempt": row["attemptId"], "commitment": row["commitmentDigest"], "host": str(self.host)}
        if "playback" in self.done:
            require(self.playback_attempt() == prepared, "private_live_preparation_changed")
        return prepared

    def provision(self, action, *args):
        return self.node("web2-host-provision-cli.ts", "--config", self.host / "provision.json", "--action", action, *args, installed=True)

    def review(self):
        commitment = self.done["prepare"]["commitment"]
        if "shared" in self.c:
            return self.shared_consent(commitment)
        if self.approve is None:
            print(json.dumps({"review": self.saved["review"], "recognition": self.done["recognition"],
                              "commitment": commitment}, indent=2), flush=True)
            if not self.h.interactive():
                raise Stop("awaiting_review", 3, commitment=commitment)
            self.approve = self.h.ask("Type the commitment that the reviewer approved: ")
        require(self.approve == commitment, "approved_commitment_mismatch")
        return commitment

    def sign(self):
        self.node("web2-host-issuer-cli.ts", "--action", "sign", "--issuer-dir", self.keys / "issuer", "--provision-config",
                  self.host / "provision.json", "--attempt", self.done["prepare"]["attempt"], "--commitment", self.done["review"],
                  "--bootstrap-out", self.keys / "signed/bootstrap.json", "--binding-policy-out", self.keys / "signed/binding-policy.json",
                  installed=True)
        return True

    def temporary_agent(self):
        path = self.keys / "agent/socket/temporary"
        prefix, linux = self.h.tools(self.release)
        began, said = time.monotonic(), b""
        child = self.h.spawn([*prefix, str(linux / "web2-host-agent-cli.ts"), "--action", "serve", "--config",
                              str(self.host / "temporary-agent.json")])
        try:
            # Field 22, after the command name, which can contain spaces.
            ticks = Path(f"/proc/{child.pid}/stat").read_text().rpartition(")")[2].split()[19]
            deadline = time.monotonic() + 60
            while not (path.exists() and stat.S_ISSOCK(path.lstat().st_mode) and stat.S_IMODE(path.lstat().st_mode) == 0o600):
                require(child.poll() is None and time.monotonic() < deadline, "temporary_agent_failed")
                time.sleep(0.05)
        finally:
            if child.poll() is None:
                child.send_signal(signal.SIGTERM)
            try:
                said = child.communicate(timeout=60)[1]
            except subprocess.TimeoutExpired:
                child.kill()
                child.communicate()
        require(child.returncode == 0, "temporary_agent_failed")
        self.parts("web2-host-agent-cli.ts", began, said or b"")
        args = ["--temp-agent-socket", str(path), "--temp-agent-pid", str(child.pid), "--temp-agent-start-ticks", ticks]
        self.provision("verify-shutdown", *args)
        return args

    def provisioned(self):
        row = self.provision("provision", "--attempt", self.done["prepare"]["attempt"], "--bootstrap-signature",
                             self.keys / "signed/bootstrap.json", "--binding-policy-signature", self.keys / "signed/binding-policy.json",
                             *self.done["temporary_agent"])
        unit = row["diagnostics"]["systemdUnit"]
        return {**{k: unit[k] for k in ("unitName", "emittedUnitPath", "unitSha256")},
                "installation": row["diagnostics"]["paths"]["localInstallation"]}
