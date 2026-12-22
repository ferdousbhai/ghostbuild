import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { Button } from '@ui/Button';
import { LinkButton } from '~/components/ui/LinkButton';
import { loadBillingStatus, openBillingPortal, startHostingCheckout, type BillingStatus } from '~/lib/billing-api';
import { authClient, signInWithGoogle } from '~/lib/auth-client';
import { trackFunnelEvent } from '~/lib/funnel';
import type { PaidHostingPlan } from '~/lib/hosting-plans';
import { messageOf } from '~/lib/json-request';
import { toast } from '~/lib/toast';
import { ShowcaseShell } from './ShowcaseShell';

const PLANS = [
  {
    id: 'starter' as const,
    name: 'Starter',
    price: '$5',
    cadence: '/ month',
    tagline: 'For personal pages, portfolios, and simple apps.',
    specs: [
      { label: 'Apps', value: '3' },
      { label: 'Visits / mo', value: '1M' },
      { label: 'Storage', value: '1 GB' },
      { label: 'Updates / day', value: '10' },
      { label: 'Collaborators', value: '1 / app' },
      { label: 'Includes', value: 'Websites & simple apps' },
    ],
  },
  {
    id: 'pro' as const,
    name: 'Pro',
    price: '$20',
    cadence: '/ month',
    highlighted: true,
    tagline: 'For apps with saved data, logins, and file uploads.',
    specs: [
      { label: 'Apps', value: '20' },
      { label: 'Visits / mo', value: '10M' },
      { label: 'Storage', value: '5 GB' },
      { label: 'Updates / day', value: '60' },
      { label: 'Collaborators', value: '5 / app' },
      { label: 'Extras', value: 'Databases & file uploads' },
    ],
  },
  {
    id: 'scale' as const,
    name: 'Scale',
    price: '$50',
    cadence: '/ month',
    tagline: 'For high-traffic apps and larger teams.',
    specs: [
      { label: 'Apps', value: '50' },
      { label: 'Visits / mo', value: '50M' },
      { label: 'Storage', value: '25 GB' },
      { label: 'Updates / day', value: '150' },
      { label: 'Collaborators', value: '15 / app' },
      { label: 'Extras', value: 'Databases & file uploads' },
    ],
  },
] as const;

const FAQ = [
  {
    q: 'Why doesn’t GhostBuild charge for AI?',
    a: 'You already pay for Gemini, Claude, or ChatGPT. We don’t charge you a second time for AI. GhostBuild just keeps your apps online and ready to share.',
  },
  {
    q: 'What happens if my app gets a traffic spike?',
    a: 'We email you at 80% of your plan limit so you can upgrade, with no surprise bills. If you outgrow Scale, email support@ghostbuild.dev.',
  },
  {
    q: 'Do I keep my apps if I cancel?',
    a: 'Yes. You can download any project as a ZIP file anytime, even after canceling.',
  },
  {
    q: 'How do I connect Gemini, Claude, or ChatGPT?',
    a: 'Add GhostBuild in Gemini, Claude, or ChatGPT using https://ghostbuild.dev/mcp and sign in with Google. Whenever you ask your AI to update an app, your live link updates automatically.',
  },
  {
    q: 'Are my apps kept separate and private?',
    a: 'Yes. Every app runs on its own link with its own private data and saved keys, separate from your other apps.',
  },
  {
    q: 'How does the 7-day free trial work?',
    a: 'Sign in with Google to start a 7-day free trial with no card required (1 simple app, 50 MB storage, 5 updates/day, no databases or file uploads). At day 7, your live app pauses automatically while your code stays downloadable as a ZIP. Upgrade to Starter ($5/mo) anytime to bring it back online, or cancel paid plans in one click from Settings > Manage billing.',
  },
] as const;

