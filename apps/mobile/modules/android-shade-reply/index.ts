import { requireOptionalNativeModule } from 'expo-modules-core';
import { Platform } from 'react-native';

type AndroidShadeReply = {
  claim(key: string): Promise<boolean>;
  admitReactSocket(): boolean;
  awaitShadeReply(): Promise<void>;
};

export function getAndroidShadeReply(): AndroidShadeReply | null {
  return Platform.OS === 'android'
    ? requireOptionalNativeModule<AndroidShadeReply>('BeelineAndroidShadeReply')
    : null;
}

/** The native reply uses the phone socket only until React takes ownership. */
export function waitForNativeShadeReply(): Promise<void> | undefined {
  const native = getAndroidShadeReply();
  if (native && !native.admitReactSocket()) return native.awaitShadeReply();
}
