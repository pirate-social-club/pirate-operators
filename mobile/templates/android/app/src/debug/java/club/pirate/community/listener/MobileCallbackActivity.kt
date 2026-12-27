package club.pirate.community.listener

import android.app.Activity
import android.content.Intent
import android.os.Bundle

@androidx.media3.common.util.UnstableApi
class MobileCallbackActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val link = intent.dataString.takeIf { intent.action == Intent.ACTION_VIEW }
        intent.data = null
        if (link == null) return finish()
        val session = runCatching {
            val raw = assets.open("community-app-config.json").bufferedReader().use { it.readText() }
            val pin = Community.bundled(raw, packageName, BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE)
            MobileSession.get(this, pin)
        }.getOrNull() ?: return finish()
        session.accept(link) { matched ->
            if (matched && !isFinishing && !isDestroyed) {
                startActivity(Intent(this, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
            }
            finish()
        }
    }
}
