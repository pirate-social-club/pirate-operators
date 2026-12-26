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

private const val STORE = "mobile-store"
private const val AES = "AES/GCM/NoPadding"

// One serialized writer. A pending browser request and a refresh grant are mutually exclusive.
internal class MobileVault(context: Context, private val pin: Community) {
    private val file = AtomicFile(File(context.noBackupFilesDir, "mobile-session"))
    private lateinit var key: SecretKey
    lateinit var proof: MobileProof
        private set
    private val binding get() =
        "1|${BuildConfig.APPLICATION_ID}|${pin.origin}|${pin.id}|${proof.thumbprint}".toByteArray()

    fun create() {
        clear()
        proof = MobileProof.open(create = true)
        val backend = MobileStudyTestHooks.keyBackend
        key = if (backend != null) {
            backend.openAesKey(STORE, create = true)
        } else {
            val spec = KeyGenParameterSpec.Builder(STORE, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build()
            KeyGenerator.getInstance("AES", "AndroidKeyStore").run {
                init(spec)
                generateKey()
            }
        }
    }

    fun restore(): JSONObject? {
        if (!file.baseFile.exists() && !File(file.baseFile.path + ".bak").exists()) return null
        proof = MobileProof.open(create = false)
        val backend = MobileStudyTestHooks.keyBackend
        key = if (backend != null) backend.openAesKey(STORE, create = false)
            else androidKeys().getKey(STORE, null) as SecretKey
        val bytes = file.readFully()
        require(bytes.size in 29..8192)
        val cipher = Cipher.getInstance(AES)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, 12))
        cipher.updateAAD(binding)
        return JSONObject(cipher.doFinal(bytes, 12, bytes.size - 12).decodeToString(throwOnInvalidSequence = true))
    }

    fun save(record: JSONObject) {
        val cipher = Cipher.getInstance(AES)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        cipher.updateAAD(binding)
        require(cipher.iv.size == 12)
        val bytes = cipher.iv + cipher.doFinal(record.toString().toByteArray())
        val stream = file.startWrite()
        try {
            stream.write(bytes)
            file.finishWrite(stream)
        } catch (error: Exception) {
            file.failWrite(stream)
            throw error
        }
        check(file.readFully().contentEquals(bytes))
    }

    // Never resend a one-use verifier or refresh grant after an interrupted exchange.
    fun consume() {
        file.delete()
        check(!file.baseFile.exists() && !File(file.baseFile.path + ".bak").exists())
    }

    fun clear() {
        try {
            file.delete()
        } finally {
            try {
                val backend = MobileStudyTestHooks.keyBackend
                if (backend != null) backend.deleteAesKey(STORE)
                else androidKeys().deleteEntry(STORE)
            } finally {
                MobileProof.delete()
            }
        }
    }
}
