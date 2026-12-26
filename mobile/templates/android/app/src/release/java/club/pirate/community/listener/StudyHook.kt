package club.pirate.community.listener

import androidx.compose.runtime.Composable
import androidx.media3.common.util.UnstableApi

internal fun nativeStudyEnabled(@Suppress("UNUSED_PARAMETER") pin: Community?): Boolean = false

@UnstableApi
@Composable
internal fun NativeStudyScreen(
    @Suppress("UNUSED_PARAMETER") model: ListenerModel,
    @Suppress("UNUSED_PARAMETER") song: Song,
    @Suppress("UNUSED_PARAMETER") onClose: () -> Unit,
) = Unit
