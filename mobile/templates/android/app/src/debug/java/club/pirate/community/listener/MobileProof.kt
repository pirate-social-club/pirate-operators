package club.pirate.community.listener

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import java.math.BigInteger
import java.nio.ByteBuffer
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.util.Base64
import org.json.JSONObject

private const val KEY = "mobile-proof"
private val rng = SecureRandom()
private fun encode(bytes: ByteArray) = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
internal fun nonce() = encode(ByteArray(32).also(rng::nextBytes))
internal fun digest(text: String) = encode(MessageDigest.getInstance("SHA-256").digest(text.toByteArray()))
internal fun androidKeys() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

private fun coordinate(value: BigInteger): String {
    val raw = value.toByteArray()
    val start = if (raw.size == 33 && raw[0].toInt() == 0) 1 else 0
    val size = raw.size - start
    require(size in 1..32)
    return encode(raw.copyInto(ByteArray(32), 32 - size, start))
}

// AndroidKeyStore emits a DER sequence. JOSE carries two unsigned 32-byte integers.
private fun joseSignature(der: ByteArray): ByteArray {
    val input = ByteBuffer.wrap(der)
    require(input.get().toInt() == 0x30 && input.get().toInt() == input.remaining())
    val signature = ByteArray(64)
    for (end in intArrayOf(32, 64)) {
        require(input.get().toInt() == 2)
        var count = input.get().toInt()
        require(count in 1..33)
        if (count == 33) {
            require(input.get().toInt() == 0)
            count--
        }
        input.get(signature, end - count, count)
    }
    require(!input.hasRemaining())
    return signature
}

internal class MobileProof internal constructor(private val key: PrivateKey, publicKey: ECPublicKey) {
    private val jwk = JSONObject()
        .put("crv", "P-256").put("kty", "EC")
        .put("x", coordinate(publicKey.w.affineX)).put("y", coordinate(publicKey.w.affineY))
    // RFC 7638 member order is fixed, independent of the platform's JSONObject implementation.
    val thumbprint = digest("""{"crv":"P-256","kty":"EC","x":"${jwk.getString("x")}","y":"${jwk.getString("y")}"}""")

    fun sign(method: String, url: String, access: String? = null): String {
        val htu = url.substringBefore('#').substringBefore('?')
        val header = JSONObject().put("typ", "dpop+jwt").put("alg", "ES256").put("jwk", jwk)
        val claims = JSONObject().put("htm", method).put("htu", htu)
            .put("iat", System.currentTimeMillis() / 1000L).put("jti", nonce())
        if (access != null) claims.put("ath", digest(access))
        val input = encode(header.toString().toByteArray()) + "." + encode(claims.toString().toByteArray())
        val signer = Signature.getInstance("SHA256withECDSA")
        signer.initSign(key)
        signer.update(input.toByteArray())
        return input + "." + encode(joseSignature(signer.sign()))
    }

    companion object {
        fun open(create: Boolean): MobileProof {
            MobileStudyTestHooks.keyBackend?.let { return it.openProof(create) }
            if (create) {
                val spec = KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_SIGN)
                    .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_SHA256).build()
                KeyPairGenerator.getInstance("EC", "AndroidKeyStore").apply {
                    initialize(spec)
                    generateKeyPair()
                }
            }
            val store = androidKeys()
            val key = store.getKey(KEY, null) as PrivateKey
            val info = KeyFactory.getInstance("EC", "AndroidKeyStore").getKeySpec(key, KeyInfo::class.java)
            @Suppress("DEPRECATION")
            val secure = if (Build.VERSION.SDK_INT >= 31) {
                info.securityLevel == KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT ||
                    info.securityLevel == KeyProperties.SECURITY_LEVEL_STRONGBOX
            } else info.isInsideSecureHardware
            check(secure && info.keySize == 256)
            return MobileProof(key, store.getCertificate(KEY).publicKey as ECPublicKey)
        }

        fun delete() {
            val backend = MobileStudyTestHooks.keyBackend
            if (backend != null) backend.deleteProof()
            else androidKeys().deleteEntry(KEY)
        }
    }
}
