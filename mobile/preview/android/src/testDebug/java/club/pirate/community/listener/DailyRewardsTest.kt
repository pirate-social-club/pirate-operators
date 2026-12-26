package club.pirate.community.listener

import org.junit.Assert.*
import org.junit.Test

class DailyRewardsTest {
    @Test
    fun learningDayAndWeek() {
        val start = 1793552400L
        assertEquals(-1, learningDay(start - 1))
        assertEquals(0, learningDay(start))
        assertEquals(0, learningDay(start + 86399))
        assertEquals(1, learningDay(start + 86400))
        assertEquals(
            listOf(true, false, true, false, false, false, false),
            marks(setOf(6, 7, 9), 9),
        )
        assertEquals(listOf(false, false, false, false, false, false, true), marks(setOf(6), 6))
    }

    @Test
    fun activitiesShareOneDailyReward() {
        val first = DailyProgress().finish(14, "Study", "track1")
        val next = first.progress.finish(14, "Karaoke", "track2")
        val dance = next.progress.finish(14, "Dance", "track1")
        assertTrue(first.first)
        assertFalse(next.first)
        assertFalse(dance.first)
        assertEquals(1000, dance.progress.balance)
        assertEquals("Study", dance.progress.entries.getValue(14).activity)
        assertEquals(1, dance.progress.songStreak("track2", 14))
        assertEquals(0, dance.progress.songStreak("track3", 14))
        assertEquals(1, dance.progress.entries.size)
        assertEquals(1100, first.reward.tomorrow)
        assertEquals(first.reward, dance.reward)
        assertEquals(dance.progress, DailyProgress.restore(dance.progress.save()))
    }

    @Test
    fun bonusDaysAndStreakBreaks() {
        var state = DailyProgress()
        for (day in 1..60) {
            val result = state.finish(day, "Study", "track1")
            state = result.progress
            val reward = result.reward
            assertEquals(day, reward.streak)
            assertTrue(result.first)
            if (day == 6) assertEquals(6600, reward.tomorrow)
            if (day == 7) {
                assertEquals(6600, reward.amount)
                assertEquals(5000, reward.bonus)
                assertEquals(1700, reward.tomorrow)
                assertEquals(30, reward.nextDay)
            }
            if (day == 11 || day == 15) assertEquals(2000, reward.amount)
            if (day == 29) assertEquals(22000, reward.tomorrow)
            if (day == 30 || day == 60) assertEquals(22000, reward.amount)
        }
        assertEquals(60, state.streak(61))
        assertEquals(0, state.streak(62))
        val fresh = state.finish(62, "Dance", "track2")
        assertEquals(1, fresh.reward.streak)
        assertEquals(1000, fresh.reward.amount)
        assertEquals(0, fresh.progress.songStreak("track1", 62))
        assertEquals(fresh.progress.balance, DailyProgress.restore(fresh.progress.save()).balance)
    }

    @Test
    fun unavailableAndEmptyCases() {
        val empty = DailyProgress().finish(0, "Karaoke", "track1", pool = 999)
        assertEquals(0, empty.progress.balance)
        assertTrue(empty.reward.empty)
        assertFalse(empty.progress.finish(0, "Study", "track1").first)
        assertEquals(2, empty.progress.finish(1, "Study", "track1").reward.streak)
        assertEquals(DailyProgress(), DailyProgress.restore(setOf("bad entry", "1|Not a mode|123")))
    }
}
