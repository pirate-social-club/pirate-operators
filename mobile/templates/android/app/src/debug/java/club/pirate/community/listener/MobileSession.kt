package club.pirate.community.listener

import android.content.Context
import android.os.Handler
import android.os.Looper
import java.io.IOException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

internal data class AccountState(
    val busy: Boolean = false,
    val waiting: Boolean = false,
    val member: Member? = null,
    val retry: Boolean = false,
    val message: String? = null
)

// One owner per process, shared by the launcher and the callback activity. All key, file
// and network operations run in order. A restart can only see an encrypted pending or grant record.
internal class MobileSession private constructor(context: Context, private val pin: Community) {
    private val appContext = context.applicationContext
    private val vault = MobileVault(appContext, pin)
    private val studyBookmarks = MobileStudyStore(appContext, pin)
    private val api = MobileApi(pin, vault)
    private val worker = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val state = MutableStateFlow(AccountState(busy = true))
    val status = state.asStateFlow()
    private var pending: Pending? = null
    private var timer: Runnable? = null
    private var grant: Grant? = null
    private var tokens: Tokens? = null

    init {
        purgeMobileStudyAudioCache(appContext)
        submit {
            val record = vault.restore() ?: return@submit publish(AccountState())
            val expires = record.getLong("expires")
            if (expires <= System.currentTimeMillis()) return@submit clear("Session expired. Sign in again.")
            if (record.has("state")) {
                waitForBrowser(Pending(record.getString("state"), record.getString("verifier"), expires))
            } else {
                grant = Grant(record.getString("refresh"), expires,
                    if (record.has("identityHash")) record.getString("identityHash") else null)
                read()
            }
        }
    }

    private fun submit(done: (() -> Unit)? = null, action: () -> Unit) {
        worker.execute {
            try {
                action()
            } catch (_: MobileAccountBlocked) {
                val current = grant
                if (current != null) {
                    runCatching {
                        vault.consume()
                        api.logout(current)
                    }
                }
                clear("Your account is restricted. You can still listen.", wipeStudy = true)
            } catch (_: InvalidGrant) {
                clear("Session ended. Sign in again.", wipeStudy = false)
            } catch (_: IOException) {
                if (grant == null) clear("Couldn’t connect. Sign in again.")
                else publish(AccountState(retry = true, message = "Couldn’t verify this session."))
            } catch (_: Exception) {
                clear("Couldn’t verify this sign-in. Try again.")
            } finally {
                if (done != null) main.post { done() }
            }
        }
    }

    private fun publish(next: AccountState) { state.value = next }

    private fun forgetPending() {
        timer?.let { main.removeCallbacks(it) }
        timer = null
        pending = null
    }

    private fun clear(message: String, wipeStudy: Boolean = false) {
        forgetPending()
        tokens = null
        grant = null
        purgeMobileStudyAudioCache(appContext)
        if (wipeStudy) {
            runCatching { studyBookmarks.clear() }
        }
        val cleared = runCatching { vault.clear() }.isSuccess
        publish(AccountState(message = if (cleared) message else "Couldn’t clear local sign-in data."))
    }

    private fun waitForBrowser(request: Pending) {
        pending = request
        publish(AccountState(waiting = true))
        val timeout = Runnable {
            submit {
                if (pending === request) clear("Sign-in expired.")
            }
        }
        timer = timeout
        main.postDelayed(timeout, (request.expires - System.currentTimeMillis()).coerceIn(0L, 300_000L))
    }

    fun begin(launch: (String) -> Boolean) = submit {
        if (pending != null || grant != null) return@submit
        publish(AccountState(busy = true))
        vault.create()
        val (url, request) = api.start()
        vault.save(request.record())
        waitForBrowser(request)
        main.post {
            if (!launch(url)) submit {
                if (pending === request) clear("Couldn’t open a browser.")
            }
        }
    }

    fun cancel() = submit { if (pending != null) clear("Sign-in cancelled.") }

    fun accept(url: String, complete: (Boolean) -> Unit) {
        var matched = false
        submit(done = { complete(matched) }) {
            val request = pending ?: return@submit
            val prefix = api.callback + "?"
            if (!url.startsWith(prefix) || url.length > 2048) return@submit
            val fields = url.removePrefix(prefix).split('&')
            if (fields.size != 2 || fields.count { it == "state=" + request.state } != 1) return@submit
            val result = fields.single { it != "state=" + request.state }
            if (result != "error=access_denied" && !result.matches(Regex("code=[0-9a-f]{64}"))) return@submit
            matched = true
            if (result == "error=access_denied") return@submit clear("Sign-in cancelled.")
            if (request.expires <= System.currentTimeMillis()) return@submit clear("Sign-in expired.")
            publish(AccountState(busy = true))
            forgetPending()
            vault.consume()
            save(api.redeem(result.substringAfter('='), request))
            read()
        }
    }

