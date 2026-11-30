# Speaking status line (Stone light)

The shipped `TurnProgressLine` and `VoiceBar` mounted with the Stone light theme
in a web preview (react-native-web, 412px wide). Fixture data stands in for the
call; no production Room or live call is connected.

| State | Screenshot |
| --- | --- |
| Agent working, not speaking (unchanged) | ![working](working.png) |
| Agent speaking while work runs: still voice glyph, "· working" timer, Stop | ![speaking while working](speaking-working.png) |
| Agent speaking, no work running | ![speaking](speaking.png) |

In every state the call bar keeps the caller's microphone waveform, then mute
and end. The agent's speech shows only on the status line.
