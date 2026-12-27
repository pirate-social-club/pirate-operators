package club.pirate.community.listener

import android.graphics.BitmapFactory
import android.icu.text.BreakIterator
import android.os.Build
import android.util.LruCache
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Favorite
import androidx.compose.material.icons.filled.FavoriteBorder
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.*
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.ExperimentalTextApi
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.*
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import androidx.media3.common.util.UnstableApi
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

// The operator can ship a dark app to a phone using the light system theme.
internal fun ComponentActivity.listenerEdgeToEdge() {
    val clear = android.graphics.Color.TRANSPARENT
    val bars =
        if (Color(getColor(R.color.background)).luminance() < .18f) SystemBarStyle.dark(clear)
        else SystemBarStyle.light(clear, android.graphics.Color.BLACK)
    enableEdgeToEdge(statusBarStyle = bars, navigationBarStyle = bars)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ListenerSheet(
    onDismissRequest: () -> Unit,
    containerColor: Color,
    contentColor: Color = contentColorFor(containerColor),
    content: @Composable ColumnScope.() -> Unit,
) {
    ModalBottomSheet(
        onDismissRequest = onDismissRequest,
        containerColor = containerColor,
        contentColor = contentColor,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    ) {
        // A modal gets its own window. The phone theme can differ from the community palette.
        val window = (LocalView.current.parent as? DialogWindowProvider)?.window
        if (window != null) {
            SideEffect {
                val light = containerColor.luminance() >= .18f
                val bars = WindowCompat.getInsetsController(window, window.decorView)
                bars.isAppearanceLightStatusBars = light
                bars.isAppearanceLightNavigationBars = light
                if (Build.VERSION.SDK_INT >= 29) window.isNavigationBarContrastEnforced = false
            }
        }
        content()
    }
}

@OptIn(ExperimentalTextApi::class)
private fun listenerFont(size: Int) =
    FontFamily(
        *listOf(FontWeight.Normal, FontWeight.Medium, FontWeight.SemiBold, FontWeight.Bold)
            .map { weight ->
                Font(
                    R.font.listener_inter,
                    weight,
                    variationSettings =
                        FontVariation.Settings(
                            FontVariation.weight(weight.weight),
                            FontVariation.opticalSizing(size.sp),
                        ),
                )
            }
            .toTypedArray()
    )

private val typefaces = listOf(14, 16, 20, 24, 32).associateWith(::listenerFont)

internal fun listenerFontAt(size: Int) =
    typefaces.getValue(
        when (size) {
            in 0..14 -> 14
            in 15..18 -> 16
            in 19..21 -> 20
            in 22..27 -> 24
            else -> 32
        }
    )

internal fun listenerStyle(size: Int, weight: FontWeight = FontWeight.Normal) =
    TextStyle(
        fontFamily = listenerFontAt(size),
        fontSize = size.sp,
        fontWeight = weight,
        lineHeight = (size + if (size >= 22) 6 else 5).sp,
        letterSpacing = if (size >= 22) (-.6).sp else 0.sp,
    )

@Composable
internal fun ListenerText(
    text: String,
    modifier: Modifier = Modifier,
    size: Int = 16,
    weight: FontWeight = FontWeight.Normal,
    color: Color = MaterialTheme.colorScheme.onBackground,
    lines: Int = 1,
) {
    Text(
        text,
        modifier,
        color = color,
        maxLines = lines,
        overflow = TextOverflow.Ellipsis,
        style = listenerStyle(size, weight),
    )
}

@Composable
internal fun ListenerIcon(
    icon: Int,
    description: String?,
    color: Color = MaterialTheme.colorScheme.onBackground,
    size: Int = 24,
) {
    Icon(painterResource(icon), description, Modifier.size(size.dp), tint = color)
}

@Composable
internal fun ListenerAction(
    icon: Int,
    label: String,
    tint: Color = MaterialTheme.colorScheme.onBackground,
    background: Color = Color.Transparent,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    IconButton(onClick, enabled = enabled) {
        Box(
            Modifier.size(44.dp).background(background, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            ListenerIcon(icon, label, tint.copy(alpha = if (enabled) tint.alpha else .38f))
        }
    }
}

@UnstableApi
@Composable
internal fun SaveSongButton(
    model: ListenerModel,
    song: Song,
    unsavedColor: Color = MaterialTheme.colorScheme.onSurfaceVariant,
    savedColor: Color = MaterialTheme.colorScheme.primary,
) {
    val saved = song.id in model.savedIds
    IconButton(onClick = { model.toggleSaved(song.id) }) {
        Icon(
            if (saved) Icons.Default.Favorite else Icons.Default.FavoriteBorder,
            if (saved) "Remove ${song.title} from saved" else "Save ${song.title}",
            tint = if (saved) savedColor else unsavedColor,
        )
    }
}

internal class ArtworkStore {
    private val cache =
        object : LruCache<String, ImageBitmap>(16 * 1024 * 1024) {
            override fun sizeOf(key: String, value: ImageBitmap) = value.width * value.height * 4
        }

    suspend fun get(api: PublicApi, url: String, large: Boolean): ImageBitmap? {
        val key = if (large) "large:$url" else url
        cache[key]?.let {
            return it
        }
        return try {
            val bytes = api.artwork(url)
            withContext(Dispatchers.Default) {
                    val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
                    if (options.outWidth !in 1..4096 || options.outHeight !in 1..4096)
                        return@withContext null
                    options.inJustDecodeBounds = false
                    options.inSampleSize = 1
                    val limit = if (large) 1024 else 256
                    while (
                        maxOf(options.outWidth, options.outHeight) / options.inSampleSize > limit
                    ) {
                        options.inSampleSize *= 2
                    }
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)?.asImageBitmap()
                }
                ?.also { cache.put(key, it) }
        } catch (_: IOException) {
            null
        }
    }
}

@UnstableApi
@Composable
internal fun ListenerArt(
    model: ListenerModel,
    url: String?,
    modifier: Modifier,
    large: Boolean = false,
    placeholder: @Composable BoxScope.() -> Unit = {
        ListenerIcon(
            R.drawable.paper_note,
            null,
            MaterialTheme.colorScheme.onSurfaceVariant,
            if (large) 68 else 24,
        )
    },
) {
    val store = model.artwork
    val bitmap by
        produceState<ImageBitmap?>(null, store, url, large) {
            value = null
            if (model.api != null && url != null) value = store.get(model.api, url, large)
        }
    Box(modifier, contentAlignment = Alignment.Center) {
        val image = bitmap
        if (image != null)
            Image(image, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        else placeholder()
    }
}

@UnstableApi
@Composable
internal fun MiniArt(model: ListenerModel, song: Song, size: Int) {
    ListenerArt(
        model,
        song.artwork,
        Modifier.size(size.dp)
            .clip(androidx.compose.foundation.shape.RoundedCornerShape(10.dp))
            .background(MaterialTheme.colorScheme.surfaceVariant),
    )
}

internal fun String.initial(): String {
    val word = trim().removePrefix("@")
    if (word.isEmpty()) return ""
    val boundary = BreakIterator.getCharacterInstance().apply { setText(word) }
    return word.substring(0, boundary.next()).uppercase()
}

@UnstableApi
internal fun ListenerModel.byline(song: Song) =
    song.artist?.takeIf { it.isNotBlank() }
        ?: library.names[song.authorId]?.takeIf { it.isNotBlank() }
        ?: api?.pin?.url?.host.orEmpty()
