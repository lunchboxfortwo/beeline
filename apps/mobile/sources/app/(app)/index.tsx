import React, { useRef } from 'react';
import { useIsFocused } from '@react-navigation/native';
import BuzzChannels from './beeline/channels';

/** The signed-in root is the Room deck; deep-linked screens own their landing. */
export default function Index() {
  const focused = useIsFocused();
  const deck = useRef<React.ReactNode>(null);
  // The root pathname can precede the linked screen's route state. Activate the
  // deck when this scene is focused, then preserve its list position on Back.
  if (focused && deck.current === null) deck.current = <BuzzChannels />;
  return deck.current;
}
