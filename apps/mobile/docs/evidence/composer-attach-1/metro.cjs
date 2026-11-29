// Composer-attach-1 proof resolver: the product Metro config, with expo-router
// replaced by an inert router, and React Navigation's useFocusEffect run as a
// plain effect, so the send hook and composer mount without the app's
// navigation tree.
const fs = require('fs');
const path = require('path');
const config = require('../../../metro.config');
const scratch = path.resolve(__dirname, '../../../.scratch/composer-attach-1');
const routerShim = path.join(scratch, 'expo-router.js');
const navigationShim = path.join(scratch, 'react-navigation-native.js');
fs.mkdirSync(scratch, { recursive: true });
fs.writeFileSync(routerShim, 'export const router = { canDismiss: () => false, dismissAll() {}, replace() {}, push() {}, navigate() {} };\n');
fs.writeFileSync(navigationShim, [
  "import { useEffect } from 'react';",
  "export * from '@react-navigation/native';",
  'export function useFocusEffect(effect) { useEffect(effect, [effect]); }',
  '',
].join('\n'));
const original = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, name, platform) => {
  if (name === 'expo-router') return { type: 'sourceFile', filePath: routerShim };
  if (name === '@react-navigation/native' && context.originModulePath !== navigationShim)
    return { type: 'sourceFile', filePath: navigationShim };
  return (original ?? context.resolveRequest)(context, name, platform);
};
module.exports = config;
