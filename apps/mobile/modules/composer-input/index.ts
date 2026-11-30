import { requireOptionalNativeModule } from 'expo-modules-core';

export function getComposerInput() {
  return requireOptionalNativeModule<{ replaceText(tag: number, text: string): number | null }>('ComposerInput');
}
