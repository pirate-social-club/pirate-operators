package club.pirate.community.listener

import okhttp3.OkHttpClient

internal object DebugTransport {
    @Volatile var configure: ((Community, OkHttpClient) -> OkHttpClient)? = null
}

internal fun listenerHttp(pin: Community): OkHttpClient {
    val client = publicHttp(pin)
    return DebugTransport.configure?.invoke(pin, client) ?: client
}
