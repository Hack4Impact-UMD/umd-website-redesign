import { describe, expect, it } from 'vitest';

import {
  applicationClosesAtMs,
  formatApplicationDeadline,
  isStudentApplicationOpen,
} from './applicationWindow';
import type { ApplicationStatus } from './types';

const CLOSES_AT = '2027-01-07T04:59:00.000Z';
const CLOSES_AT_MS = Date.parse(CLOSES_AT);
const A_MINUTE = 60_000;

const status = (state: ApplicationStatus['state']): ApplicationStatus =>
  state === 'open'
    ? { state, label: 'Applications are open.', applicationUrl: 'https://example.org/apply', closesAt: CLOSES_AT }
    : { state, label: 'Applications are closed.' };

describe('isStudentApplicationOpen', () => {
  // `now` is always injected so these never start failing once a date passes.
  it('is open before the CMS closing time when the state is open', () => {
    expect(isStudentApplicationOpen(status('open'), CLOSES_AT_MS - A_MINUTE)).toBe(true);
  });

  it('is closed once the closing time passes, whatever the state says', () => {
    expect(isStudentApplicationOpen(status('open'), CLOSES_AT_MS + A_MINUTE)).toBe(false);
  });

  it('treats the closing instant itself as closed', () => {
    expect(isStudentApplicationOpen(status('open'), CLOSES_AT_MS)).toBe(false);
  });

  it('treats an open state with no closing time as closed', () => {
    const noDeadline: ApplicationStatus = {
      state: 'open',
      label: 'Applications are open.',
      applicationUrl: 'https://example.org/apply',
    };
    expect(isStudentApplicationOpen(noDeadline, 0)).toBe(false);
    expect(applicationClosesAtMs(noDeadline)).toBeNull();
  });

  it.each(['closed', 'comingSoon'] as const)('stays closed for state %s', (state) => {
    expect(isStudentApplicationOpen(status(state), CLOSES_AT_MS - A_MINUTE)).toBe(false);
  });
});

describe('formatApplicationDeadline', () => {
  it('formats the instant in Eastern time', () => {
    expect(formatApplicationDeadline(CLOSES_AT_MS)).toBe('Jan 6 at 11:59 PM ET');
  });
});