function requestedCheckoutPlan(): PaidHostingPlan | null {
  if (!('window' in globalThis)) {
    return null;
  }
  const param = new URLSearchParams(window.location.search).get('checkout');
  return param === 'starter' || param === 'pro' || param === 'scale' ? param : null;
}

function checkoutCanceledOnLoad(): boolean {
  return 'window' in globalThis && new URLSearchParams(window.location.search).get('billing') === 'canceled';
}

export function PricingPage({ initialStripeEnabled }: { initialStripeEnabled: boolean }) {
  const { data: session } = authClient.useSession();
  const [billing, setBilling] = useState<BillingStatus | null>(null);
  const [busyPlan, setBusyPlan] = useState<PaidHostingPlan | 'trial' | 'portal' | 'sign-in' | null>(null);
  const [pendingCheckout, setPendingCheckout] = useState<PaidHostingPlan | null>(requestedCheckoutPlan);
  const [checkoutCanceled, setCheckoutCanceled] = useState(checkoutCanceledOnLoad);
  const autoCheckoutStarted = useRef(false);

  useEffect(() => {
    if (!checkoutCanceled) {
      return;
    }
    const url = new URL(window.location.href);
    if (url.searchParams.has('billing')) {
      url.searchParams.delete('billing');
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    }
  }, [checkoutCanceled]);

  useEffect(() => {
    if (!session) {
      return undefined;
    }
    const controller = new AbortController();
    loadBillingStatus(controller.signal)
      .then(setBilling)
      .catch(() => undefined);
    return () => controller.abort();
  }, [session]);

  const stripeEnabled = billing ? billing.stripeEnabled : initialStripeEnabled;
  const hasActivePaidSub = billing?.subscription?.status === 'active' || billing?.subscription?.status === 'trialing';
  const onFreeTrial = billing?.tier === 'trial';
  const trialExpired = billing?.tier === 'none' && billing.trial?.expired === true;

  const startPaid = async (plan: PaidHostingPlan) => {
    trackFunnelEvent('plan_click', plan);
    setBusyPlan(plan);
    try {
      const url = hasActivePaidSub ? await openBillingPortal() : await startHostingCheckout(plan);
      window.location.assign(url);
    } catch (error) {
      toast.error(messageOf(error, 'Could not start checkout right now.'));
      setBusyPlan(null);
    }
  };

  const startSignIn = async (key: PaidHostingPlan | 'trial' | 'sign-in', returnPath: string) => {
    trackFunnelEvent('sign_in_click', key === 'sign-in' ? 'pricing_other' : `pricing_${key}`);
    setBusyPlan(key);
    try {
      await signInWithGoogle(new URL(returnPath, window.location.origin).href);
    } catch (error) {
      toast.error(messageOf(error, 'Unable to start Google sign-in.'));
      setBusyPlan(null);
    }
  };

  useEffect(() => {
    if (!session || !billing || !pendingCheckout || autoCheckoutStarted.current) {
      return;
    }
    autoCheckoutStarted.current = true;
    const url = new URL(window.location.href);
    url.searchParams.delete('checkout');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    if (!billing.stripeEnabled || billing.tier === pendingCheckout) {
      void Promise.resolve().then(() => setPendingCheckout(null));
      return;
    }
    const openUrl = hasActivePaidSub ? openBillingPortal() : startHostingCheckout(pendingCheckout);
    void openUrl
      .then((target) => {
        window.location.assign(target);
      })
      .catch((error) => {
        toast.error(messageOf(error, 'Could not start checkout right now.'));
        setPendingCheckout(null);
      });
  }, [billing, hasActivePaidSub, pendingCheckout, session]);

  return (
    <ShowcaseShell>
      <main className="mx-auto grid w-full max-w-5xl gap-12 px-4 py-10 sm:px-6 sm:py-16">
        <header className="grid max-w-2xl gap-3">
          <h1 className="font-display text-3xl font-medium tracking-[-0.035em] text-content-primary sm:text-5xl">
            Simple hosting, no AI markup.
          </h1>
          <p className="text-sm leading-relaxed text-content-secondary sm:text-base">
            Use the Gemini, Claude, or ChatGPT you already pay for. GhostBuild puts what you make online.
          </p>
        </header>

        <section aria-label="Hosting plans" className="grid gap-5">
          {checkoutCanceled ? (
            <div
              role="status"
              className="showcase-card flex items-center justify-between gap-3 px-4 py-3 text-xs text-content-secondary"
            >
              <span>Checkout canceled. Your plan did not change.</span>
              <button
                type="button"
                className="font-medium text-content-primary hover:underline"
                onClick={() => setCheckoutCanceled(false)}
              >
                Dismiss
              </button>
            </div>
          ) : null}
          {!hasActivePaidSub && billing?.tier !== 'invited' && billing?.tier !== 'operator' ? (
            <div className="showcase-card flex flex-wrap items-center justify-between gap-4 border-border-selected/45 p-5">
              <div className="grid gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-display text-base font-semibold text-content-primary">7-day free trial</h2>
                  <span className="rounded-full border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 px-2.5 py-0.5 font-mono text-xs text-content-primary">
                    No card required
                  </span>
                </div>
                <p className="text-sm text-content-secondary">
                  {onFreeTrial && billing?.trial
                    ? `Active until ${new Date(billing.trial.endsAt).toLocaleDateString()}. 1 simple app, 50 MB storage, 5 updates/day. Upgrade below anytime to keep your app online.`
                    : trialExpired
                      ? 'Your 7-day free trial ended. Your code stays downloadable as a ZIP. Pick a plan below to bring your app back online.'
                      : 'Ship 1 simple app live (50 MB storage, 5 updates/day). Pauses automatically at day 7 unless you upgrade.'}
                </p>
              </div>
              {!session ? (
                <Button
                  size="sm"
                  variant="primary"
                  loading={busyPlan === 'trial'}
                  disabled={busyPlan !== null}
                  onClick={() => void startSignIn('trial', '/')}
                >
                  Start free trial
                </Button>
              ) : onFreeTrial ? (
                <LinkButton to="/" variant="neutral" size="sm">
                  Open workspace
                </LinkButton>
              ) : null}
            </div>
          ) : null}
          <div className="grid gap-5 md:grid-cols-3">
            {PLANS.map((plan) => {
              const isCurrent = billing?.tier === plan.id;
              const highlightStarter = (onFreeTrial || trialExpired) && plan.id === 'starter';
              const highlighted =
                highlightStarter || (!onFreeTrial && !trialExpired && 'highlighted' in plan && plan.highlighted);

              return (
                <div
                  key={plan.id}
                  className={`showcase-card flex flex-col gap-6 p-6 ${highlighted ? 'border-border-selected/45' : ''}`}
                >
                  <div className="grid gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="font-display text-lg font-semibold text-content-primary">{plan.name}</h2>
                      {isCurrent ? (
                        <span className="rounded-full bg-background-success px-2.5 py-0.5 text-xs font-medium text-content-success">
                          {billing?.subscription?.status === 'trialing' ? 'Free trial' : 'Current plan'}
                        </span>
                      ) : null}
                    </div>
                    <div className="flex items-baseline gap-1.5">
                      <span className="font-mono text-5xl font-semibold tracking-tight text-content-primary tabular-nums">
                        {plan.price}
                      </span>
                      <span className="font-mono text-xs text-content-tertiary">{plan.cadence}</span>
                    </div>
                    <p className="text-sm leading-relaxed text-content-secondary">{plan.tagline}</p>
                  </div>

                  <dl className="grid flex-1 divide-y divide-bolt-elements-borderColor border-y border-bolt-elements-borderColor text-sm">
                    {plan.specs.map((spec) => (
                      <div key={spec.label} className="flex items-baseline justify-between gap-4 py-2.5">
                        <dt className="shrink-0 text-content-tertiary">{spec.label}</dt>
                        <dd className="text-right font-mono text-xs text-content-primary tabular-nums">{spec.value}</dd>
                      </div>
                    ))}
                  </dl>

                  <div>
                    {isCurrent ? (
                      <LinkButton to="/settings" variant="neutral" size="sm" className="w-full justify-center">
                        Manage in Settings
                      </LinkButton>
                    ) : !stripeEnabled ? (
                      <div className="grid gap-1.5 text-center">
                        {session ? (
                          <LinkButton to="/settings" variant="neutral" size="sm" className="w-full justify-center">
                            Check plan in Settings
                          </LinkButton>
                        ) : (
                          <Button
                            size="sm"
                            variant="neutral"
                            className="w-full justify-center"
                            loading={busyPlan === 'sign-in'}
                            disabled={busyPlan !== null}
                            onClick={() => void startSignIn('sign-in', '/settings')}
                          >
                            Sign in with Google
                          </Button>
                        )}
                        <span className="text-xs text-content-tertiary">Invite-only beta; checkout opening soon</span>
                      </div>
                    ) : !session ? (
                      <Button
                        size="sm"
                        variant={highlighted ? 'primary' : 'neutral'}
                        className="w-full justify-center"
                        loading={busyPlan === plan.id}
                        disabled={busyPlan !== null}
                        onClick={() => void startSignIn(plan.id, `/pricing?checkout=${plan.id}`)}
                      >
                        {`Get ${plan.name}`}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant={highlighted ? 'primary' : 'neutral'}
                        className="w-full justify-center"
                        loading={busyPlan === plan.id || pendingCheckout === plan.id}
                        disabled={busyPlan !== null || pendingCheckout !== null}
                        onClick={() => void startPaid(plan.id)}
                      >
                        {hasActivePaidSub
                          ? plan.id === 'starter'
                            ? 'Switch plan'
                            : `Upgrade to ${plan.name}`
                          : onFreeTrial || trialExpired
                            ? `Upgrade to ${plan.name}`
                            : `Choose ${plan.name}`}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-bolt-elements-borderColor pt-5 text-sm">
            <p className="text-content-secondary">
              <strong className="font-medium text-content-primary">Community</strong>{' '}
              <span className="font-mono text-xs text-content-tertiary">($0)</span>: browse public apps, comment, and
              collaborate on shared projects. Invited friends host free (up to 10 apps, databases &amp; file uploads
              included).
            </p>
            {session ? (
              <LinkButton to="/explore" variant="neutral" size="xs">
                Explore live apps
              </LinkButton>
            ) : (
              <Button
                variant="neutral"
                size="xs"
                loading={busyPlan === 'sign-in'}
                disabled={busyPlan !== null}
                onClick={() => void startSignIn('sign-in', '/explore')}
              >
                Sign in with Google
              </Button>
            )}
          </div>
        </section>

        <section
          aria-label="Frequently asked questions"
          className="grid max-w-2xl gap-4 border-t border-bolt-elements-borderColor pt-10"
        >
          <h2 className="font-display text-xl font-medium tracking-tight text-content-primary">Questions</h2>
          <dl className="divide-y divide-bolt-elements-borderColor">
            {FAQ.map((item) => (
              <div key={item.q} className="grid gap-1.5 py-4">
                <dt className="text-sm font-semibold text-content-primary">{item.q}</dt>
                <dd className="text-sm leading-relaxed text-content-secondary">{item.a}</dd>
              </div>
            ))}
          </dl>
          <p className="pt-2 text-xs text-content-tertiary">
            <Link to="/terms" className="underline">
              Terms
            </Link>{' '}
            ·{' '}
            <Link to="/privacy" className="underline">
              Privacy
            </Link>{' '}
            ·{' '}
            <Link to="/security" className="underline">
              Security
            </Link>
          </p>
        </section>
      </main>
    </ShowcaseShell>
  );
}
