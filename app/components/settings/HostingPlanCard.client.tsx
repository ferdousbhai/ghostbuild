import { useEffect, useState, type FormEvent } from 'react';
import { Link } from '@tanstack/react-router';
import { Button } from '@ui/Button';
import { TextInput } from '@ui/TextInput';
import {
  addOperatorInvite,
  confirmBillingCheckout,
  loadBillingStatus,
  loadOperatorInvites,
  openBillingPortal,
  removeOperatorInvite,
  startHostingCheckout,
  type BillingStatus,
  type OperatorInvite,
} from '~/lib/billing-api';
import {
  formatStorageAllowance,
  formatUsageRequests,
  formatUsageStorage,
  type PaidHostingPlan,
} from '~/lib/hosting-plans';
import { trackFunnelEvent } from '~/lib/funnel';
import { trackGoogleAdsPurchase } from '~/lib/google-ads';
import { messageOf } from '~/lib/json-request';
import { toast } from '~/lib/toast';

/** Settings card showing the user's hosting plan, live quotas, Stripe upgrade options, and operator friend invites. */
export function HostingPlanCard() {
  const [status, setStatus] = useState<BillingStatus | null>(null);
  const [banner, setBanner] = useState<{ tone: 'success' | 'info'; text: string } | null>(() => {
    if (!('window' in globalThis)) {
      return null;
    }
    return new URLSearchParams(window.location.search).get('billing') === 'canceled'
      ? { tone: 'info', text: 'Checkout canceled. Your plan did not change.' }
      : null;
  });

  useEffect(() => {
    const controller = new AbortController();
    const params = 'window' in globalThis ? new URLSearchParams(window.location.search) : null;
    const billingParam = params?.get('billing');
    const sessionId = params?.get('session_id');

    const clearQuery = () => {
      if (!('window' in globalThis)) {
        return;
      }
      const next = new URL(window.location.href);
      next.searchParams.delete('billing');
      next.searchParams.delete('session_id');
      window.history.replaceState(window.history.state, '', `${next.pathname}${next.search}${next.hash}`);
    };

    if (billingParam === 'success' && sessionId && /^cs_[A-Za-z0-9_]{8,128}$/.test(sessionId)) {
      confirmBillingCheckout(sessionId)
        .then((confirmed) => {
          if (controller.signal.aborted) {
            return;
          }
          setStatus(confirmed);
          if (
            (confirmed.tier === 'starter' || confirmed.tier === 'pro' || confirmed.tier === 'scale') &&
            confirmed.limits.priceMonthlyUsd
          ) {
            trackGoogleAdsPurchase({
              transactionId: sessionId,
              value: confirmed.limits.priceMonthlyUsd,
            });
          }
          setBanner({
            tone: 'success',
            text:
              confirmed.resumedApps && confirmed.resumedApps > 0
                ? `Your ${confirmed.limits.label} plan is active. Your paused app is back online.`
                : confirmed.subscription?.status === 'trialing'
                  ? 'Your 7-day Starter trial is active.'
                  : `Your ${confirmed.limits.label} plan is active.`,
          });
          clearQuery();
        })
        .catch(() => {
          loadBillingStatus(controller.signal)
            .then(setStatus)
            .catch(() => undefined);
          clearQuery();
        });
      return () => controller.abort();
    }

    if (billingParam === 'canceled') {
      clearQuery();
    }

    loadBillingStatus(controller.signal)
      .then(setStatus)
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  if (!status) {
    return null;
  }

  return (
    <div id="billing" className="grid gap-3">
      {banner ? (
        <div
          role="status"
          className={`showcase-card flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs ${
            banner.tone === 'success'
              ? 'border-content-success/30 bg-background-success text-content-success'
              : 'text-content-secondary'
          }`}
        >
          <span>{banner.text}</span>
          {banner.tone === 'success' ? (
            <Link to="/" className="font-semibold text-content-primary underline hover:no-underline">
              Start a project →
            </Link>
          ) : null}
        </div>
      ) : null}
      <HostingPlanPanel status={status} />
      {status.isOperator ? <OperatorInvitesCard /> : null}
    </div>
  );
}

export function HostingPlanPanel({ status }: { status: BillingStatus }) {
  const [busyPlan, setBusyPlan] = useState<PaidHostingPlan | 'portal' | null>(null);

  const checkout = async (plan: PaidHostingPlan) => {
    trackFunnelEvent('plan_click', plan);
    setBusyPlan(plan);
    try {
      const url = await startHostingCheckout(plan);
      window.location.assign(url);
    } catch (error) {
      toast.error(messageOf(error, 'Could not start checkout.'));
      setBusyPlan(null);
    }
  };

  const openPortal = async () => {
    trackFunnelEvent('plan_click', 'manage_billing');
    setBusyPlan('portal');
    try {
      const url = await openBillingPortal();
      window.location.assign(url);
    } catch (error) {
      toast.error(messageOf(error, 'Couldn’t open billing settings.'));
      setBusyPlan(null);
    }
  };

  const hasActivePaidSub = status.subscription?.status === 'active' || status.subscription?.status === 'trialing';
  const showPlanOptions =
    status.tier === 'none' ||
    status.tier === 'trial' ||
    status.tier === 'starter' ||
    status.tier === 'invited' ||
    status.tier === 'pro';
  const measuredUsageSummary =
    status.limits.canHost && status.usage.usageMeasuredAt
      ? ` · ${formatUsageRequests(status.usage.requests30d ?? 0)} / ${formatUsageRequests(status.limits.includedRequestsPerMonth ?? 0)} visits (30d) · ${formatUsageStorage(status.usage.storageBytes ?? 0)} / ${formatStorageAllowance(status.limits.includedStorageGb ?? 0)}`
      : '';

  return (
    <section className="showcase-card grid gap-4 p-5 text-sm">
      {status.subscription?.status === 'past_due' ? (
        <div
          role="alert"
          className="rounded-lg border border-content-warning/30 bg-background-warning px-3.5 py-2.5 text-xs text-content-warning"
        >
          Your last payment didn’t go through. Update your payment method in <strong>Manage billing</strong> to resume
          publishing.
        </div>
      ) : status.subscription?.cancelAtPeriodEnd && status.subscription.currentPeriodEnd ? (
        <div className="rounded-lg border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 px-3.5 py-2.5 text-xs text-content-secondary">
          Your {status.limits.label} plan is set to cancel on{' '}
          {new Date(status.subscription.currentPeriodEnd).toLocaleDateString()}. Renew anytime in{' '}
          <strong>Manage billing</strong>.
        </div>
      ) : status.subscription?.status === 'trialing' ? (
        <div className="rounded-lg border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 px-3.5 py-2.5 text-xs text-content-secondary">
          {status.subscription.currentPeriodEnd
            ? `Your 7-day free trial ends on ${new Date(status.subscription.currentPeriodEnd).toLocaleDateString()}. Cancel anytime in `
            : 'Your 7-day free trial is active. Cancel anytime in '}
          <strong>Manage billing</strong>.
        </div>
      ) : status.tier === 'trial' && status.trial ? (
        <div className="rounded-lg border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 px-3.5 py-2.5 text-xs text-content-secondary">
          Your 7-day free trial ends on {new Date(status.trial.endsAt).toLocaleDateString()}. Your live app pauses
          automatically at day 7 unless you upgrade; your code stays downloadable as a ZIP.
        </div>
      ) : status.tier === 'none' && status.trial?.expired ? (
        <div
          role="alert"
          className="rounded-lg border border-content-warning/30 bg-background-warning px-3.5 py-2.5 text-xs text-content-warning"
        >
          Your 7-day free trial ended. Upgrade to Starter ($5/mo) to bring your app back online. Your code stays
          downloadable as a ZIP.
        </div>
      ) : null}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-content-primary">
              {status.limits.canHost
                ? 'Hosting plan'
                : status.stripeEnabled
                  ? 'Choose a hosting plan'
                  : 'Invite-only hosting'}
            </h2>
            <span className="rounded-full border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 px-2.5 py-0.5 text-[11px] font-medium text-content-primary">
              {status.subscription?.status === 'trialing' ? `${status.limits.label} · Trial` : status.limits.label}
            </span>
          </div>
          <p className="text-xs text-content-secondary">
            {status.limits.canHost
              ? `${status.usage.projectCount} / ${status.limits.maxProjects} ${status.limits.maxProjects === 1 ? 'app' : 'apps'} · ${status.usage.deploysToday} / ${status.limits.maxDeploysPerDay} updates today${measuredUsageSummary}${status.limits.allowAddons ? ' · databases & file uploads included' : ' · websites & simple apps'}`
              : status.stripeEnabled
                ? status.trial?.expired
                  ? 'Your 7-day free trial ended. Pick a plan to keep hosting. Browsing and collaborating on shared apps are free.'
                  : 'Pick a plan to host your own apps. Browsing, commenting, and collaborating on shared apps are free.'
                : 'Personal hosting is currently invite-only. Browsing, commenting, and collaborating on shared apps are free.'}
          </p>
        </div>
        {status.subscription?.canOpenPortal ? (
          <Button size="xs" variant="neutral" loading={busyPlan === 'portal'} onClick={() => void openPortal()}>
            Manage billing
          </Button>
        ) : null}
      </div>

      {showPlanOptions ? (
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="grid gap-2.5 rounded-xl border border-bolt-elements-borderColor bg-bolt-elements-background-depth-1 p-4">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-sm font-semibold text-content-primary">Starter</span>
              <span className="font-mono text-xs text-content-secondary">$5/mo</span>
            </div>
            <ul className="grid gap-1 text-xs text-content-secondary">
              <li>3 apps · 1M visits/mo · 1 GB</li>
              <li>10 updates/day · 1 collaborator</li>
              <li>Websites &amp; simple apps</li>
            </ul>
            {status.tier === 'none' || status.tier === 'trial' ? (
              status.stripeEnabled ? (
                <Button
                  size="xs"
                  variant="primary"
                  loading={busyPlan === 'starter'}
                  disabled={busyPlan !== null}
                  onClick={() => void checkout('starter')}
                >
                  {status.tier === 'trial' || status.trial?.expired ? 'Upgrade to Starter' : 'Choose Starter'}
                </Button>
              ) : (
                <span className="text-[11px] text-content-tertiary">Invite-only beta; checkout opening soon</span>
              )
            ) : status.tier === 'starter' ? (
              <span className="text-xs font-medium text-content-success">
                {status.subscription?.status === 'trialing' ? 'Current plan (trial)' : 'Current plan'}
              </span>
            ) : null}
          </div>

          <div className="grid gap-2.5 rounded-xl border border-bolt-elements-borderColor bg-bolt-elements-background-depth-1 p-4">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-sm font-semibold text-content-primary">Pro</span>
              <span className="font-mono text-xs text-content-secondary">$20/mo</span>
            </div>
            <ul className="grid gap-1 text-xs text-content-secondary">
              <li>20 apps · 10M visits/mo · 5 GB</li>
              <li>60 updates/day · 5 collaborators</li>
              <li>Databases &amp; file uploads</li>
            </ul>
            {status.tier === 'pro' ? (
              <span className="text-xs font-medium text-content-success">Current plan</span>
            ) : status.stripeEnabled ? (
              <Button
                size="xs"
                variant={status.tier === 'starter' ? 'primary' : 'neutral'}
                loading={busyPlan === 'pro' || busyPlan === 'portal'}
                disabled={busyPlan !== null}
                onClick={() => void (hasActivePaidSub ? openPortal() : checkout('pro'))}
              >
                {status.tier === 'none' ? 'Choose Pro' : 'Upgrade to Pro'}
              </Button>
            ) : (
              <span className="text-[11px] text-content-tertiary">Invite-only beta; checkout opening soon</span>
            )}
          </div>

          <div className="grid gap-2.5 rounded-xl border border-bolt-elements-borderColor bg-bolt-elements-background-depth-1 p-4">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-sm font-semibold text-content-primary">Scale</span>
              <span className="font-mono text-xs text-content-secondary">$50/mo</span>
            </div>
            <ul className="grid gap-1 text-xs text-content-secondary">
              <li>50 apps · 50M visits/mo · 25 GB</li>
              <li>150 updates/day · 15 collaborators</li>
              <li>Databases &amp; file uploads</li>
            </ul>
            {status.stripeEnabled ? (
              <Button
                size="xs"
                variant={status.tier === 'pro' ? 'primary' : 'neutral'}
                loading={busyPlan === 'scale' || busyPlan === 'portal'}
                disabled={busyPlan !== null}
                onClick={() => void (hasActivePaidSub ? openPortal() : checkout('scale'))}
              >
                {status.tier === 'none' ? 'Choose Scale' : 'Upgrade to Scale'}
              </Button>
            ) : (
              <span className="text-[11px] text-content-tertiary">Invite-only beta; checkout opening soon</span>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function OperatorInvitesCard() {
  const [invites, setInvites] = useState<OperatorInvite[] | null>(null);
  const [email, setEmail] = useState('');
  const [note, setNote] = useState('');
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    loadOperatorInvites(controller.signal)
      .then(setInvites)
      .catch(() => setInvites([]));
    return () => controller.abort();
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const cleaned = email.trim();
    if (!cleaned || adding) {
      return;
    }
    setAdding(true);
    try {
      const updated = await addOperatorInvite(cleaned, note);
      setInvites(updated);
      setEmail('');
      setNote('');
      toast.success(`Invited ${cleaned}.`);
    } catch (error) {
      toast.error(messageOf(error, 'Could not add invite.'));
    } finally {
      setAdding(false);
    }
  };

  const remove = async (target: string) => {
    setRemoving(target);
    try {
      const updated = await removeOperatorInvite(target);
      setInvites(updated);
      toast.success(`Removed ${target}.`);
    } catch (error) {
      toast.error(messageOf(error, 'Could not remove invite.'));
    } finally {
      setRemoving(null);
    }
  };

  return (
    <section id="invites" className="showcase-card grid gap-4 p-5 text-sm">
      <div className="grid gap-0.5">
        <h2 className="text-sm font-semibold text-content-primary">Invited friends (free hosting)</h2>
        <p className="text-xs text-content-secondary">
          People listed here get free hosting (10 apps, 30 updates/day, databases &amp; file uploads included) when they
          sign in with Google.
        </p>
      </div>
      <form className="grid gap-2 sm:grid-cols-[1fr_160px_auto]" onSubmit={(event) => void submit(event)}>
        <TextInput
          type="email"
          required
          aria-label="Friend's email"
          placeholder="friend@gmail.com"
          value={email}
          disabled={adding}
          onChange={(event) => setEmail(event.target.value)}
        />
        <TextInput
          aria-label="Note"
          placeholder="Name / note"
          maxLength={120}
          value={note}
          disabled={adding}
          onChange={(event) => setNote(event.target.value)}
        />
        <Button type="submit" size="sm" variant="primary" loading={adding}>
          Invite
        </Button>
      </form>
      {invites && invites.length > 0 ? (
        <ul className="grid divide-y divide-bolt-elements-borderColor rounded-xl border border-bolt-elements-borderColor">
          {invites.map((item) => (
            <li key={item.email} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
              <div className="grid min-w-0 gap-0.5">
                <span className="truncate font-mono text-content-primary">{item.email}</span>
                <span className="text-content-tertiary">
                  {item.signedUp
                    ? `${item.userName}${item.username ? ` (@${item.username})` : ''}`
                    : 'Pending Google sign-in'}
                  {item.note ? ` · ${item.note}` : ''}
                </span>
              </div>
              <Button
                size="xs"
                variant="subtle"
                loading={removing === item.email}
                onClick={() => void remove(item.email)}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : invites ? (
        <p className="text-xs text-content-tertiary">No friends invited yet.</p>
      ) : null}
    </section>
  );
}
