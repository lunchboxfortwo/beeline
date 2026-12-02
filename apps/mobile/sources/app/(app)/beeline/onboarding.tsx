import { authPhase, observeAuth, authFailureCode } from '@/auth/auth-diagnostics';
import { beginFunnelAttempt, pendingFunnelAttempt, funnelScreen, funnelCallback } from '@/auth/signin-funnel';
import { useRepositoryOnboarding } from '@/buzz/onboarding-rollout';
import { clearPendingGoogleSignIn, resumeGoogleSignIn, runGoogleSignIn } from '@/auth/google-auth-session';
import { useLatencyRouteFrame } from '@/buzz/latency-route-hook';
import React, { useEffect, useState } from 'react';
import { Platform } from 'react-native';
import { YStack } from 'tamagui';
import { Btn, HEIGHT, T, Spinner } from '@/ui/grammar';
import { OnboardingFrame, Problem } from '@/ui/screens/onboarding/OnboardingFrame';
import { Rise } from '@/ui/screens/onboarding/Rise';
import { router } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { getRandomBytes } from 'expo-crypto';
import {
  clearOnboardingNotice,
  isSignInInFlight,
  beginSignInAttempt,
  finishSignInAttempt,
  noticeForAuthError,
  publishOnboardingNotice,
  subscribeToOnboardingNotices,
  type OnboardingNotice,
  type OnboardingStatus,
} from '@/auth/onboarding-state';
import { OidcBindError } from '@/auth/oidc-bind';
import { authSessionOptions } from '@/auth/auth-session';
import {
  clearPendingGitHubSignInState,
  cancelPendingGitHubSignIn,
  isGitHubSignInLeft,
  isPendingGitHubReconnect,
  loadPendingGitHubBindChallenge,
  recoverPendingGitHubBindChallenge,
  resumeInitialGitHubSignIn,
  runResilientGitHubSignInSession,
} from '@/auth/github-auth-session';
import { getBuzzRuntimeConfig } from '@/buzz/runtime-config';
import { BeelineMark } from '@/components/buzz/BeelineMark';
import { GitHubAccountMismatchError, monolithSession } from '@/auth/monolith-session';
import { isTauri } from '@/utils/isTauri';
import { accountSignInAvailable } from '@/auth/account-sign-in-platform';
import {
  initialAuthUrl,
  openAccountAuthSession,
  subscribeToAuthUrls,
} from '@/auth/desktop-auth-session';

WebBrowser.maybeCompleteAuthSession();

async function exchangeFunnelTicket(ticket:string, provider: 'github' | 'google' = 'github'){
  const context=await pendingFunnelAttempt().catch(()=>undefined);
  if (provider === 'google') {
    return context
      ? monolithSession.exchangeGoogleTicket(ticket, context)
      : monolithSession.exchangeGoogleTicket(ticket);
  }
  return context
    ? monolithSession.exchangeGitHubTicket(ticket, context)
    : monolithSession.exchangeGitHubTicket(ticket);
}

