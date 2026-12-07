import { useLatencyRouteFrame } from '@/buzz/latency-route-hook';
import React from 'react';
import { useLocalSearchParams } from 'expo-router';
import { useURL } from 'expo-linking';
import { ReviewSignIn } from '@/components/ReviewSignIn';
import { signInWithReviewSecret } from '@/auth/review-sign-in';
import { parseReviewSecret } from '@/buzz/review-link';

/**
 * The store-reviewer landing route. Both `https://usebeeline.app/review/<secret>`
 * and the association-independent `beeline://review/<secret>` resolve here.
 *
 * Nothing inside the app links here, so the app gains no control and no
 * ordinary user ever sees this screen.
 */
export default function ReviewSecretSignIn() {
  useLatencyRouteFrame('/review/[secret]');
  const { secret: routeSecret } = useLocalSearchParams<{ secret?: string | string[] }>();
  const incomingUrl = useURL();
  const secret = parseReviewSecret(routeSecret) ?? parseReviewSecret(incomingUrl ?? undefined);
  return <ReviewSignIn credential={secret} signIn={signInWithReviewSecret} />;
}
