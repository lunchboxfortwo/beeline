import { expect, it } from 'vitest';
import {
  AGENT_SIGN_IN_KINDS,
  AGENT_SIGN_IN_SERVICE_LABELS,
  isAgentSignInHarness,
} from './agent-sign-in.js';

it('offers a Google Antigravity paste-code sign-in', () => {
  expect(isAgentSignInHarness('antigravity')).toBe(true);
  expect(AGENT_SIGN_IN_SERVICE_LABELS.antigravity).toBe('Google Antigravity');
  expect(AGENT_SIGN_IN_KINDS.antigravity).toBe('paste-code');
});
