package club.pirate.community.listener

import java.io.IOException
import java.util.concurrent.TimeUnit
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okio.BufferedSink
import org.json.JSONObject

private val opaque = Regex("[0-9a-f]{64}")

internal class Pending(val state: String, val verifier: String, val expires: Long) {
    fun record(): JSONObject = JSONObject().put("state", state).put("verifier", verifier).put("expires", expires)
}

internal class Grant(val refresh: String, val expires: Long, val identityHash: String?) {
    fun record(): JSONObject = JSONObject().put("refresh", refresh).put("expires", expires).put("identityHash", identityHash)
}

internal class Tokens(val access: String, val expires: Long, val grant: Grant)
internal class Member(val account: String, val author: String, val wallet: String)
internal class InvalidAccess : Exception()
internal class InvalidGrant : Exception()
internal class MobileAccountBlocked : Exception()

private fun JSONObject.lifetime(key: String, max: Int): Long {
    val seconds = get(key) as Int
    require(seconds in 1..max)
    return System.currentTimeMillis() + seconds * 1000L
}

private class Mutation(json: JSONObject) : RequestBody() {
    private val bytes = json.toString().toByteArray()
    override fun contentType() = "application/json".toMediaType()
    override fun contentLength() = bytes.size.toLong()
    override fun isOneShot() = true
    override fun writeTo(sink: BufferedSink) { sink.write(bytes) }
}

// The public playback client remains GET-only. This separate client has four fixed routes.
internal class MobileApi(private val pin: Community, private val vault: MobileVault) {
    private val app = BuildConfig.APPLICATION_ID
    private val scope = if (pin.study) "session:read study:private" else "session:read"
    val callback = pin.origin + "/mobile/callback"
    private val http = OkHttpClient.Builder().cookieJar(CookieJar.NO_COOKIES)
        .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
        .callTimeout(20, TimeUnit.SECONDS).build().let { DebugTransport.configure?.invoke(pin, it) ?: it }

    private fun request(path: String, body: JSONObject? = null, access: String? = null): JSONObject {
        val url = pin.origin + "/api/mobile/" + path
        val request = Request.Builder().url(url)
            .header("Accept", "application/json").header("Cache-Control", "no-store")
        if (body != null) request.post(Mutation(body))
        if (access != null) request.header("Authorization", "DPoP $access")
        if (path != "auth/start") {
            val method = if (body == null) "GET" else "POST"
            request.header("DPoP", vault.proof.sign(method, url, access))
        }
        return http.newCall(request.build()).execute().use { response ->
            require(response.header("Set-Cookie") == null)
            if (path == "auth/logout" && response.code == 204) return@use JSONObject()
            if (response.code == 429 || response.code in 500..599) throw IOException()
            val input = requireNotNull(response.body)
            require(input.contentType()?.let { it.type == "application" && it.subtype == "json" } == true)
            val source = input.source()
            require(!source.request(16_385L))
            val json = JSONObject(source.readByteArray().decodeToString(throwOnInvalidSequence = true))
            when {
                response.code == 200 && path != "auth/logout" -> json
                response.code == 401 && json.optString("error") == "invalid_token" -> throw InvalidAccess()
                response.code == 403 && json.optString("error") == "account_blocked" -> throw MobileAccountBlocked()
                response.code == 403 && json.optString("error") == "insufficient_scope" -> throw InvalidGrant()
                response.code == 400 && json.optString("error") == "invalid_grant" -> throw InvalidGrant()
                else -> error("Unexpected mobile response")
            }
        }
    }

    fun start(): Pair<String, Pending> {
        val state = nonce()
        val verifier = nonce()
        val reply = request("auth/start", JSONObject()
            .put("clientId", app).put("redirectUri", callback).put("communityId", pin.id)
            .put("state", state).put("code_challenge", digest(verifier)).put("code_challenge_method", "S256")
            .put("jkt", vault.proof.thumbprint).put("scope", scope))
        val id = reply.get("transactionId") as String
        val url = pin.origin + "/mobile/auth?tx=" + id
        require(id.matches(opaque) && reply.get("authorizationUrl") == url)
        return url to Pending(state, verifier, reply.lifetime("expiresIn", 300))
    }

    private fun exchange(body: JSONObject, identityHash: String?): Tokens {
        val reply = request("auth/token", body.put("clientId", app))
        require(reply.get("token_type") == "DPoP" && reply.get("scope") == scope)
        val access = reply.get("access_token") as String
        val refresh = reply.get("refresh_token") as String
        require(access.matches(opaque) && refresh.matches(opaque) && refresh != access)
        return Tokens(access, reply.lifetime("expires_in", 300),
            Grant(refresh, reply.lifetime("refresh_expires_in", 2_592_000), identityHash))
    }

    fun redeem(code: String, pending: Pending) = exchange(JSONObject()
        .put("grant_type", "authorization_code").put("redirectUri", callback)
        .put("code", code).put("code_verifier", pending.verifier), null)

    fun rotate(grant: Grant) = exchange(JSONObject().put("grant_type", "refresh_token")
        .put("refresh_token", grant.refresh), grant.identityHash).also { require(it.grant.refresh != grant.refresh) }

    fun session(access: String): Member {
        val reply = request("session", access = access)
        require(reply.get("origin") == pin.origin && reply.get("communityId") == pin.id && reply.get("scope") == scope)
        val account = reply.get("accountId") as String
        val author = reply.get("authorId") as String
        val wallet = reply.get("wallet") as String
        require(java.util.UUID.fromString(account).toString() == account)
        require(author.matches(Regex("0x[0-9a-f]{64}")) && wallet.matches(Regex("0x[0-9a-f]{40}")))
        return Member(account, author, wallet)
    }

    fun logout(grant: Grant) {
        request("auth/logout", JSONObject().put("clientId", app).put("refresh_token", grant.refresh))
    }
}
