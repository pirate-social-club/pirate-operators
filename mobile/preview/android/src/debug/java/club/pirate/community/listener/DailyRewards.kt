package club.pirate.community.listener

import java.util.Locale

// Same calendar as the community ledger. Day zero ends on a Monday.
private const val EPOCH = 1_793_552_400L

fun learningDay(seconds: Long = System.currentTimeMillis() / 1000) =
    Math.floorDiv(seconds - EPOCH, 86_400L).toInt()

fun marks(days: Set<Int>, today: Int): List<Boolean> {
    val monday = Math.floorDiv(today, 7) * 7
    return List(7) { monday + it in days && monday + it <= today }
}

private fun runEndingOn(days: Set<Int>, day: Int): Int {
    var count = 0
    while (day - count in days) count++
    return count
}

private fun activeRun(days: Set<Int>, day: Int) =
    runEndingOn(days, if (day in days) day else day - 1)

private fun bonusFor(n: Int) =
    when {
        n == 7 -> 5_000
        n > 0 && n % 30 == 0 -> 20_000
        else -> 0
    }

private fun totalFor(n: Int) = minOf(1_000 + 100 * (n - 1), 2_000) + bonusFor(n)

fun whole(amount: Int): String = String.format(Locale.US, "%,d", amount)

const val ticker = "\$HARBOR"

data class DayEntry(val activity: String, val tracks: Set<String>, val amount: Int, val at: Long)

data class DayReward(val day: Int, val streak: Int, val week: List<Boolean>, val amount: Int) {
    val empty
        get() = amount == 0

    val bonus
        get() = if (empty) 0 else bonusFor(streak)

    val tomorrow
        get() = totalFor(streak + 1)

    val nextDay
        get() = if (streak < 7) 7 else (streak / 30 + 1) * 30

    val bonusText
        get() =
            if (bonus > 0) "+${bonus / 1000}k $ticker"
            else "Day $nextDay: ${bonusFor(nextDay) / 1000}k $ticker"
}

data class Completion(val progress: DailyProgress, val first: Boolean, val reward: DayReward)

data class DailyProgress(val entries: Map<Int, DayEntry> = emptyMap()) {
    val balance
        get() = entries.values.sumOf { it.amount }

    fun streak(day: Int) = activeRun(entries.keys, day)

    fun songDays(id: String) = entries.filterValues { id in it.tracks }.keys

    fun songStreak(id: String, day: Int) = activeRun(songDays(id), day)

    fun available(day: Int) = if (day in entries) 0 else totalFor(streak(day) + 1)

    fun reward(day: Int): DayReward {
        val days = entries.keys
        return DayReward(
            day,
            runEndingOn(days, day),
            marks(days, day),
            entries.getValue(day).amount,
        )
    }

    fun finish(
        day: Int,
        activity: String,
        track: String,
        pool: Int = Int.MAX_VALUE,
        now: Long = System.currentTimeMillis(),
    ): Completion {
        require(activity in activities && track.matches(trackPattern))
        val previous = entries[day]
        val entry =
            if (previous != null) previous.copy(tracks = previous.tracks + track)
            else DayEntry(activity, setOf(track), available(day).takeIf { it <= pool } ?: 0, now)
        val updated = DailyProgress(entries + (day to entry))
        return Completion(updated, previous == null, updated.reward(day))
    }

    // Just the preview day, first activity, amount, time and bundled track IDs.
    fun save(): Set<String> =
        entries.mapTo(mutableSetOf()) { (day, value) ->
            listOf(day, value.activity, value.amount, value.at, value.tracks.joinToString(","))
                .joinToString("|")
        }

    companion object {
        private val activities = setOf("Study", "Karaoke", "Dance")
        private val trackPattern = Regex("[0-9A-Za-z]{1,66}")

        fun restore(rows: Set<String>) =
            DailyProgress(
                buildMap {
                    for (row in rows) {
                        val fields = row.split('|')
                        if (fields.size != 5) continue
                        val (date, mode, coins, time, ids) = fields
                        val day = date.toIntOrNull() ?: continue
                        val amount = coins.toIntOrNull() ?: continue
                        val at = time.toLongOrNull() ?: continue
                        val tracks = ids.split(',').toSet()
                        if (
                            mode in activities &&
                                amount in 0..22_000 &&
                                tracks.all(trackPattern::matches)
                        )
                            put(day, DayEntry(mode, tracks, amount, at))
                    }
                }
            )
    }
}
