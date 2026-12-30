"""The page on which the owner chooses the community's names, before the policy."""
import json
import os
import stat

from web2_host_setup_base import Stop, require
from web2_host_setup_choices import closed, ens_name, hns_name, pinned
from web2_host_setup_record import Record

LATER = "The names are fixed now. A name can be added only together with a new release."
SECONDS = 14 * 86400  # The page renews an unused link by itself. Python cannot wait longer than 24 days.


class NamesSteps(Record):
    def offered(self):
        """A name in the choices file stays the administrator's. One from a copy stays as it was."""
        files = json.loads((self.inbox / "bootstrap-body.json").read_bytes())["files"]
        ens = not {"ensName", "ensMirrorAdmissionFile"} & self.c.keys() and "listener/inventory.json" in files and not self.brought("ens")
        return [*(["hns"] if not {"hnsHostname", "hostnameMode"} & self.c.keys() and not self.brought("hns") else []), *(["ens"] if ens else [])]

    def names_open(self):
        require("prepare" not in self.done, "names_fixed_after_prepare", next=LATER)

    def fresh_primary(self):
        return self.c.get("hostnameMode") == "hns-primary" and "returning" not in self.c

    def ask_names(self):
        self.names_open()
        # When the primary and ENS name are known, ens() opens their separate
        # review after check_names(). Do not offer to overwrite a pending choice.
        primary = self.fresh_primary()
        if primary and self.ens_choice():
            return
        offer = self.offered()
        require(offer, "names_already_in_copy" if "returning" in self.c else "names_already_in_choices")
        self.names_page(offer, freshPrimary=primary)
        chosen = self.chosen_names(self.keys / "names/names.json", offer)
        if primary and {"member_input", "member"} & self.done.keys():
            # A preset name was omitted on retry. Let ens() check this answer
            # against the held proposal or approval without replacing the journal.
            if chosen["ens"]:
                self.c = {**self.c, "ensName": chosen["ens"]}
            return
        if chosen["hns"]:
            chosen["redirect"] = self.node("web2-host-compose-cli.ts", "--action", "redirect", "--request", self.request("redirect", {
                "redirects": str(self.keys / "redirects"), "hnsHostname": chosen["hns"], "serverIpv4": self.c["serverIpv4"]}), installed=True)
        self.save("names", chosen)
        print(json.dumps({"status": "names_saved", "hns": chosen["hns"], "ens": chosen["ens"]}), flush=True)

    def names_page(self, offer, **review):
        folder, redirects = self.directory(self.keys / "names"), self.directory(self.keys / "redirects")
        access = folder / "owner-access.txt"
        access.unlink(missing_ok=True)  # A killed page leaves its link, which is dead.
        request = self.request("names", {
            "schema": "pirate.web2-host-names/1", "installationId": self.id, "hostname": self.c["hostname"], "serverIpv4": self.c["serverIpv4"],
            **review, "offer": offer, "portsClosed": self.h.low_ports_restricted(), "directory": str(folder), "redirects": str(redirects),
            "dist": str(self.release / "wizard"), "frontPort": self.c["ports"]["front"], "innerPort": self.c["ports"]["inner"]})
        print(json.dumps({"status": "names_page_opening", "readThisFile": str(access),
                          "next": "The file holds the link for the owner and exists once the page is open. This command waits until the owner has finished."}), flush=True)
        waiting = Stop("awaiting_names", 3, next="Run the same command again to open the page again.")
        try:
            with self.h.updates.on(self.h.hold_updates):
                status, response = self.node("web2-host-names-cli.ts", "--action", "serve", "--request", request, installed=True, allow=(0, 2), seconds=SECONDS)
        except KeyboardInterrupt:
            raise waiting from None
        if status == 2:  # Closed before the owner finished.
            raise waiting
        return response

    def member_review(self, request):
        """An unanswered review can reopen with the same phone. An interrupted
        issuance can only continue from its checked, signed record."""
        selection = request["selection"]
        held = self.done.get("member_input")
        if held is not None and "approved" in held:
            selection["digest"] = pinned(held["approved"])
            return
        if held is not None and "proposal" not in held:
            raise Stop("host_setup_ens_phone_interrupted",
                       next="Setup was interrupted while creating the phone identity, before its proposal was saved. "
                            "Setup cannot create a second identity on this installation. Begin again on a new or emptied server.")
        if not self.asking:
            require(held is None, "host_setup_ens_member_required",
                    next="Run setup with --names to resume the same review. A lost identity cannot be replaced.")
            return
        require("ens" not in self.done and not any((self.keys / "ens").iterdir()), "host_setup_ens_member_changed")
        if held is None:
            require(not os.path.lexists(self.state / "phone"), "host_setup_ens_phone_changed")
            self.save("member_input", {})  # Reserve exactly one creation, even if the reply is lost.
        else:
            selection["proposal"] = pinned(held["proposal"])
        try:
            proposal = self.node("web2-host-compose-cli.ts", "--action", "member-proposal",
                                 "--request", self.request("ens", request), installed=True)
        except Stop as stop:
            # Only these local checks are known to precede phone creation. An
            # interrupted command, or an absent file alone, proves nothing.
            invalid = ("ens_mirror_name_invalid", "host_setup_ens_name_invalid", "ens_mirror_config_invalid")
            if held is None and stop.report.get("reason", str(stop)) in invalid:
                del self.done["member_input"]
                self.write(self.root / "steps.json", json.dumps(self.done))
            raise
        selection["proposal"] = pinned(proposal["pin"])
        self.save("member_input", {"proposal": selection["proposal"]})
        review = closed(json.loads(self.names_page([], member=proposal["member"])), ("status", "digest", "origins"))
        require(review["status"] == "done", "host_setup_ens_member_required")
        selection["digest"] = pinned(review["digest"])
        self.save("member_input", {"approved": selection["digest"]})
        self.node("web2-host-compose-cli.ts", "--action", "issue-member",
                  "--request", self.request("ens", {**request, "selection": {**selection, "origins": review["origins"]}}), installed=True)

    def chosen_names(self, path, offer):
        """The service account wrote this file, so check each name again."""
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        except OSError:
            raise Stop("names_file_unreadable")
        with open(fd, "rb") as f:
            require(stat.S_ISREG(os.fstat(fd).st_mode), "names_file_unreadable")
            data = f.read(4097)
        try:
            row = json.loads(data) if len(data) <= 4096 else None
        except ValueError:
            row = None
        closed(row, ("schema", "hostname", "hns", "ens"))
        require(row["schema"] == "pirate.web2-host-names-choice/1" and row["hostname"] == self.c["hostname"]
                and all(row[kind] is None or kind in offer for kind in ("hns", "ens")), "names_file_invalid")
        require(row["hns"] is None or hns_name(row["hns"], self.c["hostname"]), "names_file_invalid")
        require(row["ens"] is None or ens_name(row["ens"]), "names_file_invalid")
        require(not self.fresh_primary() or row["ens"] != self.c["hostname"], "names_file_invalid")
        return {"hns": row["hns"], "ens": row["ens"]}

    def check_names(self):
        names = self.done.get("names", {})
        # A lookup can fail or find a pointer after approval. Allow a resolver
        # or key for that exact name. ens() checks the member and any admission.
        if names.get("ens") and {"ensName", "ensMirrorAdmissionFile"} & self.c.keys():
            require(self.fresh_primary() and "member" in self.done and {"ensKey", "ensRpcUrl"} & self.c.keys()
                    and self.c.get("ensName") == names["ens"] and "ensMirrorAdmissionFile" not in self.c, "names_chosen_twice")
        require(not (names.get("hns") and {"hnsHostname", "hostnameMode"} & self.c.keys()), "names_chosen_twice")
        # As for a name in the choices file: the release gives Caddy no capability.
        # A return can get a name in the choices file after `clear` looked at the ports.
        named = "hostnameMode" in self.c or names.get("hns") or self.brought("hns") or "returning" in self.c and "hnsHostname" in self.c
        require("prepare" in self.done or not named or not self.h.low_ports_restricted(), "hns_unprivileged_ports_required")
