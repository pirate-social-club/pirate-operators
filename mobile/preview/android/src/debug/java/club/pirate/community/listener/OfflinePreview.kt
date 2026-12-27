package club.pirate.community.listener

import android.app.Application
import android.graphics.*
import androidx.core.graphics.createBitmap
import androidx.core.graphics.toColorInt
import androidx.media3.common.AudioAttributes
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import java.io.ByteArrayOutputStream
import java.io.IOException
import kotlin.math.sin
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.ResponseBody.Companion.toResponseBody

open class OfflinePreview : Application() {
    override fun onCreate() {
        super.onCreate()
        DebugTransport.configure = { pin, client ->
            require(pin.origin == "https://demo.test" && !pin.signIn)
            client.newBuilder().addInterceptor { chain -> local(chain.request()) }.build()
        }
    }

    private val tracks = (1..7).associate { "0x" + it.toString(16).padStart(64, '0') to it - 1 }

    internal open fun newPracticePlayer(song: Song): Player {
        val asset = "asset:///demo/" + tracks.getValue(song.id) + ".mp3"
        return ExoPlayer.Builder(this).build().apply {
            setAudioAttributes(AudioAttributes.DEFAULT, true)
            setHandleAudioBecomingNoisy(true)
            setMediaItem(MediaItem.fromUri(asset))
        }
    }

    private fun read(name: String) = assets.open("demo/" + name).use { it.readBytes() }

    private fun local(req: Request): Response {
        val path = req.url.encodedPath
        val i = tracks[path.removePrefix("/api/public/posts/").substringBefore("/")]
        val file =
            when (path) {
                "/.well-known/pirate-client.json" -> "bootstrap.json"
                "/api/public/community" -> "community.json"
                "/api/feed" -> "feed.json"
                "/api/public/authors" -> "authors.json"
                else ->
                    if (i == null) throw IOException("Outside demo library")
                    else
                        when {
                            path.endsWith("/audio") -> "$i.mp3"
                            path.endsWith("/artwork") -> "$i.png"
                            else -> "$i.json"
                        }
            }
        val kind =
            when (file.substringAfterLast('.')) {
                "mp3" -> "audio/mpeg"
                "png" -> "image/png"
                else -> "application/json"
            }
        val data = if (file.endsWith(".png")) cover(requireNotNull(i)) else read(file)
        val range = req.header("Range")?.removePrefix("bytes=")
        val start = range?.substringBefore('-')?.toIntOrNull() ?: 0
        val end = minOf(data.lastIndex, range?.substringAfter('-')?.toIntOrNull() ?: data.lastIndex)
        val response =
            Response.Builder()
                .protocol(Protocol.HTTP_1_1)
                .request(req)
                .header("Content-Type", kind)
                .header("Accept-Ranges", "bytes")
        if (start !in 0..end) {
            return response
                .code(416)
                .message("Range Not Satisfiable")
                .header("Content-Range", "bytes */${data.size}")
                .body(byteArrayOf().toResponseBody())
                .build()
        }
        if (range != null) response.header("Content-Range", "bytes $start-$end/${data.size}")
        return response
            .code(if (range == null) 200 else 206)
            .message(if (range == null) "OK" else "Partial Content")
            .header("Content-Length", (end - start + 1).toString())
            .body(data.copyOfRange(start, end + 1).toResponseBody(kind.toMediaType()))
            .build()
    }

    private fun cover(i: Int): ByteArray {
        val bitmap = createBitmap(256, 256)
        val c = Canvas(bitmap)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        val palette =
            listOf("#F65020", "#504399", "#DA8243", "#0A9295", "#245CA0", "#CB3560", "#527C8A")
        val base = palette[i].toColorInt()
        paint.shader =
            LinearGradient(0f, 0f, 0f, 180f, base, 0xffffd49a.toInt(), Shader.TileMode.CLAMP)
        c.drawRect(0f, 0f, 256f, 256f, paint)
        paint.shader = null
        paint.color = 0xfffff1c5.toInt()
        c.drawCircle(
            75f + (i * 83 + 53) % 109,
            102f - (i * 21) % 54,
            if (i == 0) 74f else 38f,
            paint,
        )
        for (j in 0..4) {
            paint.color = Color.rgb(20 + 8 * (4 - j), 24 + 16 * (4 - j), 44 + 20 * (4 - j))
            val wave = Path().apply { moveTo(0f, 256f) }
            for (x in 0..256 step 2) {
                val y =
                    134 +
                        22 * j +
                        17 * sin(x / 46.0 + i + j * .75) +
                        9 * sin(x / 29.0 + i * 2 + j * .3)
                wave.lineTo(x.toFloat(), y.toFloat())
            }
            wave.lineTo(256f, 256f)
            wave.close()
            c.drawPath(wave, paint)
        }
        return ByteArrayOutputStream()
            .apply { bitmap.compress(Bitmap.CompressFormat.PNG, 100, this) }
            .toByteArray()
    }
}
