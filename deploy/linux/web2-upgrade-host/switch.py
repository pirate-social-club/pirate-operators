"""The part of an upgrade with downtime."""
from base import Stop, require, same, say

PRIOR = ("priorActive", "priorAgentActive", "priorEnabled", "priorContainerRunning", "priorDown", "priorLiveDown", "giveUpLive", "giveUpLiveNonce")


def check_primary(h, forward):
    """Reopen the installed pair on either side of the switch. A completed
    generation number alone cannot identify the site that will start."""
    saved = h.facts or {}
    if "hostnameMode" not in saved:
        return
    current = h.helper("facts", current=saved["service"])
    generation = saved["nextGeneration" if forward else "generation"]
    root = h.done["place"]["root"] if forward else saved["priorRoot"]
    expected = {key: saved[key] for key in ("installationId", "communityId", "origin", "hostnameMode", "serverIpv4", "primaryPlacement")}
    names = dict(saved["names"])
    if forward and (h.done["candidate"].get("names") or {}).get("ens"):
        names["ens"] = True
    expected.update(writer=saved.get("writer"), generation=generation, priorRoot=root, names=names,
                    primaryAddress=saved.get("primaryAddress"), primaryCertificate=saved.get("primaryCertificate"))
    require(isinstance(current, dict) and all(same(current.get(key), value) for key, value in expected.items()),
            "installed_site_changed", 5)


