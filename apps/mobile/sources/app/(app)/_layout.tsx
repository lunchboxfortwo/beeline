import { watchSessionRequired } from '@/auth/session-required';
import { router, Stack, usePathname } from 'expo-router';
import 'react-native-reanimated';
import * as React from 'react';
import { YStack, useTheme, useThemeName } from 'tamagui';
import { statusBarStyleForTheme } from '@/components/StatusBarProvider';
import { ConnectionStatus } from '@/components/buzz/ConnectionStatus';
import { CornerOpenToast } from '@/components/buzz/CornerOpenToast';
import { PhoneTabScreen } from '@/ui/shell/PhoneTabScreen';
import { WorkspaceTabShell } from '@/ui/shell/WorkspaceTabShell';
import { useRememberLastPage } from '@/navigation/use-remember-last-page';

/** @public Expo Router consumes this named export through its filesystem convention. */
export const unstable_settings = {
  initialRouteName: 'index',
};

function SessionRequired() {
  const pathname = usePathname();
  const pathnameRef = React.useRef(pathname);
  pathnameRef.current = pathname;
  // Review redemption deliberately signs out the old identity before exchange.
  // That intermediate removal must not navigate away from its own sign-in UI.
  React.useEffect(() => watchSessionRequired(
    () => router.replace('/beeline/onboarding'), undefined,
    () => !pathnameRef.current.startsWith('/review/'),
  ), [pathname]);
  return null;
}

// The route subscription stays in a leaf. In the layout it re-rendered the
// stack, and every screen in it, after each navigation had already rendered.
function RememberLastPage() {
  useRememberLastPage();
  return null;
}

const renderWorkspaceLayout: NonNullable<React.ComponentProps<typeof Stack>['layout']> = ({ state, children }) => (
  <WorkspaceTabShell routePath={`/${state.routes[state.index]?.name ?? ''}`}>{children}</WorkspaceTabShell>
);

// The stack calls screenLayout while building descriptors. Render the component
// inside the scene so it reads the workspace shell's height providers.
const renderPhoneTabScreen = (props: React.ComponentProps<typeof PhoneTabScreen>) => <PhoneTabScreen {...props} />;

