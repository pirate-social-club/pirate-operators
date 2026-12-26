package club.pirate.community.listener

import android.content.Context
import androidx.core.content.edit

// Never persist a server-supplied URL, artwork, title, or credentials. An ID is a
// bookmark only. Library membership still requires a successful public response.
internal class SavedSongs(context: Context, pin: Community) {
    private val prefs = context.getSharedPreferences("listener-saves-v1", Context.MODE_PRIVATE)
    private val key = pin.origin + "/" + pin.id
    private val post = Regex("0x[0-9a-f]{64}")

    fun read(): Set<String> =
        prefs.getStringSet(key, null).orEmpty().filterTo(mutableSetOf()) { post.matches(it) }

    fun contains(id: String) = id in read()

    fun set(id: String, saved: Boolean): Set<String> {
        require(post.matches(id))
        val before = read()
        val after = if (saved) before + id else before - id
        if (after != before) prefs.edit { putStringSet(key, after) }
        return after
    }
}
