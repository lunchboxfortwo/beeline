package app.usebeeline.shadereply

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ColdShadeReplyTest {
  @Test
  fun addsThePushedAgentOnlyWithoutAVisibleMention() {
    val cases = mapOf(
      "Looks good" to "@moth Looks good",
      "Looks good @other-agent" to "Looks good @other-agent",
      "Mail a@moth.example" to "@moth Mail a@moth.example",
      "See `@other`" to "@moth See `@other`",
      "“@other”" to "@moth “@other”",
      "> @quoted\nLooks good" to "@moth\n> @quoted\nLooks good",
      "Looks good\n\nFORWARDED FROM #@other" to "@moth Looks good\n\nFORWARDED FROM #@other",
      "```\n@other\n```" to "@moth ```\n@other\n```",
    )
    for ((source, expected) in cases) assertEquals(expected, formatShadeReply(source, " @moth "))
    assertEquals("No agent", formatShadeReply("No agent", null))
  }

  @Test
  fun givesTheSocketToReactAfterTheColdReplyEnds() {
    val lease = requireNotNull(ShadeReplyAdmission.begin())
    assertNull(ShadeReplyAdmission.begin())
    assertFalse(ShadeReplyAdmission.admitReact())
    assertEquals(lease, ShadeReplyAdmission.current())
    assertFalse(lease.isCompleted)
    ShadeReplyAdmission.finish(lease)
    assertTrue(lease.isCompleted)
    assertTrue(ShadeReplyAdmission.admitReact())
    assertNull(ShadeReplyAdmission.begin())
  }
}