export default function RootLayout() {
  const t = useTheme();
  const dark = useThemeName().startsWith('dark');
  const canvas = t.canvas?.val;

  return (
    <YStack flex={1} backgroundColor="canvas">
      <SessionRequired />
      <RememberLastPage />
      <ConnectionStatus>
      <Stack
        initialRouteName="index"
        layout={renderWorkspaceLayout}
        screenLayout={renderPhoneTabScreen}
        screenOptions={{
          // Status bar glyphs follow the app theme: dark icons over Bone,
          // light icons over Obsidian, on every platform the stack runs on.
          // Per-screen overrides were dropped — the theme is the one author.
          statusBarStyle: statusBarStyleForTheme({ dark }),
          // Every screen draws the shared PageHeader itself (docs/DESIGN.md →
          // Components); the stack never renders a header of its own.
          headerShown: false,
          contentStyle: { backgroundColor: canvas },
        }}
      >
        <Stack.Screen
          name="index"
          options={{
            // The saved deck is now this route; preserve its launch presentation.
            animation: 'none',
            headerShown: false,
            headerTitle: '',
          }}
        />
        {/* Beeline identity screens. The legacy callback routes remain during migration. */}
        <Stack.Screen
          name="beeline/onboarding"
          options={{
            headerShown: false,
          }}
        />
        <Stack.Screen name="buzz/github-callback" options={{ headerShown: false }} />
        <Stack.Screen name="buzz/github-installation" options={{ headerShown: false }} />
        <Stack.Screen name="beeline/github-callback" options={{ headerShown: false }} />
        <Stack.Screen name="beeline/github-installation" options={{ headerShown: false }} />
        <Stack.Screen
          name="beeline/channels"
          options={{
            // The launch landing replaces into this screen; an entrance fade
            // can expose a blank frame before its loader or Room list appears.
            animation: 'none',
            headerShown: false,
            contentStyle: { backgroundColor: canvas },
          }}
        />
        {/* The four tab roots change in place: no slide, the shell's header and bar stay. */}
        <Stack.Screen
          name="beeline/tray"
          options={{
            animation: 'none',
            headerShown: false,
            contentStyle: { backgroundColor: canvas },
          }}
        />
        <Stack.Screen
          name="beeline/community"
          options={{
            headerShown: false,
          }}
        />
        <Stack.Screen name="beeline/create-workspace" options={{ headerShown: false }} />
        <Stack.Screen name="beeline/human-profile" options={{ headerShown: false }} />
        <Stack.Screen name="beeline/agent-profile" options={{ headerShown: false }} />
        <Stack.Screen
          name="beeline/members"
          options={{
            headerShown: false,
          }}
        />
        <Stack.Screen name="beeline/people" options={{ animation: 'none', headerShown: false }} />
        <Stack.Screen
          name="beeline/settings/index"
          options={{
            animation: 'none',
            headerShown: false,
          }}
        />
        <Stack.Screen
          name="beeline/settings/identity"
          options={{
            headerShown: false,
          }}
        />
        <Stack.Screen
          name="beeline/settings/workspace"
          options={{
            headerShown: false,
          }}
        />
        {/* Routines draws the shared PageHeader. */}
        <Stack.Screen
          name="beeline/settings/schedules"
          options={{
            headerShown: false,
          }}
        />
        <Stack.Screen name="beeline/settings/schedule" options={{ headerShown: false }} />
        <Stack.Screen name="beeline/settings/subscription" options={{ headerShown: false }} />
        {/* A workflow run's state graph draws the shared PageHeader (corner over workflow). */}
        <Stack.Screen name="beeline/workflow-run" options={{ headerShown: false }} />
        <Stack.Screen name="beeline/workflow" options={{ headerShown: false }} />
        <Stack.Screen name="beeline/settings/workflows" options={{ headerShown: false }} />
        {/* Workbench and its tool/key pages draw the shared PageHeader
            (Settings over Workbench, Workbench over the tool or key name). */}
        <Stack.Screen
          name="beeline/settings/workbench"
          options={{
            headerShown: false,
          }}
        />
        <Stack.Screen
          name="beeline/settings/workbench/connection"
          options={{ headerShown: false }}
        />
        <Stack.Screen name="beeline/settings/workbench/wallet" options={{ headerShown: false }} />
        <Stack.Screen name="beeline/settings/workbench/wallet-send" options={{ headerShown: false }} />
        <Stack.Screen
          name="beeline/settings/workbench/wallet-receive"
          options={{ headerShown: false }}
        />
        <Stack.Screen name="beeline/settings/workbench/connect" options={{ headerShown: false }} />
        <Stack.Screen
          name="beeline/settings/workbench/connect-app"
          options={{ headerShown: false }}
        />
        <Stack.Screen name="beeline/settings/workbench/app" options={{ headerShown: false }} />
        {/* The Squire sign-in browser renders as an overlay card over the
            connect screen — most of the screen, never full-bleed, with the
            underlying screen frosted behind it. */}
        <Stack.Screen
          name="beeline/settings/workbench/connect-signin"
          options={{ headerShown: false, presentation: 'transparentModal' }}
        />
        <Stack.Screen
          name="beeline/chat/[channelId]"
          options={{
            headerShown: false,
            animation: 'none',
            contentStyle: { backgroundColor: canvas },
          }}
        />
        <Stack.Screen
          name="join/[token]"
          options={{
            headerShown: false,
          }}
        />
        {/* The store-reviewer links' landing route. No in-app control opens it. */}
        <Stack.Screen
          name="review/[secret]"
          options={{
            headerShown: false,
          }}
        />
        <Stack.Screen
          name="review/once/[code]"
          options={{
            headerShown: false,
          }}
        />
        <Stack.Screen
          name="settings/index"
          options={{
            headerShown: false,
          }}
        />
        <Stack.Screen
          name="changelog"
          options={{
            headerShown: false,
          }}
        />
        <Stack.Screen name="artifact-viewer" options={{ headerShown: false }} />
        <Stack.Screen name="text-selection" options={{ headerShown: false }} />
      </Stack>
      </ConnectionStatus>
      {/* One corner-open notice over every screen: pending, or a failed action with Retry. */}
      <CornerOpenToast />
    </YStack>
  );
}
