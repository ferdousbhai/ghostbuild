import { createFileRoute } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';
import { env } from 'cloudflare:workers';
import { PricingPage } from '~/components/showcase/PricingPage';
import { readStripeConfig } from '~/lib/.server/hosting/stripe';
import { createPublicPageHead } from '~/lib/social-meta';

const loadPricingConfig = createServerFn({ method: 'GET' }).handler(() => {
  return { stripeEnabled: readStripeConfig(env).configured };
});

export const Route = createFileRoute('/pricing')({
  loader: () => loadPricingConfig(),
  head: () =>
    createPublicPageHead({
      title: 'Pricing | GhostBuild',
      description:
        'Simple hosting for apps you make with your own AI: 7-day free trial with no card required, then $5/mo Starter, $20/mo Pro, or $50/mo Scale.',
      path: '/pricing',
    }),
  component: PricingRoute,
});

function PricingRoute() {
  const { stripeEnabled } = Route.useLoaderData();
  return <PricingPage initialStripeEnabled={stripeEnabled} />;
}
