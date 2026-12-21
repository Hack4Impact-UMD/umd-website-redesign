import type { ApplicationStatus } from './types';

/**
 * The instant the student application closes, from the CMS
 * `applicationStatus.closesAt`, or null when there is none.
 *
 * The CMS refuses to publish an open state without a closing time, so a missing
 * or unparseable value is treated as already closed: a forgotten "Open" state
 * can never leave a dead application link live.
 */
export const applicationClosesAtMs = (status: ApplicationStatus): number | null => {
  if (status.state !== 'open' || !status.closesAt) return null;
  const time = Date.parse(status.closesAt);
  return Number.isNaN(time) ? null : time;
};

/**
 * Whether the student application is open at `now`.
 *
 * `now` is a parameter rather than an internal Date.now() call so this can be
 * asserted at fixed instants either side of the deadline. Under static
 * prerendering this runs at build time, so pages also re-check on load.
 */
export const isStudentApplicationOpen = (status: ApplicationStatus, now = Date.now()) => {
  const closesAt = applicationClosesAtMs(status);
  return closesAt !== null && now < closesAt;
};

/** "Jan 6 at 11:59 PM ET", for banners. */
export const formatApplicationDeadline = (closesAtMs: number) => {
  const date = new Date(closesAtMs);
  const day = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' }).format(date);
  const time = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' }).format(date);
  return `${day} at ${time} ET`;
};