function randomState(): string {
  return btoa(String.fromCharCode(...getRandomBytes(32)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

const WEB_NOTICE: OnboardingNotice = {
  status: 'idle',
  title: 'NATIVE ONLY',
  message:
    'Account sign-in is available in the Android and iOS app. Web key storage is not hardened for this flow.',
  retryable: false,
};

export default function BuzzOnboarding() {
  const repositoryOnboarding = useRepositoryOnboarding();
  useEffect(() => { void funnelScreen().catch(()=>undefined); }, []);
  useLatencyRouteFrame('/beeline/onboarding', true, true);
  const canSignIn = accountSignInAvailable(Platform.OS, isTauri());
  const [status, setStatus] = useState<OnboardingStatus>('checking_device');
  const [notice, setNotice] = useState<OnboardingNotice | null>(canSignIn ? null : WEB_NOTICE);
  const [loadingAction, setLoadingAction] = useState<'google' | 'github' | null>(null);

  const enterAfterMonolithSignIn = async (_identityId: string | undefined) => {
    // Repository discovery belongs to the in-app picker. An unavailable
    // GitHub service must never hold a successfully signed-in user here.
    await authPhase('navigation_started', async () => { router.replace('/beeline/channels'); });
  };

  useEffect(
    () =>
      subscribeToOnboardingNotices((next) => {
        setStatus(next.status);
        setNotice(next);
      }),
    [],
  );

  useEffect(() => {
    if (!canSignIn) {
      setStatus('idle');
      return;
    }
    let alive = true;
    let recoveryProvider: 'google' | 'github' = 'google';
    void (async () => {
      const initialUrl = await initialAuthUrl().catch(() => null);
      // A press already running in this process owns its own callback. This
      // screen is the one expo-router routed over it when that callback
      // arrived: it must neither spend the one-use ticket a second time nor
      // race the press while it completes sign-in.
      if (isSignInInFlight()) return;
      const savedIdentityId = await monolithSession.identityId();
      if (savedIdentityId && !(await isPendingGitHubReconnect())) {
        // A process can stop after saving its session but before removing the
        // one-use OAuth continuation. The saved session wins on the next boot.
        if (alive) await enterAfterMonolithSignIn(savedIdentityId);
        return;
      }
      const googleTicket = await resumeGoogleSignIn(initialUrl);
      if (googleTicket) {
        void funnelCallback('success');
        const identityId = await exchangeFunnelTicket(googleTicket, 'google');
        await clearPendingGoogleSignIn().catch(() => undefined);
        if (alive) await enterAfterMonolithSignIn(identityId);
        return;
      }
      recoveryProvider = 'github';
      const challenge =
        (await resumeInitialGitHubSignIn(() => Promise.resolve(initialUrl), undefined, {
          signedIn: savedIdentityId !== null,
        })) ??
        (await recoverPendingGitHubBindChallenge()) ??
        (await loadPendingGitHubBindChallenge());
      if (challenge) {
        if (await isPendingGitHubReconnect()) {
          let result = 'success';
          try {
            await monolithSession.reconnectGitHubTicket(challenge.ticket);
          } catch (error) {
            result = error instanceof GitHubAccountMismatchError ? 'mismatch' : 'failed';
          }
          await clearPendingGitHubSignInState();
          if (alive)
            router.replace({
              pathname: '/beeline/settings',
              params: { githubReconnect: result },
            });
          return;
        }
        void funnelCallback('success');
        if (repositoryOnboarding) setStatus('binding');
        const identityId = await exchangeFunnelTicket(challenge.ticket);
        await clearPendingGitHubSignInState().catch(() => undefined);
        if (alive) await enterAfterMonolithSignIn(identityId);
        return;
      }
      if (savedIdentityId) {
        if (alive) router.replace('/beeline/channels');
      }
    })()
      .catch((error: unknown) => {
        observeAuth({ name: 'auth_failed', phase: 'recovery_started', code: authFailureCode(error,'recovery_started'), outcome: 'failed' });
        if (!alive) return;
        const next = noticeForAuthError(error, recoveryProvider);
        setNotice(next);
        setStatus(next.status);
      })
      .finally(() => {
        if (alive) setStatus((current) => (current === 'checking_device' ? 'idle' : current));
      });
    return () => {
      alive = false;
    };
  }, [canSignIn]);

  const handleGoogleSignIn = async () => {
    if (!canSignIn) return;
    setLoadingAction('google');
    setStatus('opening_browser');
    clearOnboardingNotice();
    setNotice(null);
    const attempt = beginSignInAttempt();
    try {
      const funnelContext = await beginFunnelAttempt('google').catch(() => undefined);
      const ticket = await runGoogleSignIn({
        platform: Platform.OS,
        signal: attempt.signal,
        onBrowserClosed: () => {
          if (attempt.signal.aborted) return;
          setLoadingAction(null);
          setStatus('idle');
        },
        funnelContext,
        state: randomState(),
        recoveryToken: randomState(),
        openAuthSession: (url, redirect) =>
          openAccountAuthSession(url, redirect, authSessionOptions(Platform.OS, redirect, 'google')),
        subscribeToUrls: subscribeToAuthUrls,
      });
      if (attempt.signal.aborted) return;
      setLoadingAction('google');
      void funnelCallback('success');
      const identityId = await exchangeFunnelTicket(ticket, 'google');
      if (attempt.signal.aborted) return;
      await clearPendingGoogleSignIn().catch(() => undefined);
      await enterAfterMonolithSignIn(identityId);
    } catch (error) {
      if (attempt.signal.aborted) return;
      const cancelled = error instanceof OidcBindError && ['browser_canceled', 'oidc_denied'].includes(error.code);
      void funnelCallback(cancelled ? 'cancelled' : 'error', cancelled ? undefined : 'exchange_failed');
      if (cancelled) {
        setStatus('idle');
        return;
      }
      observeAuth({ name: 'notice_shown', code: authFailureCode(error,'callback_validated'), outcome: 'failed' });
      const next = noticeForAuthError(
        error instanceof OidcBindError
          ? error
          : new OidcBindError('exchange_failed', 'Google sign-in could not finish. Try again.'),
        'google',
      );
      setStatus(next.status);
      setNotice(next);
      publishOnboardingNotice(next);
    } finally {
      if (!attempt.signal.aborted) {
        finishSignInAttempt(attempt);
        setLoadingAction(null);
      }
    }
  };

  const handleSignIn = async () => {
    if (!canSignIn) return;
    setLoadingAction('github');
    setStatus('opening_browser');
    clearOnboardingNotice();
    setNotice(null);
    const attempt = beginSignInAttempt();
    let startedState: string | undefined;
    try {
      const funnelContext=await beginFunnelAttempt('github').catch(()=>undefined);
      const runtime = getBuzzRuntimeConfig();
      const state = randomState();
      startedState = state;
      const challenge = await runResilientGitHubSignInSession({
        platform: Platform.OS,
        signal: attempt.signal,
        onBrowserClosed: () => {
          if (attempt.signal.aborted) return;
          setLoadingAction(null);
          setStatus('idle');
        },
        state,
        recoveryToken: randomState(),
        funnelContext,
        runtime,
        openAuthSession: (authorizationUrl, redirectUri) =>
          openAccountAuthSession(
            authorizationUrl,
            redirectUri,
            authSessionOptions(Platform.OS, redirectUri),
          ),
        subscribeToUrls: subscribeToAuthUrls,
      });
      if (attempt.signal.aborted) return;
      setLoadingAction('github');
      void funnelCallback('success');
      if (repositoryOnboarding) setStatus('binding');
      const identityId = await exchangeFunnelTicket(challenge.ticket);
      if (attempt.signal.aborted) return;
      await clearPendingGitHubSignInState().catch(() => undefined);
      await enterAfterMonolithSignIn(identityId);
    } catch (error) {
      if (attempt.signal.aborted) return;
      const cancelled=error instanceof OidcBindError && ['browser_canceled','github_denied','oidc_denied'].includes(error.code);
      void funnelCallback(cancelled?'cancelled':'error',cancelled?undefined:error instanceof OidcBindError && error.code==='offline'?'offline':'unknown');
      // Leaving the GitHub page is not a failure: free the buttons without a notice.
      if (isGitHubSignInLeft(error)) {
        setStatus('idle');
        void cancelPendingGitHubSignIn(undefined, undefined, startedState).catch(() => undefined);
        return;
      }
      await cancelPendingGitHubSignIn(undefined, undefined, startedState).catch(() => undefined);
      const next = noticeForAuthError(error, 'github');
      observeAuth({name:'notice_shown',code:authFailureCode(error,'callback_validated'),outcome:'failed'});
      setStatus(next.status);
      setNotice(next);
      publishOnboardingNotice(next);
    } finally {
      if (!attempt.signal.aborted) {
        finishSignInAttempt(attempt);
        setLoadingAction(null);
      }
    }
  };

  // Offline, the one action is the person's own retry; nothing retries for them.
  const signInLabel = notice?.status === 'offline' ? 'Try again' : 'Continue with GitHub';
  const entryBusy = status === 'checking_device' || status === 'binding';
  const noticeLine = notice ? <Problem title={notice.title} message={notice.message} testID="onboarding-notice" /> : null;

  return (
    <OnboardingFrame
      center
      testID="onboarding-welcome"
      footer={
        <>
          {noticeLine}
          {canSignIn ? (
            <>
              {/* A press in flight never disables either provider: a fresh
                  press starts a fresh attempt (onboarding-state.ts). */}
              <Btn
                kind="primary"
                label={signInLabel}
                minHeight={HEIGHT.primary}
                borderRadius="sm"
                testID="onboarding-github-sign-in"
                disabled={entryBusy}
                onPress={() => void handleSignIn()}
              >
                {loadingAction === 'github' || status === 'checking_device'
                  ? <Spinner color="primaryInk" />
                  : signInLabel}
              </Btn>
              <Btn
                label="Continue with Google"
                minHeight={HEIGHT.primary}
                borderRadius="sm"
                testID="onboarding-google-sign-in"
                disabled={entryBusy}
                onPress={() => void handleGoogleSignIn()}
              >
                {loadingAction === 'google' ? <Spinner color="ink" /> : 'Continue with Google'}
              </Btn>
            </>
          ) : null}
        </>
      }
    >
      <Rise>
        <YStack alignItems="center" gap="5" testID="welcome-brand-stack">
          <BeelineMark size={72} tight />
          <YStack alignItems="center" gap="2">
            <T v="title" testID="onboarding-wordmark">beeline.</T>
            <T v="body" color="secondary" textAlign="center" testID="onboarding-tagline">workspace for all intelligence</T>
          </YStack>
        </YStack>
      </Rise>
    </OnboardingFrame>
  );
}
