import React, { useEffect } from 'react';
import { YStack } from 'tamagui';
import { router } from 'expo-router';
import { Button } from '@/components/buzz/Button';
import { PageLoader } from '@/ui/PageLoader';
import { T } from '@/ui/grammar';

/**
 * The review-link landing: signs the device in as the review identity with
 * the link's credential and hands it to the Room deck. Anything the server
 * refuses stays here with a useful error and a route back to sign-in.
 */
export function ReviewSignIn({
  credential,
  signIn,
}: {
  credential: string | null;
  signIn: (credential: string) => Promise<string>;
}) {
  const [failure, setFailure] = React.useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (!credential) {
        setFailure('This review link is malformed. Request a fresh link and open it again.');
        return;
      }
      try {
        await signIn(credential);
        if (!cancelled) router.replace('/beeline/channels');
      } catch {
        if (!cancelled)
          setFailure('This review link is invalid or expired. Request a fresh link and try again.');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [credential, signIn]);

  return (
    <YStack flex={1} alignItems="center" justifyContent="center" backgroundColor="canvas">
      {failure ? (
        <YStack accessibilityRole="alert" width="100%" maxWidth={440} paddingHorizontal="6" testID="review-sign-in-error">
          <T v="title" textAlign="center">Review sign-in failed</T>
          <T v="body" color="secondary" marginVertical="6" textAlign="center">{failure}</T>
          <Button
            label="Return to sign in"
            onPress={() => router.replace('/beeline/onboarding')}
            variant="secondary"
          />
        </YStack>
      ) : (
        <>
          <PageLoader testID="review-signin-loader" />
          <T v="meta" color="secondary" marginTop="4">signing in…</T>
        </>
      )}
    </YStack>
  );
}
