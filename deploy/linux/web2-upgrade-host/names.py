"""The names that this upgrade adds, chosen by the owner on a page of the new
release before anything is prepared to sign. Nothing here changes the site."""
import json
import re
from urllib.parse import urlsplit

from base import KEYS, Stop, digest, require, same, say

LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
OPEN = 14 * 86400  # Seconds. The page renews an unused link by itself.


def hns_name(name, hostname):
    """As web2-host-setup/choices.py."""
    return bool(type(name) is str and name != hostname and re.fullmatch(rf"{LABEL}\.(?!0x[0-9a-f]*\Z)(?=[0-9-]*[a-z]){LABEL}", name)
                and not name.endswith(".localhost") and all(part[2:4] != "--" for part in name.split(".")))


def ens_name(name):
    return bool(type(name) is str and len(name) <= 253 and re.fullmatch(rf"(?:{LABEL}\.)+eth", name))


class Names:
    def hostname(self):
        return urlsplit(self.h.facts["origin"]).hostname

    def names(self, ask):
        """None in the record means that the owner was asked and has not finished.
        So a repeat opens the page again, with or without --names."""
        h = self.h
        pending = h.done.get("names", {})
        primary = "hostnameMode" in h.facts
        candidate = h.done.get("candidate", {})
        chosen, value = candidate.get("names", {}), candidate.get("value", {})
        adding = bool(chosen.get("ens")) or "ensMirrorAdmission" in value
        replacing = chosen.get("page") == "replace" or (value.get("ensPageChange") or {}).get("action") == "replace"

        def refuse(dependent, message):
            # A rejected edit may sit beside an already approved ordinary plan.
            # Only the attempt that actually uses this selection must go.
            if dependent:
                h.drop("candidate")
            if dependent or pending is None or pending:
                h.save("names", {})
            raise Stop("web2_upgrade_ens_member_approval_required", next=message)

        if primary and (pending is None or pending.get("ens") or adding
                        or (ask in (True, "--names") and not h.facts["names"]["ens"])):
            refuse(adding, "This upgrade cannot add ENS to a Handshake primary. Use the repeat command to keep the current addresses.")

        if primary and ask in (True, "--names"):
            raise Stop("names_already_installed", next="The site has both names. Repeat without --names.")

        # Check before changing the selection, including on a cache hit where
        # step("candidate") would skip named() altogether.
        if ask in ("--update-ens-page", "--previous-ens-page"):
            require(h.facts["names"]["ens"], "ens_name_missing")
            page = "replace" if ask == "--update-ens-page" else "previous"
            self.ens_choice = choice = h.helper("ens-page", current=h.facts["service"])
            if page == "previous":
                require(choice.get("previous"), "ens_previous_page_missing")
            else:
                if choice.get("listener") is not True:
                    refuse(replacing, "Repeat without --update-ens-page to keep the member page. A new page needs a new signed selection.")
                require(not choice.get("waiting"), "web2_upgrade_ens_page_changed",
                        next="Publish the waiting page or use --previous-ens-page to review keeping the published page.")
                require(not choice["full"], "web2_upgrade_ens_mirrors_full",
                        next="All 16 mirror slots are in use. Repeat without --update-ens-page to keep renewing the current page, "
                             "or use --previous-ens-page to review a listed previous page if available.")
            h.save("names", {"page": page})
        elif not ask and ((pending or {}).get("page") or (primary and replacing)):
            # Omitting a page flag cancels it. Clear the saved proposal even
            # if a later read of the publication journal fails.
            if primary and replacing:
                h.drop("candidate")
            h.save("names", {})
            if primary and h.facts["names"]["ens"] and (replacing or pending.get("page") == "replace"):
                if h.helper("ens-page", current=h.facts["service"]).get("listener") is not True:
                    raise Stop("web2_upgrade_ens_member_approval_required", next="Repeat to keep the current member page.")
        elif ask:
            h.save("names", None)
        if "names" in h.done and h.done["names"] is None:
            h.save("names", self.ask_names())
        names = {kind: name for kind, name in (h.done.get("names") or {}).items() if name}
        for kind in names:
            if kind == "page":
                require(h.facts["names"]["ens"] and names[kind] in ("replace", "previous"), "ens_page_choice_invalid")
                continue
            require(not h.facts["names"][kind], "name_already_installed", kind=kind, next="Repeat with --names and leave that name out.")
        require("hns" not in names or not h.low_ports_restricted(), "hns_unprivileged_ports_required",
                next="Open the low ports as the server guide describes, then repeat the command. The names are kept.")
        if "candidate" in h.done and not same(h.done["candidate"].get("names", {}), names):
            h.drop("candidate")
            h.save("attempt", h.attempt())
        return names

    def ask_names(self):
        h, offer = self.h, [kind for kind in ("hns", "ens") if not self.h.facts["names"][kind]]
        if not offer:
            h.done.pop("names")  # A repeat goes on without the page.
            h.save("attempt", h.attempt())
            raise Stop("names_already_installed", next="The site has both names. Repeat without --names.")
        folder, redirects, config = self.w / "names", KEYS / h.id / "redirects", self.w / "config/names.json"
        for path in (folder, redirects):
            h.folder(path)
        access, (front, inner), ssh = folder / "owner-access.txt", self.ports(), self.ssh()
        h.as_service(["forget", access])  # A killed page leaves its link, which is dead.
        h.put(config, json.dumps({
            "schema": "pirate.web2-host-names/1", "installationId": h.id, "hostname": self.hostname(), "serverIpv4": h.facts["serverIpv4"],
            "offer": offer, "portsClosed": h.low_ports_restricted(), "upgrade": True, "directory": str(folder), "redirects": str(redirects),
            "dist": h.done["place"]["root"] + "/wizard", "frontPort": front, "innerPort": inner, **({"ssh": ssh} if ssh else {})}))
        say(status="names_page_opening", readThisFile=str(access),
            next="The file holds the link for the owner and exists once the page is open. This command waits until the owner has finished.")
        waiting = Stop("awaiting_names", 3, readThisFile=str(access))
        try:
            with h.updates.on(h.hold_updates):
                done = h.release_tool("web2-host-names-cli.ts", "--action", "serve", "--request", config, check=False, seconds=OPEN)
        except KeyboardInterrupt:
            raise waiting from None
        if done.returncode == 2:  # Closed before the owner finished.
            raise waiting
        code = re.search(rb'"error":"([a-z][a-z0-9_]{2,96})"', done.stderr)
        require(done.returncode == 0, "names_page_refused", code=code[1].decode() if code else None)
        chosen = self.chosen(folder / "names.json", offer)
        say(status="names_saved", **chosen)
        return chosen

    def chosen(self, path, offer):
        """The service account wrote this file, so check each name again."""
        try:
            row = json.loads(self.h.get(path))
        except ValueError:
            row = None
        require(type(row) is dict and row.keys() == {"schema", "hostname", "hns", "ens"} and row["schema"] == "pirate.web2-host-names-choice/1"
                and row["hostname"] == self.hostname() and all(row[kind] is None or kind in offer for kind in ("hns", "ens"))
                and (row["hns"] is None or hns_name(row["hns"], self.hostname())) and (row["ens"] is None or ens_name(row["ens"])),
                "names_file_invalid")
        return {"hns": row["hns"], "ens": row["ens"]}

    def compose(self, action, **request):
        config = self.w / "config" / (action + ".json")
        self.h.put(config, json.dumps(request))
        return json.loads(self.h.release_tool("web2-host-compose-cli.ts", "--action", action, "--request", config).stdout)

    def named(self, names):
        """What the new policy needs for them: the certificate that the owner's
        records name, and this release's page for the ENS name."""
        h, value = self.h, {}
        if "hns" in names:
            value["hnsRedirect"] = self.compose("redirect", redirects=str(KEYS / h.id / "redirects"), hnsHostname=names["hns"],
                                                serverIpv4=h.facts["serverIpv4"])["tls"]
        page = names.get("page")
        if page:
            choice = self.ens_choice
            if page == "previous":
                return {"ensPageChange": {"action": page, "file": choice["previous"]["file"], "sha256": choice["previous"]["sha256"]}}
        elif "ens" in names:
            require("hostnameMode" not in h.facts, "web2_upgrade_ens_member_approval_required",
                    next="This upgrade cannot add ENS to a Handshake primary. Repeat without --names.")
        if "ens" in names or page:
            name = choice["ensName"] if page else names["ens"]
            key = {"ensKey": choice["ensKey"], "ensRpcUrl": choice["ensRpcUrl"]} if page else {}
            folder = KEYS / h.id / "ens"
            h.folder(folder)
            made = self.compose("ens", installationId=h.id, hostname=self.hostname(), ensName=name, communityId=h.facts["communityId"], **key,
                                release=h.done["place"]["root"], bootstrap=str(self.w / "inbox/bootstrap-body.json"),
                                issuerDir=str(KEYS / h.id / "issuer"), directory=str(folder))
            if page:
                require(made["state"] == "ready" and made["content"] == "ipns", "ens_published_key_changed")
                file = made["admissionFile"]
                return {"ensPageChange": {"action": page, "file": file, "sha256": digest(h.get(file))}}
            require(made["state"] != "rpc_unavailable", "ens_name_unread", ensName=names["ens"],
                    next="Ethereum did not answer. Repeat the command, or add --names to leave the name out.")
            require(made["state"] == "ready", "ens_name_in_use", ensName=names["ens"],
                    next="This name already shows other content. Clear its Content record in the ENS app, or repeat with --names and use another name.")
            value["ensMirrorAdmission"] = {"file": made["admissionFile"], "sha256": digest(h.get(made["admissionFile"]))}
        return value
