package club.pirate.community.listener

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONObject

private const val STUDY_STORE_KEY = "mobile-study-store"
private const val STUDY_AES = "AES/GCM/NoPadding"

internal interface MobileKeyBackend {
    fun openProof(create: Boolean): MobileProof
    fun deleteProof()
    fun openAesKey(alias: String, create: Boolean): SecretKey
    fun deleteAesKey(alias: String)
}

internal object MobileStudyTestHooks {
    @Volatile var keyBackend: MobileKeyBackend? = null
    @Volatile var recorderFactory: ((Context) -> MobileStudyRecorder)? = null
    @Volatile var permissionGranted: (() -> Boolean)? = null
    @Volatile var clockMs: (() -> Long)? = null

    fun reset() {
        keyBackend = null
        recorderFactory = null
        permissionGranted = null
        clockMs = null
    }
}

internal data class MobileStudyBookmark(
    val lessonId: String?,
    val startRequestId: String?,
)

// Encrypted per-account resumable Study lesson IDs and idempotent start request IDs.
// Stores zero raw audio bytes, transcripts, grades, streaks, or rewards.
// Bound via GCM AAD to applicationId, community origin, and communityId, and scoped
// to a single accountId: signing in as another account or logging out wipes all entries.
internal class MobileStudyStore(context: Context, private val pin: Community) {
    private val file = AtomicFile(File(context.noBackupFilesDir, "mobile-study-state"))
    private val binding get() =
        "study-1|${BuildConfig.APPLICATION_ID}|${pin.origin}|${pin.id}".toByteArray()

    private fun openKey(create: Boolean): SecretKey {
        MobileStudyTestHooks.keyBackend?.let { return it.openAesKey(STUDY_STORE_KEY, create) }
        val store = androidKeys()
        if (!create) return store.getKey(STUDY_STORE_KEY, null) as SecretKey
        val existing = runCatching { store.getKey(STUDY_STORE_KEY, null) as? SecretKey }.getOrNull()
        if (existing != null) return existing
        val spec = KeyGenParameterSpec.Builder(
            STUDY_STORE_KEY,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .build()
        return KeyGenerator.getInstance("AES", "AndroidKeyStore").run {
            init(spec)
            generateKey()
        }
    }

    private fun readRoot(): JSONObject? {
        if (!file.baseFile.exists() && !File(file.baseFile.path + ".bak").exists()) return null
        return runCatching {
            val key = openKey(create = false)
            val bytes = file.readFully()
            require(bytes.size in 29..16_384)
            val cipher = Cipher.getInstance(STUDY_AES)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, 12))
            cipher.updateAAD(binding)
            JSONObject(cipher.doFinal(bytes, 12, bytes.size - 12).decodeToString(throwOnInvalidSequence = true))
        }.getOrElse {
            clear()
            null
        }
    }

    private fun writeRoot(root: JSONObject) {
        val key = openKey(create = true)
        val cipher = Cipher.getInstance(STUDY_AES)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        cipher.updateAAD(binding)
        require(cipher.iv.size == 12)
        val bytes = cipher.iv + cipher.doFinal(root.toString().toByteArray())
        val stream = file.startWrite()
        try {
            stream.write(bytes)
            file.finishWrite(stream)
        } catch (error: Exception) {
            file.failWrite(stream)
            throw error
        }
    }

    @Synchronized
    fun bindAccount(accountId: String) {
        val existing = readRoot()
        if (existing != null && existing.optString("accountId") != accountId) {
            clear()
        }
    }

    @Synchronized
    fun get(accountId: String, postId: String): MobileStudyBookmark? {
        val root = readRoot() ?: return null
        if (root.optString("accountId") != accountId) {
            clear()
            return null
        }
        val entries = root.optJSONObject("entries") ?: return null
        val entry = entries.optJSONObject(postId.lowercase()) ?: return null
        val lessonId = entry.optString("lessonId").takeIf { it.isNotBlank() }
        val startRequestId = entry.optString("startRequestId").takeIf { it.isNotBlank() }
        if (lessonId == null && startRequestId == null) return null
        return MobileStudyBookmark(lessonId, startRequestId)
    }

    @Synchronized
    fun save(accountId: String, postId: String, lessonId: String?, startRequestId: String?) {
        val existing = readRoot()
        val root = if (existing != null && existing.optString("accountId") == accountId) {
            existing
        } else {
            JSONObject().put("accountId", accountId).put("entries", JSONObject())
        }
        val entries = root.optJSONObject("entries") ?: JSONObject().also { root.put("entries", it) }
        val key = postId.lowercase()
        if (lessonId == null && startRequestId == null) {
            entries.remove(key)
        } else {
            val item = JSONObject()
            if (lessonId != null) item.put("lessonId", lessonId)
            if (startRequestId != null) item.put("startRequestId", startRequestId)
            entries.put(key, item)
        }
        if (entries.length() == 0) {
            clear()
        } else {
            writeRoot(root)
        }
    }

    @Synchronized
    fun clearPost(accountId: String, postId: String) {
        save(accountId, postId, null, null)
    }

    @Synchronized
    fun clear() {
        try {
            file.delete()
        } finally {
            runCatching {
                val backend = MobileStudyTestHooks.keyBackend
                if (backend != null) backend.deleteAesKey(STUDY_STORE_KEY)
                else androidKeys().deleteEntry(STUDY_STORE_KEY)
            }
        }
    }
}
