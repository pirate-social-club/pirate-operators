package club.pirate.community.listener

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.viewModels
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.ui.res.colorResource
import androidx.lifecycle.ViewModelProvider
import androidx.media3.common.util.UnstableApi

@UnstableApi
class MainActivity : ComponentActivity() {
    private val factory by lazy { ViewModelProvider.AndroidViewModelFactory(application) }
    private val preview: DemoScreenState by viewModels { factory }
    private val model: ListenerModel by viewModels { factory }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        model.start(intent.dataString.takeIf { intent.action == Intent.ACTION_VIEW })
        listenerEdgeToEdge()
        setContent {
            MaterialTheme(
                colorScheme =
                    darkColorScheme(
                        primary = Blue,
                        onPrimary = androidx.compose.ui.graphics.Color.White,
                        background = Night,
                        onBackground = colorResource(R.color.foreground),
                        surface = colorResource(R.color.surface),
                        onSurface = colorResource(R.color.foreground),
                        onSurfaceVariant = Dim,
                        surfaceVariant = secondaryBg,
                    )
            ) {
                HarborScreen(model, preview.session)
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
