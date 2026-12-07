import { expect, it } from 'vitest';
import { parseReviewOnceCode, parseReviewSecret } from './review-link';

const CODE = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCde';

it.each([
  [CODE, CODE],
  [`beeline://review/once/${CODE}`, CODE],
  [`https://web.usebeeline.app/review/once/${CODE}`, CODE],
  [`https://usebeeline.app/review/once/${CODE}/`, CODE],
  ['beeline://review/once/short', null],
  [`beeline://join/once/${CODE}`, null],
  [`https://usebeeline.app/review/${CODE}`, null],
  [undefined, null],
])('reads the single-use review code in %s', (input, expected) => {
  expect(parseReviewOnceCode(input)).toBe(expected);
});

it('never reads a single-use link as the reusable secret', () => {
  expect(parseReviewSecret(`beeline://review/once/${CODE}`)).toBeNull();
  expect(parseReviewSecret(`https://usebeeline.app/review/once/${CODE}`)).toBeNull();
});
