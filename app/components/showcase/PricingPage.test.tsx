// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as z from 'zod/mini';
import type { CloudflareAuthSession } from '~/lib/.server/auth';
import { refreshSession } from '~/lib/auth-client';
import { PricingPage } from './PricingPage';

const signedInSession: CloudflareAuthSession = {
  session: { id: 'session-1', userId: 'user-1', expiresAt: Date.now() + 86_400_000, createdAt: Date.now() },
  user: { id: 'user-1', name: 'Sam', email: 'sam@acme.com', image: null, username: 'sam' },
  context: null,
  contexts: [],
};

let root: Root | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  window.history.replaceState(null, '', '/pricing');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(null)),
  );
});

afterEach(async () => {
  if (root) {
    await act(async () => root?.unmount());
    root = undefined;
  }
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function renderPricing(initialStripeEnabled: boolean) {
  await refreshSession();
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <PricingPage initialStripeEnabled={initialStripeEnabled} /> }),
    history: createMemoryHistory(),
  });
  await router.load();
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root?.render(<RouterProvider router={router} />));
}

describe('PricingPage', () => {
  it('renders Community ($0), Starter ($5), Pro ($20), and Scale ($50) tiers with direct Google sign-in CTAs when Stripe is enabled', async () => {
    const startCalls: Array<{ callbackURL: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url === '/api/auth/session') {
          return Response.json(null);
        }
        if (url === '/api/auth/google/start') {
          startCalls.push(z.object({ callbackURL: z.string() }).parse(JSON.parse(String(init?.body))));
          return Response.json({ error: 'redirect halted in test' }, { status: 400 });
        }
        return Response.json(null);
      }),
    );

    await renderPricing(true);

    const text = document.body.textContent ?? '';
    expect(text).toContain('Community');
    expect(text).toContain('$0');
    expect(text).toContain('Starter');
    expect(text).toContain('$5');
    expect(text).toContain('Pro');
    expect(text).toContain('$20');
    expect(text).toContain('Scale');
    expect(text).toContain('$50');
    expect(text).toContain('50M');
    expect(text).toContain('25 GB');
    expect(text).toContain('15 / app');
    expect(text).toContain('Databases & file uploads');
    expect(text).toContain('7-day free trial');
    expect(text).toContain('No card required');
    expect(text).toContain('Start free trial');
    expect(text).toContain('Get Starter');
    expect(text).toContain('Get Pro');
    expect(text).toContain('Get Scale');
    expect(text).toContain('Do I keep my apps if I cancel?');
    expect(text).not.toContain('—');
    expect(document.querySelector('a[href="/sign-in"]')).toBeNull();

    const trialBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Start free trial');
    expect(trialBtn).toBeDefined();
    await act(async () => trialBtn!.click());
    expect(startCalls).toEqual([{ callbackURL: `${window.location.origin}/` }]);
  });

  it('auto-launches checkout when returning from Google sign-in with ?checkout=scale', async () => {
    window.history.replaceState(null, '', '/pricing?checkout=scale');
    const checkoutPlans: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url === '/api/auth/session') {
          return Response.json(signedInSession);
        }
        if (url === '/api/billing/status') {
          return Response.json({
            tier: 'none',
            limits: {
              tier: 'none',
              label: 'Community',
              priceMonthlyUsd: null,
              canHost: false,
              maxProjects: 0,
              maxDeploysPerDay: 0,
              allowAddons: false,
            },
            usage: { projectCount: 0, deploysToday: 0 },
            invited: false,
            isOperator: false,
            stripeEnabled: true,
            subscription: null,
          });
        }
        if (url === '/api/billing/checkout') {
          const body = z.object({ plan: z.string() }).parse(JSON.parse(String(init?.body)));
          checkoutPlans.push(body.plan);
          return Response.json({ error: 'checkout halted in test' }, { status: 400 });
        }
        return Response.json(null);
      }),
    );

    await renderPricing(true);
    await vi.waitFor(() => {
      expect(checkoutPlans).toEqual(['scale']);
    });
    expect(window.location.search).toBe('');
  });

  it('shows invite-only beta messaging honestly when Stripe is not yet configured', async () => {
    await renderPricing(false);

    const text = document.body.textContent ?? '';
    expect(text).toContain('Invite-only beta; checkout opening soon');
  });
});
