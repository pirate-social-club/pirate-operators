package club.pirate.community.listener

import android.content.SharedPreferences
import androidx.compose.runtime.*
import androidx.core.content.edit

enum class RewardStep {
    RESULT,
    STREAK,
    COINS,
}

data class RewardView(
    val activity: String,
    val reward: DayReward,
    val first: Boolean,
    val points: Int = 0,
    val replay: Boolean = false,
    val step: RewardStep = RewardStep.RESULT,
)

class PreviewJournal(private val store: SharedPreferences) {
    var progress by
        mutableStateOf(DailyProgress.restore(store.getStringSet("days", emptySet()).orEmpty()))
        private set

    var seen by mutableStateOf(store.getStringSet("opened", emptySet()).orEmpty().toSet())
        private set

    var view by mutableStateOf<RewardView?>(null)
        private set

    var today by mutableIntStateOf(learningDay())
        private set

    fun refreshDay() {
        today = learningDay()
    }

    fun complete(activity: String, song: Song, points: Int = 0) {
        if (view != null) return
        val now = System.currentTimeMillis()
        today = learningDay(now / 1000L)
        val completion = progress.finish(today, activity, song.id, now = now)
        progress = completion.progress
        store.edit { putStringSet("days", progress.save()) }
        view = RewardView(activity, completion.reward, completion.first, points)
    }

    fun open(day: Int) {
        val entry = progress.entries[day] ?: return
        view =
            RewardView(
                entry.activity,
                progress.reward(day),
                first = true,
                replay = true,
                step = RewardStep.STREAK,
            )
    }

    fun advance() {
        val current = view ?: return
        view =
            when (current.step) {
                RewardStep.RESULT ->
                    if (current.first) current.copy(step = RewardStep.STREAK) else null
                RewardStep.STREAK -> current.copy(step = RewardStep.COINS)
                RewardStep.COINS -> null
            }
    }

    fun close() {
        view = null
    }

    fun read(keys: Set<String>) {
        if (seen.containsAll(keys)) return
        seen = seen + keys
        store.edit { putStringSet("opened", seen) }
    }
}