    private fun save(next: Tokens): Tokens {
        vault.save(next.grant.record())
        grant = next.grant
        tokens = next
        return next
    }

    private fun rotate(): Tokens {
        val previous = grant ?: throw InvalidGrant()
        if (previous.expires <= System.currentTimeMillis()) throw InvalidGrant()
        grant = null
        tokens = null
        vault.consume()
        return save(api.rotate(previous))
    }

    private fun read() {
        val live = tokens?.takeIf { it.expires > System.currentTimeMillis() }
        val member = if (live == null) api.session(rotate().access) else try {
            api.session(live.access)
        } catch (_: InvalidAccess) {
            api.session(rotate().access)
        }
        val current = requireNotNull(grant)
        val identityHash = digest(member.account + "|" + member.author + "|" + member.wallet)
        if (current.identityHash == null) {
            val bound = Grant(current.refresh, current.expires, identityHash)
            vault.save(bound.record())
            grant = bound
        } else if (identityHash != current.identityHash) {
            runCatching { api.logout(current) }
            runCatching { studyBookmarks.clear() }
            throw InvalidGrant()
        }
        studyBookmarks.bindAccount(member.account)
        publish(AccountState(member = member))
    }

    internal fun studyStore(): MobileStudyStore = studyBookmarks

    internal fun activeMember(): Member? = state.value.member

    internal fun <T> withStudyAuth(
        allowRefreshRetry: Boolean,
        call: (member: Member, accessToken: String, signDpop: (String, String) -> String) -> T,
    ): T {
        val future = CompletableFuture<T>()
        worker.execute {
            try {
                if (!pin.study) throw InvalidGrant()
                val member = state.value.member ?: throw InvalidGrant()
                var live = tokens?.takeIf { it.expires > System.currentTimeMillis() }
                if (live == null) {
                    live = rotate()
                }
                val result = try {
                    call(member, live.access) { method, url -> vault.proof.sign(method, url, live.access) }
                } catch (expired: InvalidAccess) {
                    if (!allowRefreshRetry) {
                        runCatching { rotate() }
                        throw expired
                    }
                    val refreshed = rotate()
                    call(member, refreshed.access) { method, url -> vault.proof.sign(method, url, refreshed.access) }
                }
                future.complete(result)
            } catch (blocked: MobileAccountBlocked) {
                val current = grant
                if (current != null) {
                    runCatching {
                        vault.consume()
                        api.logout(current)
                    }
                }
                clear("Your account is restricted. You can still listen.", wipeStudy = true)
                future.completeExceptionally(blocked)
            } catch (changed: MobileStudyAccountChanged) {
                clear("Your account changed. Sign in again.", wipeStudy = true)
                future.completeExceptionally(changed)
            } catch (invalidGrant: InvalidGrant) {
                clear("Session ended. Sign in again.", wipeStudy = false)
                future.completeExceptionally(invalidGrant)
            } catch (error: Throwable) {
                future.completeExceptionally(error)
            }
        }
        return try {
            future.get()
        } catch (wrapped: ExecutionException) {
            throw wrapped.cause ?: wrapped
        }
    }

    internal fun handleStudyAuthorityLoss(error: Throwable) = submit {
        when (error) {
            is MobileStudyAccountBlocked -> {
                val current = grant
                if (current != null) {
                    runCatching {
                        vault.consume()
                        api.logout(current)
                    }
                }
                clear("Your account is restricted. You can still listen.", wipeStudy = true)
            }
            is MobileStudyAccountChanged ->
                clear("Your account changed. Sign in again.", wipeStudy = true)
            is MobileStudyAuthLost ->
                clear("You were signed out. Sign in again.", wipeStudy = false)
        }
    }

    fun checkSession() = submit {
        if (grant == null) return@submit
        publish(AccountState(busy = true))
        read()
    }

    fun logout() = submit {
        val current = grant ?: return@submit
        publish(AccountState(busy = true))
        val revoked = runCatching {
            vault.consume()
            api.logout(current)
        }.isSuccess
        clear(
            if (revoked) "Signed out." else "Signed out on this device. Server logout unconfirmed.",
            wipeStudy = true,
        )
    }

    companion object {
        private var owner: MobileSession? = null

        @Synchronized
        fun get(context: Context, pin: Community): MobileSession {
            require(pin.signIn && context.resources.getBoolean(R.bool.pirate_sign_in_enabled))
            require(context.getString(R.string.pirate_callback_host) == pin.url.host)
            return owner ?: MobileSession(context.applicationContext, pin).also { owner = it }
        }

        @Synchronized
        internal fun resetForTests() {
            owner?.worker?.shutdownNow()
            owner = null
        }
    }
}