class Switch:
    """The part with downtime. Every effect is a call on `h`, so the offline
    model in test/fixtures/web2-upgrade-host-model.py can cut it at any point.

    Rule: neither unit file changes unless BOTH units are disabled on disk. A
    reboot then starts neither, whatever the files say and whatever phase the
    upgrade journal has, including `starting_predecessor`. Both are enabled
    again only when both files belong to the generation in the boot record.

    A unit of our own repeats the command at boot. It is there from just before
    the stop until the end, so a power cut needs nobody."""

    def __init__(self, h, plan, begins=lambda: None):
        """`begins` is called when nothing may stop this any more."""
        self.h, self.p, self.begins = h, plan, begins
        self.web, self.agent = plan["web"], plan["agent"]
        self.down, self.armed, self.prior, self.prior_saved = False, False, None, None

    def run(self):
        """Exit 1 promises that the old site still runs. Once this or an earlier
        run has stopped it, every failure is 5 and names the saved stage."""
        try:
            return self.advance()
        except Stop as stop:
            failure = stop
        except (OSError, ValueError, KeyError) as error:
            failure = Stop("unexpected_error", kind=type(error).__name__)
        if failure.reason in ("upgrade_superseded", "upgrade_generation_outdated"):
            raise failure
        stage = self.h.stage()
        if failure.status == 1:
            if self.down or self.h.done.get("stopped") or stage not in ("ready", "rolled_back"):
                failure.status = 5
            elif not self.units_as_before():
                if self.prior_saved is not None and stage == "ready":
                    try:
                        self.h.done.update(self.prior_saved)
                        self.h.save("stopped", True)
                    except (Stop, OSError, ValueError, KeyError):
                        pass
                failure.status = 5
        if failure.status == 1 and isinstance(self.h.done.get("candidate"), dict) and "giveUpLive" in self.h.done["candidate"] and hasattr(self.h, "drop"):
            self.h.drop("candidate")
            self.h.save("attempt", self.h.attempt())
        if failure.status == 1 and (self.armed or stage != "ready" or self.h.done.get("stopped") or getattr(self.h, "continuing", False)):
            self.h.disarm()  # Only our own boot unit, never a prior forward release's.
        failure.facts.setdefault("stage", stage)
        if stage in ("held", "undo", "back") and self.h.done.get("refused"):
            failure.facts.setdefault("refused", self.h.done["refused"])
        raise failure

    def advance(self):
        stage = self.h.stage()
        if stage in ("done", "rolled_back", "superseded"):
            self.h.require_current_generation(exact=(stage == "done"))
            self.h.disarm()
            return stage
        self.h.check_docker()  # Neither release can start with another client.
        if stage != "ready" or self.h.done.get("stopped"):
            self.begins()  # An earlier run has stopped the site.
            self.armed = True
        if stage == "ready":
            self.check_approval()
            self.begins()
            self.armed = True
            self.h.arm()
            self.h.retire_superseded()
            self.hold()
            stage = self.mark("held")
        if stage == "held":
            stage = self.mark(self.upgrade())
        if stage == "undo":
            stage = self.mark(self.go_back())
        if stage in ("forward", "back"):
            side = "new" if stage == "forward" else "old"
            if side == "new":
                self.h.require_current_generation(exact=True)
            # A killed upgrade tool leaves its lock, and no service starts over it.
            require(self.h.tool("release-control"), "upgrade_lock_not_released", 5,
                    next="The upgrade tool may still be running. Repeat the command. Nothing is lost.")
            prior_down = side == "old" and bool(self.h.done.get("priorDown"))
            prior_unit_down = side == "old" and not self.h.done.get("priorActive", True)
            if prior_down:
                state, prior = self.h.status(), self.h.facts["nextGeneration"] - 1
                require(state["state"] == "idle" and state.get("journalPhase") is None
                        and state.get("activeGeneration") in (None, prior)
                        and self.h.completed_generation(self.h.facts.get("bindingDirectory")) == (prior if prior > 1 else None),
                        "old_state_not_restored", 5, next="The return to the earlier version did not finish. Repeat the command.")
            check_primary(self.h, side == "new")
            self.settle(side, allow_down=prior_unit_down)
            if side == "old" and not prior_down:
                require(self.h.site_answers(), "old_site_does_not_answer", 5,
                        next="The old version is started but does not answer yet. Repeat the command. Nothing is lost.")
            stage = self.mark("done" if side == "new" else "rolled_back")
        self.h.disarm()
        return stage

    def clear_down(self, *, clear_prior=True, clear_live=True):
        """Clear saved outage flags in one atomic write so an interruption cannot
        leave priorLiveDown=True after a healthy answer."""
        updates = {}
        if clear_prior and self.h.done.get("priorDown"):
            updates["priorDown"] = False
        if clear_live and self.h.done.get("priorLiveDown"):
            updates["priorLiveDown"] = False
        if not updates:
            return
        if hasattr(self.h, "save_many"):
            self.h.save_many(updates)
            return
        items = list(updates.items())
        last_key, last_val = items[-1]
        prior = {k: self.h.done[k] for k, _ in items[:-1] if k in self.h.done}
        for k, v in items[:-1]:
            self.h.done[k] = v
        try:
            self.h.save(last_key, last_val)
        except BaseException:
            for k, _ in items[:-1]:
                if k in prior:
                    self.h.done[k] = prior[k]
                else:
                    self.h.done.pop(k, None)
            raise

    def recheck_active_on_resume(self):
        """On continuation after stopped=True was saved, recheck every active
        service before trusting saved down-site flags or terminating anything."""
        if not self.h.done.get("stopped"):
            return
        if self.h.done.get("priorContainerRunning") is False and self.h.drawing_container_running():
            self.h.save("priorContainerRunning", True)
        if self.h.done.get("priorAgentActive") is False and self.h.active(self.agent):
            self.h.save("priorAgentActive", True)
        web_active = self.h.active(self.web)
        if web_active and self.h.done.get("priorActive") is False:
            self.h.save("priorActive", True)
        live_exception = bool(self.h.done.get("priorLiveDown") or self.h.done.get("giveUpLive"))
        if live_exception:
            probe = self.h.live_probe()
            if probe == "up":
                self.clear_down()
            elif probe == "unclear":
                self.clear_down(clear_prior=False)
            elif web_active:
                status = self.h.site_down_live(ignore_stopped=True)
                if status == "up":
                    self.clear_down()
                elif status != "down":
                    self.clear_down(clear_prior=False)
        elif web_active or self.h.done.get("priorDown"):
            if self.h.site_up():
                self.clear_down()

    def check_switch_live(self):
        self.h.live_approval_required = True
        try:
            self.h.check_live()
        finally:
            self.h.live_approval_required = False

    def check_approval(self):
        """A long time can pass between the preparation and this moment, and the
        upgrade tool never reads the last moment to begin."""
        try:
            self.recheck_active_on_resume()
            require(self.h.owner_approved(), "owner_approval_needed_again")
            require(not self.h.approval_expired(), "last_moment_to_begin_passed")
            self.h.check_takeover_current()
            self.h.verify_owner()
            self.h.check_writer()
            self.h.check_space()  # First, because the next ones copy the database.
            self.h.check_rewards()
            self.h.check_space()
            self.check_switch_live()  # Last, because a live can begin at any moment.
        except Stop:
            if self.h.done.get("stopped"):
                self.reopen()  # An earlier run was cut while it stopped the site.
            raise

    def mark(self, stage):
        self.h.save_stage(stage)
        return stage

    def hold(self):
        for unit in (self.web, self.agent):
            require(self.h.read_unit(unit) == self.p["old"][unit], "installed_unit_changed", unit=unit)
        if not self.h.done.get("stopped"):
            active = self.h.active(self.web)
            agent_active = self.h.active(self.agent)
            enabled = {unit: self.h.enabled(unit) for unit in (self.agent, self.web)}
            container_running = self.h.drawing_container_running()
            live_needed = bool(getattr(self.h, "live_needed_down", False) or getattr(self.h, "give_up_live", None))
            if live_needed:
                probe = self.h.live_probe()
                if probe == "unclear":
                    raise Stop("live_work_site_state_unclear",
                               **({"liveId": self.h.give_up_live} if getattr(self.h, "give_up_live", None) else {}),
                               next="The site's state could not be confirmed as down (it answered with an error, a certificate problem, or timed out). Nothing was stopped or changed.")
                down = not active or probe != "up"
                live_down = bool(getattr(self.h, "live_down_confirmed", False)) and probe == "down"
            else:
                down = not active or not self.h.site_up()
                live_down = False
            require(down or self.h.done.get("privateBoot") != [], "private_live_playback_unavailable",
                    next="The site was down and answers again, so its private Live must be checked too. The site was not stopped. Repeat the command.")
            if live_needed and not live_down:
                if getattr(self.h, "give_up_live", None):
                    raise Stop("give_up_live_requires_down_site", liveId=self.h.give_up_live,
                               next="The site was down and answers again, so --give-up-live cannot be used. End the Live on the running site and repeat without --give-up-live.")
                raise Stop("live_work_unfinished",
                           next="The site was down and answers again, so its Live must be checked on the running site. The site was not stopped. Repeat the command.")
            if not active or down or "priorActive" in self.h.done:
                self.h.save("priorActive", active)
            if not agent_active or "priorAgentActive" in self.h.done:
                self.h.save("priorAgentActive", agent_active)
            if not all(enabled.values()) or "priorEnabled" in self.h.done:
                self.h.save("priorEnabled", enabled)
            if not container_running or not active or down or "priorContainerRunning" in self.h.done:
                self.h.save("priorContainerRunning", container_running)
            if down or self.h.done.get("priorDown"):
                self.h.save("priorDown", down)
            if live_down or self.h.done.get("priorLiveDown"):
                self.h.save("priorLiveDown", live_down)
            if live_down and getattr(self.h, "give_up_live", None):
                candidate_live = (self.h.done.get("candidate") or {}).get("giveUpLive")
                require(isinstance(candidate_live, dict) and candidate_live.get("id") == self.h.give_up_live
                        and isinstance(candidate_live.get("approvalNonce"), str), "owner_approval_needed_again")
                self.h.save("giveUpLive", self.h.give_up_live)
                self.h.save("giveUpLiveNonce", candidate_live["approvalNonce"])
            self.h.save("stopped", True)
        self.down = True
        container_returned = self.h.done.get("priorContainerRunning") is False and self.h.drawing_container_running()
        if container_returned:
            self.h.save("priorContainerRunning", True)
            try:
                self.h.check_rewards()
            except (Stop, OSError, ValueError, KeyError):
                if self.h.done.get("priorAgentActive") is False and self.h.active(self.agent):
                    self.h.save("priorAgentActive", True)
                if self.h.done.get("priorActive") is False and self.h.active(self.web):
                    self.h.save("priorActive", True)
                self.reopen()
                raise
        if self.h.done.get("priorAgentActive") is False and self.h.active(self.agent):
            self.h.save("priorAgentActive", True)
        web_active = self.h.active(self.web)
        if web_active and self.h.done.get("priorActive") is False:
            self.h.save("priorActive", True)
        live_exception = bool(self.h.done.get("priorLiveDown") or self.h.done.get("giveUpLive") or getattr(self.h, "live_needed_down", False))
        if live_exception:
            probe = self.h.live_probe()
            if probe != "down":
                give_up = self.h.done.get("giveUpLive")
                self.clear_down(clear_prior=(probe == "up"))
                self.reopen()
                if probe == "unclear":
                    raise Stop("live_work_site_state_unclear", **({"liveId": give_up} if give_up else {}),
                               next="The site's state could not be confirmed as down (it answered with an error, a certificate problem, or timed out). Nothing was stopped or changed.")
                if self.h.done.get("privateBoot") == []:
                    raise Stop("private_live_playback_unavailable",
                               next="The site was down and answers again, so its private Live must be checked too. The site was not stopped. Repeat the command.")
                if give_up:
                    raise Stop("give_up_live_requires_down_site", liveId=give_up,
                               next="The site was down and answers again, so --give-up-live cannot be used. End the Live on the running site and repeat without --give-up-live.")
                raise Stop("live_work_unfinished",
                           next="The site was down and answers again, so its Live must be checked on the running site. The site was not stopped. Repeat the command.")
        elif (web_active or self.h.done.get("priorDown") or self.h.done.get("privateBoot") == []) and self.h.site_up():
            self.clear_down()
            if self.h.done.get("privateBoot") == []:
                self.reopen()
                raise Stop("private_live_playback_unavailable",
                           next="The site was down and answers again, so its private Live must be checked too. The site was not stopped. Repeat the command.")
        if self.h.approval_expired():
            self.reopen()
            raise Stop("last_moment_to_begin_passed",
                       next="The approval expired before the site was stopped. Nothing was changed. Repeat the command to ask the owner again.")
        if web_active:
            self.h.terminate(self.web)
        self.prior = self.expected_units()
        left = self.h.leftovers()
        if left:
            # The old service reclaims its own stale lock. The upgrade does not.
            self.reopen(found=left)
            raise Stop("old_service_did_not_release", found=left)
        try:
            self.check_switch_live()  # Nobody can begin one any more. One that just did can still go on.
        except (Stop, OSError, ValueError, KeyError):  # No answer is a refusal too.
            self.reopen()
            raise
        self.disable()

    def was_active(self, unit):
        return bool(self.h.done.get("priorActive" if unit == self.web else "priorAgentActive", True))

    def was_enabled(self, unit):
        saved = self.h.done.get("priorEnabled")
        return True if not isinstance(saved, dict) else bool(saved.get(unit, True))

    def expected_units(self):
        return {unit: (self.was_enabled(unit), self.was_active(unit)) for unit in (self.agent, self.web)}

    def units_as_before(self):
        if self.prior is None:
            return True
        try:
            web_enabled, want_web = self.prior[self.web]
            agent_enabled, want_agent = self.prior[self.agent]
            if bool(self.h.enabled(self.web)) != web_enabled or bool(self.h.enabled(self.agent)) != agent_enabled:
                return False
            web_active = self.h.settled_active(self.web)
            if web_active is None or web_active != want_web:
                return False
            agent_active = self.h.settled_active(self.agent)
            if agent_active is None:
                return False
            # Starting web pulls in agent through Wants=; allow that without stopping agent.
            return agent_active == want_agent or (not want_agent and web_active)
        except (Stop, OSError, ValueError, KeyError):
            return False

    def reopen(self, **facts):
        """The old site again. Nothing of it has changed."""
        self.down = True
        self.prior = self.expected_units()
        check_primary(self.h, False)
        enabled = [unit for unit, (want_enabled, _) in self.prior.items() if want_enabled]
        for unit in enabled:
            self.h.systemctl("enable", unit)
        if enabled:
            self.h.sync_enablement()
        for unit in enabled:
            require(self.h.enabled(unit), "unit_not_enabled", 5, unit=unit, **facts)
        for unit, (_, want_active) in self.prior.items():
            state = self.h.settled_active(unit)
            require(state is not None, "unit_not_settled", 5, unit=unit, **facts)
            if want_active and not state:
                self.h.systemctl("reset-failed", unit)
                self.h.systemctl("start", unit)
                require(self.h.settled_active(unit) is True, "unit_not_running", 5, unit=unit, **facts)
        require(self.units_as_before(), "units_not_restored", 5, **facts)
        if not self.h.done.get("priorDown"):
            require(self.h.site_answers(), "old_site_does_not_answer", 5,
                    next="The old version is started but does not answer yet. Repeat the command. Nothing is lost.", **facts)
            require(self.units_as_before(), "units_not_restored", 5, **facts)
        saved = {key: self.h.done[key] for key in PRIOR if key in self.h.done}
        was_stopped = self.h.done.get("stopped")
        for key in PRIOR:
            self.h.done.pop(key, None)
        try:
            self.h.save("stopped", False)
        except (Stop, OSError, ValueError, KeyError):
            self.h.done.update(saved)
            if was_stopped is not None:
                self.h.done["stopped"] = was_stopped
            raise
        self.prior_saved = saved
        self.down = False

    def disable(self):
        # The web unit wants the agent, so it goes first and returns last.
        for unit in (self.web, self.agent):
            self.h.systemctl("disable", unit)
        self.h.sync_enablement()
        self.require_disabled()

    def require_disabled(self):
        require(not any(self.h.enabled(u) for u in (self.web, self.agent)), "units_not_held")

    def replace(self, unit, side):
        """Only while held and stopped. systemd may still hold the old text, so
        nothing starts before a reload and a check that none is pending."""
        data = self.p[side][unit]
        if self.h.read_unit(unit) != data:
            self.require_disabled()
            self.h.terminate(unit)
            if unit == self.agent:
                self.agent_released()
            self.h.write_unit(unit, data)

    def agent_released(self):
        """An agent that was killed leaves its lock. Its own next start takes over
        that lock, so let the same agent start and stop cleanly once. If it cannot
        start any more, the other agent takes over the lock of a dead one too, unless
        its release is from before 22 December 2026 (4c872183)."""
        if self.h.agent_leftovers():
            try:
                self.h.systemctl("start", self.agent)
            except Stop as failure:
                say(status="agent_left_its_lock", reason=failure.reason)
            self.h.terminate(self.agent)

    def start(self, unit, side):
        self.h.systemctl("daemon-reload")
        require(self.h.read_unit(unit) == self.p[side][unit] and not self.h.reload_needed(unit), "unit_not_loaded", unit=unit)
        self.h.systemctl("start", unit)
        require(self.h.active(unit), "unit_not_running", 5, unit=unit)

    def upgrade(self):
        """`forward`, `back` or `undo`. A new version that fails twice goes back.
        Nobody has reached it, because the site opens only in `settle`."""
        # The tool asks for a recent safe block once more, and may wait for it.
        live_down = bool(self.h.done.get("priorLiveDown"))
        give_up = self.h.done.get("giveUpLive") if live_down else None
        give_up_nonce = self.h.done.get("giveUpLiveNonce") if give_up else None
        if give_up:
            require(isinstance(give_up_nonce, str) and bool(give_up_nonce), "owner_approval_needed_again")
        wait = ("--wait-for-chain-until", str(self.h.done["candidate"]["restartDeadlineAt"]), "--start-stopped-predecessor",
                *(("--allow-drawing-interruption",) if self.h.done.get("priorContainerRunning") is False else ()),
                *(("--site-down-live",) if live_down else ()),
                *(("--give-up-live", give_up, "--give-up-live-nonce", give_up_nonce) if give_up else ()))
        for _attempt in (1, 2):
            state = self.h.status()
            if state["state"] in ("rolling_back", "restoring"):
                return "undo"
            if state["state"] == "idle" and self.h.approval_expired():
                say(status="last_moment_to_begin_passed")
                return "back"  # Nothing has been upgraded, so the old site can return.
            # The tool removes the journal of a complete upgrade before it needs an agent.
            if state["state"] == "completed" and self.h.tool("upgrade", *wait):
                return "forward"
            try:
                self.replace(self.agent, "new")
                if not self.h.active(self.agent):
                    self.start(self.agent, "new")
            except Stop as failure:
                # Broken, or its signed time has passed. The way back needs no agent.
                say(status="new_key_agent_does_not_start", reason=failure.reason)
                self.h.terminate(self.agent)
                continue
            if self.h.tool("upgrade", *wait):
                return "forward"
            state = self.h.status()
            if state["state"] == "idle":
                return "back"  # No journal, so the old container was not touched.
            if state["state"] != "completed" and state["journalPhase"] != "starting":
                return "undo"
            # The reply was lost, or the new version did not answer yet.
        state = self.h.status()
        if state["state"] == "idle":
            return "back"
        if state["state"] == "completed":
            self.require_cleaned(state)
            return "forward"
        return "undo"

    def require_cleaned(self, state):
        """The journal goes last. While it is there the service refuses to start and
        the new version holds its work, so only `upgrade` again can end this. The
        saved stage stays one that a repeat and the boot unit continue."""
        require(state.get("journalPhase") is None, "upgrade_cleanup_unfinished", 5,
                next="The upgrade is complete, but its journal is still there. Repeat the command. Both services stay stopped until then.")

    def go_back(self):
        """The tool decides whether it can still go back. Never force it. Before the
        new version was started that is a rollback, and after it the backup of this
        upgrade is restored. `undo` is saved first, so a repeat goes on with it.
        The site was closed all the time, so jobs in the queue are the old version's
        own and no reason to stay down."""
        for _attempt in (1, 2):
            found = self.h.status()
            state, phase = found["state"], found.get("journalPhase")
            if state == "completed":
                require(found.get("activeGeneration") == self.h.facts["nextGeneration"] and found.get("forwardOnlyBoundaryCrossed") is True,
                        "completed_state_unclear", 5)
                if phase is not None:
                    self.mark("held")
                self.require_cleaned(found)
                return "forward"  # A person has finished the upgrade with the tool itself.
            if state == "idle":
                return "back"
            if state == "restoring":
                # Only a restore that already began may miss the unused new container.
                self.h.tool("restore-backup", "--successor-never-opened", "--allow-absent-pre-swap-successor")
            else:
                self.h.tool(*(("restore-backup", "--successor-never-opened") if phase == "starting" else ("rollback",)))
        found = self.h.status()
        if found["state"] == "idle":
            return "back"
        if found["state"] == "in_progress" and found.get("journalPhase") == "starting":
            self.mark("held")  # Nothing was restored, so a repeat may try the new version again.
        raise Stop("going_back_incomplete", 5, journalPhase=found.get("journalPhase"), next="Repeat the command. Both services stay stopped until then.")

    def settle(self, side, allow_down=False):
        if not self.matches(side):
            self.disable()
            self.replace(self.agent, side)
            self.replace(self.web, side)
        self.h.systemctl("daemon-reload")
        for unit in (self.agent, self.web):
            require(self.h.read_unit(unit) == self.p[side][unit] and not self.h.reload_needed(unit), "unit_not_loaded", 5, unit=unit)
        # Agent first: alone it serves nobody, and it matches the boot record. The
        # web unit follows only when the new agent has been accepted.
        self.enable(self.agent)
        if side == "new":
            try:
                self.h.verify_agent()
            except Exception:  # An unreadable answer is a refusal too.
                self.h.systemctl("disable", self.web)
                self.h.sync_enablement()
                raise
        self.enable(self.web)
        for unit in (self.agent, self.web):
            if not self.h.active(unit):
                try:
                    self.start(unit, side)
                except Stop:
                    if not allow_down:
                        raise

    def enable(self, unit):
        self.h.systemctl("enable", unit)
        self.h.sync_enablement()

    def matches(self, side):
        return all(self.h.read_unit(u) == self.p[side][u] for u in (self.web, self.agent))
