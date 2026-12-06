import { useLatencyRouteFrame } from '@/buzz/latency-route-hook';
import React from 'react';
import { useLocalSearchParams } from 'expo-router';
import { useURL } from 'expo-linking';
import { ReviewSignIn } from '@/components/ReviewSignIn';
import { signInWithReviewCode } from '@/auth/review-sign-in';
import { parseReviewOnceCode } from '@/buzz/review-link';

/**
 * Single-use review links (`beeline://review/once/<code>`), minted by the
 * server from the reusable review secret so release checks never handle that
 * secret. Signs in as the same review identity; a used code is refused.
 */
export default function ReviewCodeSignIn() {
  useLatencyRouteFrame('/review/once/[code]');
  const { code: routeCode } = useLocalSearchParams<{ code?: string | string[] }>();
  const incomingUrl = useURL();
  const code = parseReviewOnceCode(routeCode) ?? parseReviewOnceCode(incomingUrl ?? undefined);
  return <ReviewSignIn credential={code} signIn={signInWithReviewCode} />;
}
