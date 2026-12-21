import { describe, expect, it } from 'vitest';
import { normalizeContentMedia } from '../../src/mappers/content';

describe('content media normalization', () => {
  it('replaces rejected raw media instead of leaking it', () => {
    const content = normalizeContentMedia('about', {
      header: { image: 'content/%252e%252e%252fsecret.svg' },
    });
    expect(content.header.image).toBeNull();
  });

  it('normalizes optional desktop and mobile Home hero media', () => {
    const content = normalizeContentMedia('home', {
      hero: {
        slides: [
          {
            image: 'content/content_home/main/hero-slides/desktop.webp',
            mobileImage: 'content/content_home/main/hero-slides/mobile.webp',
          },
        ],
      },
    });

    expect(content.hero.slides[0]).toMatchObject({
      image: '/api/media/content/content_home/main/hero-slides/desktop.webp',
      mobileImage: '/api/media/content/content_home/main/hero-slides/mobile.webp',
    });
  });
});

describe('student application deadline', () => {
  it('serializes a Firestore Timestamp closesAt to an ISO string', async () => {
    const { Timestamp } = await import('firebase-admin/firestore');
    const content = normalizeContentMedia('apply/student', {
      applicationStatus: {
        state: 'open',
        label: 'Applications are open.',
        closesAt: Timestamp.fromDate(new Date('2027-01-06T23:59:00-05:00')),
      },
    });
    expect(content.applicationStatus.closesAt).toBe('2027-01-07T04:59:00.000Z');
  });

  it('leaves a missing closesAt absent', () => {
    const content = normalizeContentMedia('apply/student', {
      applicationStatus: { state: 'closed', label: 'Closed' },
    });
    expect(content.applicationStatus.closesAt).toBeUndefined();
  });
});
