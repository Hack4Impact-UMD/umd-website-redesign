import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import ApplicationStatusBanner from './ApplicationStatusBanner';

describe('ApplicationStatusBanner', () => {
  it('links only a verified open application URL', () => {
    render(
      <ApplicationStatusBanner
          status={{
            state: 'open',
            label: 'Applications are open.',
            applicationUrl: 'https://apply.example.org/current',
          }}
        />,
    );

    expect(screen.getByRole('link', { name: 'Apply now' })).toHaveAttribute(
      'href',
      'https://apply.example.org/current',
    );
  });

  it('shows the closing deadline in Eastern time when one is set', () => {
    render(
      <ApplicationStatusBanner
        status={{
          state: 'open',
          label: 'Applications are now open.',
          applicationUrl: 'https://apply.example.org/current',
          closesAt: '2027-01-07T04:59:00.000Z',
        }}
      />,
    );

    expect(screen.getByRole('status')).toHaveTextContent(
      'Applications are now open. Apply by Jan 6 at 11:59 PM ET. Apply now',
    );
  });

  it('shows a closed state without an application link', () => {
    render(
      <ApplicationStatusBanner
          status={{ state: 'closed', label: 'Applications are currently closed.' }}
        />,
    );

    expect(screen.getByRole('status')).toHaveTextContent('Applications are currently closed.');
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
});
