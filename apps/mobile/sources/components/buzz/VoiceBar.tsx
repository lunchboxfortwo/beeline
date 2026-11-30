import { ErrorBanner } from '@/components/buzz/ErrorBanner';
import * as React from 'react';
import { Card, XStack } from 'tamagui';
import { AudioLines, Mic, MicOff, Square } from 'lucide-react-native';
import { Btn, Glyph, HEIGHT, T } from '@/ui/grammar';
import { Waveform } from '@/ui/screens/composer/Waveform';
import { SurfaceGlyphLoader } from './SurfaceGlyphLoader';
import type { VoiceCallState } from '@/buzz/use-voice-call';

/** The call's own line: Listening or muted (a warning or error in its place), then mute and end. */
export function VoiceBar({ voice, testIDPrefix = 'chat' }: {
  voice: VoiceCallState; testIDPrefix?: string;
}) {
  const warning = voice.endingWarning ?? voice.budgetWarning;
  const speaker = voice.speaker ? voice.agents.find(a => a.pubkey === voice.speaker)?.name ?? 'Agent' : null;
  const state = speaker ? `${speaker} speaking` : voice.muted ? 'Microphone muted' : 'Listening';
  return (
    <Card backgroundColor="raised" padding="1" testID="voice-bar">
      <XStack gap="1" alignItems="center" minHeight={HEIGHT.control}>
        <XStack flex={1} minWidth={0} gap="2" alignItems="center" paddingLeft="2" aria-label={state} testID="voice-waveform">
          {voice.connecting ? <SurfaceGlyphLoader compact testID="voice-startup-loader" />
            : warning ? <T v="meta" color="needsYou" numberOfLines={1} aria-live="polite" testID="conversation-tip">{warning}</T>
              : voice.error ? <ErrorBanner inline title={voice.error} titleTestID={voice.quotaExhausted ? 'voice-quota-error' : 'voice-connection-error'} />
                : speaker ? <><Glyph icon={AudioLines} accent /><T v="meta" color="secondary" numberOfLines={1}>{state}</T></>
                  : <Waveform level={voice.level} live={!voice.muted} testID="voice-level-line" />}
        </XStack>
        <Btn kind="icon" label={voice.muted ? 'Unmute microphone' : 'Mute microphone'} onPress={() => void voice.toggleMute()}
          disabled={voice.connecting || voice.quotaExhausted} accessibilityState={{ selected: voice.muted }} testID={`${testIDPrefix}-mic`}>
          <Glyph icon={voice.muted ? MicOff : Mic} />
        </Btn>
        <Btn kind="icon" label="End call" onPress={() => void voice.end()} testID="voice-mic">
          <Glyph icon={Square} />
        </Btn>
      </XStack>
    </Card>
  );
}
