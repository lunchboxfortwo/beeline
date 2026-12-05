package app.usebeeline.shadereply

private val forwardCaption = Regex("\\n\\nFORWARDED FROM #[^\\n]+$")
private val fencedCode = Regex("```[\\s\\S]*?(?:```|$)")
private val inlineCode = Regex("`[^`\\n]*`")
private val doubleQuotes = Regex("\"[^\"\\n]*\"|“[^”\\n]*”")
private val mention = Regex("@[\\p{L}\\p{M}\\p{N}_]+(?:[.-][\\p{L}\\p{M}\\p{N}_]+)*")
private val mentionCharacter = Regex("[\\p{L}\\p{M}\\p{N}_.-]")

internal fun jsWhitespace(char: Char): Boolean =
  char in '\u0009'..'\u000d' || char in '\u2000'..'\u200a' ||
    char in " \u00a0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff"

private fun isMentionCharacter(codePoint: Int): Boolean =
  mentionCharacter.matches(String(Character.toChars(codePoint)))

internal fun formatShadeReply(text: String, agentHandle: String?): String {
  val handle = agentHandle.orEmpty().trim(::jsWhitespace).removePrefix("@")
  if (handle.isEmpty()) return text
  val visible = forwardCaption.replace(text, "")
    .let { fencedCode.replace(it) { block -> block.value.map { char -> if (char == '\n') '\n' else ' ' }.joinToString("") } }
    .let { inlineCode.replace(it) { span -> " ".repeat(span.value.length) } }
    .let { doubleQuotes.replace(it) { span -> " ".repeat(span.value.length) } }
  val hasMention = mention.findAll(visible).any { match ->
    val start = match.range.first
    val lineStart = visible.lastIndexOf('\n', start - 1) + 1
    if (visible.substring(lineStart, start).trimStart(::jsWhitespace).startsWith(">")) return@any false
    if (start > 0 && isMentionCharacter(visible.codePointBefore(start))) return@any false
    var tail = match.range.last + 1
    while (tail < visible.length && visible[tail] in ".-") tail++
    tail == match.range.last + 1 || tail == visible.length || !isMentionCharacter(visible.codePointAt(tail))
  }
  if (hasMention) return text
  return if (text.trimStart(::jsWhitespace).startsWith(">")) "@$handle\n$text" else "@$handle $text"
}
