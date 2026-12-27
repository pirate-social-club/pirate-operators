package club.pirate.community.listener

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.viewModels
import androidx.compose.material3.*
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.res.colorResource
import androidx.lifecycle.ViewModelProvider
import androidx.media3.common.util.UnstableApi

@UnstableApi
class MainActivity : ComponentActivity() {
    private val factory by lazy { ViewModelProvider.AndroidViewModelFactory(application) }
    private val model: ListenerModel by viewModels { factory }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        model.start(intent.dataString.takeIf { intent.action == Intent.ACTION_VIEW })
        listenerEdgeToEdge()
        setContent {
            val accent = colorResource(R.color.accent)
            val background = colorResource(R.color.background)
            val foreground = colorResource(R.color.foreground)
            val surface = colorResource(R.color.surface)
            val colors = if (background.luminance() < .5f) darkColorScheme() else lightColorScheme()
            MaterialTheme(
                colorScheme =
                    colors.copy(
                        primary = accent,
                        onPrimary = if (accent.luminance() > .18f) Color.Black else Color.White,
                        background = background,
                        onBackground = foreground,
                        surface = surface,
                        onSurface = foreground,
                        onSurfaceVariant = foreground.copy(alpha = .7f),
                        surfaceVariant = foreground.copy(alpha = .1f),
                    )
            ) {
                ListenerScreen(model)
            }
        }
    }

    override fun onStart() {
        super.onStart()
        model.connect()
    }

    override fun onStop() {
        model.disconnect()
        super.onStop()
    }
}
