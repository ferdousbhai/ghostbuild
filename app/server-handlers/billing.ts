import * as z from 'zod/mini';
import { ensureManagedUserSpace, resumePausedTrialProjects } from '~/lib/.server/hosting';
import {
  addHostingInvite,
  findSubscriptionUserByStripeIds,
  isOperatorUser,
  listHostingInvites,
  removeHostingInvite,
  resolveUserHostingPlan,
  upsertHostingSubscription,
} from '~/lib/.server/hosting/plans';
import {
  createStripeCheckoutSession,
  createStripePortalSession,
  planForStripePriceId,
  readStripeConfig,
  retrieveStripeCheckoutSession,
  verifyStripeWebhookSignature,
} from '~/lib/.server/hosting/stripe';
import { publicOrigin } from '~/lib/.server/public-origin';
import { readJsonRequest, withinAddressRateLimit } from '~/lib/.server/request-guards';
import type { PaidHostingPlan, SubscriptionStatus } from '~/lib/hosting-plans';
import { signedIn } from './signed-in';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

async function buildBillingStatusPayload(env: Env, userId: string, extras?: { resumedApps?: number }) {
  const plan = await resolveUserHostingPlan(env.DB, env, userId);
  const stripe = readStripeConfig(env);
  return {
    tier: plan.tier,
    limits: plan.limits,
    usage: plan.usage,
    invited: plan.invited,
    isOperator: plan.isOperator,
    stripeEnabled: stripe.configured,
    trial: plan.trial,
    resumedApps: extras?.resumedApps ?? 0,
    subscription: plan.subscription
      ? {
          plan: plan.subscription.plan,
          status: plan.subscription.status,
          currentPeriodEnd: plan.subscription.currentPeriodEnd,
          cancelAtPeriodEnd: plan.subscription.cancelAtPeriodEnd,
          canOpenPortal: Boolean(plan.subscription.stripeCustomerId && stripe.configured),
        }
      : null,
  };
}

/** `GET /api/billing/status`: current hosting tier, quota usage, invite status, and Stripe availability. */
export function billingStatusAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    return Response.json(await buildBillingStatusPayload(env, session.user.id), { headers: NO_STORE });
  });
}

const checkoutSchema = z.strictObject({ plan: z.enum(['starter', 'pro', 'scale']) });

/** `POST /api/billing/checkout`: starts a Stripe Checkout subscription for Starter ($5/mo), Pro ($20/mo), or Scale ($50/mo), or opens Billing Portal if already subscribed. */
export function billingCheckoutAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    if (env.SIGN_IN_RATE_LIMITER && !(await withinAddressRateLimit(env.SIGN_IN_RATE_LIMITER, request))) {
      return Response.json(
        { error: 'Too many billing requests. Try again shortly.' },
        { status: 429, headers: NO_STORE },
      );
    }
    const body = await readJsonRequest(request, checkoutSchema, 'Choose Starter, Pro, or Scale.');
    if ('response' in body) {
      return body.response;
    }
    const stripe = readStripeConfig(env);
    if (!stripe.configured) {
      return Response.json(
        { error: 'GhostBuild is currently invite-only while paid checkout is being finalized.' },
        { status: 503, headers: NO_STORE },
      );
    }
    const plan = await resolveUserHostingPlan(env.DB, env, session.user.id);
    const origin = publicOrigin(request);
    try {
      // Existing active/trialing subscribers upgrade or switch plans via Stripe Billing Portal to prevent duplicate subscriptions.
      const existingSub = plan.subscription;
      if (existingSub?.stripeCustomerId && (existingSub.status === 'active' || existingSub.status === 'trialing')) {
        const portalUrl = await createStripePortalSession({
          config: stripe,
          customerId: existingSub.stripeCustomerId,
          returnUrl: `${origin}/settings`,
        });
        return Response.json({ url: portalUrl }, { headers: NO_STORE });
      }
      const url = await createStripeCheckoutSession({
        config: stripe,
        userId: session.user.id,
        email: session.user.email,
        customerId: existingSub?.stripeCustomerId ?? null,
        plan: body.data.plan,
        successUrl: `${origin}/?billing=success&session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${origin}/pricing?billing=canceled`,
      });
      return Response.json({ url }, { headers: NO_STORE });
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : 'Checkout could not be started.' },
        { status: 502, headers: NO_STORE },
      );
    }
  });
}

const confirmSchema = z.strictObject({
  sessionId: z.string().check(z.regex(/^cs_[A-Za-z0-9_]{8,128}$/)),
});

/** `POST /api/billing/confirm`: verifies a completed Stripe Checkout Session on redirect so hosting activates immediately. */
export function billingConfirmAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    if (env.SIGN_IN_RATE_LIMITER && !(await withinAddressRateLimit(env.SIGN_IN_RATE_LIMITER, request))) {
      return Response.json({ error: 'Too many requests. Try again shortly.' }, { status: 429, headers: NO_STORE });
    }
    const body = await readJsonRequest(request, confirmSchema, 'Invalid checkout session.');
    if ('response' in body) {
      return body.response;
    }
    const stripe = readStripeConfig(env);
    if (!stripe.configured) {
      return Response.json({ error: 'Billing is not configured.' }, { status: 503, headers: NO_STORE });
    }
    try {
      const checkout = await retrieveStripeCheckoutSession({ config: stripe, sessionId: body.data.sessionId });
      if (checkout.userId !== session.user.id) {
        return Response.json(
          { error: 'That checkout session belongs to another account.' },
          { status: 403, headers: NO_STORE },
        );
      }
      let resumedApps = 0;
      if (checkout.complete) {
        const plan =
          planForStripePriceId(stripe, checkout.priceId) ?? parsePaidPlan(checkout.metadataPlan) ?? 'starter';
        const status = checkout.subscriptionStatus ? normalizeStripeStatus(checkout.subscriptionStatus) : 'active';
        await upsertHostingSubscription(env.DB, {
          userId: session.user.id,
          stripeCustomerId: checkout.customerId,
          stripeSubscriptionId: checkout.subscriptionId,
          plan,
          status,
          currentPeriodEnd: checkout.currentPeriodEndMs,
          cancelAtPeriodEnd: checkout.cancelAtPeriodEnd,
        });
        if (status === 'active' || status === 'trialing') {
          await ensureManagedUserSpace(env.DB, env, session.user.id).catch(() => undefined);
          const resumed = await resumePausedTrialProjects({ env, userId: session.user.id }).catch(() => ({
            resumedWorkers: 0,
          }));
          resumedApps = resumed.resumedWorkers;
        }
      }
      return Response.json(await buildBillingStatusPayload(env, session.user.id, { resumedApps }), {
        headers: NO_STORE,
      });
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : 'Checkout could not be confirmed.' },
        { status: 502, headers: NO_STORE },
      );
    }
  });
}

/** `POST /api/billing/portal`: opens Stripe's Customer Portal for managing or upgrading an existing subscription. */
export function billingPortalAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    if (env.SIGN_IN_RATE_LIMITER && !(await withinAddressRateLimit(env.SIGN_IN_RATE_LIMITER, request))) {
      return Response.json(
        { error: 'Too many billing requests. Try again shortly.' },
        { status: 429, headers: NO_STORE },
      );
    }
    const stripe = readStripeConfig(env);
    if (!stripe.configured) {
      return Response.json(
        { error: 'Billing settings are not available right now.' },
        { status: 503, headers: NO_STORE },
      );
    }
    const plan = await resolveUserHostingPlan(env.DB, env, session.user.id);
    const customerId = plan.subscription?.stripeCustomerId;
    if (!customerId) {
      return Response.json(
        { error: 'No active subscription found for your account.' },
        { status: 404, headers: NO_STORE },
      );
    }
    try {
      const url = await createStripePortalSession({
        config: stripe,
        customerId,
        returnUrl: `${publicOrigin(request)}/settings`,
      });
      return Response.json({ url }, { headers: NO_STORE });
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : 'Billing settings could not be opened.' },
        { status: 502, headers: NO_STORE },
      );
    }
  });
}

const stripeWebhookEventSchema = z.looseObject({
  type: z.string(),
  data: z.looseObject({
    object: z.looseObject({
      id: z.optional(z.string()),
      customer: z.nullish(z.string()),
      subscription: z.nullish(z.string()),
      client_reference_id: z.nullish(z.string()),
      status: z.nullish(z.string()),
      payment_status: z.nullish(z.string()),
      amount_paid: z.nullish(z.number()),
      cancel_at_period_end: z.nullish(z.boolean()),
      current_period_end: z.nullish(z.number()),
      trial_end: z.nullish(z.number()),
      metadata: z.nullish(
        z.looseObject({
          userId: z.nullish(z.string()),
          plan: z.nullish(z.string()),
          trialDays: z.nullish(z.string()),
        }),
      ),
      items: z.nullish(
        z.looseObject({
          data: z.optional(
            z.array(
              z.looseObject({
                current_period_end: z.nullish(z.number()),
                price: z.nullish(z.looseObject({ id: z.nullish(z.string()) })),
              }),
            ),
          ),
        }),
      ),
    }),
  }),
});

function normalizeStripeStatus(raw: string | null | undefined): SubscriptionStatus {
  switch (raw) {
    case 'active':
      return 'active';
    case 'trialing':
      return 'trialing';
    case 'past_due':
    case 'unpaid':
      return 'past_due';
    case 'canceled':
    case 'incomplete_expired':
      return 'canceled';
    default:
      return 'incomplete';
  }
}

function parsePaidPlan(raw: string | null | undefined): PaidHostingPlan | null {
  return raw === 'scale' ? 'scale' : raw === 'pro' ? 'pro' : raw === 'starter' ? 'starter' : null;
}

/** `POST /api/billing/webhook`: receives Stripe subscription events signed with `STRIPE_WEBHOOK_SECRET`. */
export async function billingWebhookAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const stripe = readStripeConfig(env);
  if (!stripe.webhookSecret) {
    return Response.json({ error: 'Stripe webhook is not configured.' }, { status: 503, headers: NO_STORE });
  }
  const rawBody = await request.text();
  const valid = await verifyStripeWebhookSignature({
    payload: rawBody,
    signatureHeader: request.headers.get('stripe-signature'),
    webhookSecret: stripe.webhookSecret,
  });
  if (!valid) {
    return Response.json({ error: 'Invalid Stripe signature.' }, { status: 400, headers: NO_STORE });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return Response.json({ error: 'Invalid JSON.' }, { status: 400, headers: NO_STORE });
  }
  const event = stripeWebhookEventSchema.safeParse(parsedJson);
  if (!event.success) {
    return Response.json({ received: true }, { headers: NO_STORE });
  }

  const obj = event.data.data.object;
  const eventType = event.data.type;

  if (eventType === 'checkout.session.completed') {
    const userId = obj.metadata?.userId ?? obj.client_reference_id ?? null;
    const plan = parsePaidPlan(obj.metadata?.plan) ?? 'starter';
    const status: SubscriptionStatus =
      obj.payment_status === 'no_payment_required' ||
      (Boolean(obj.metadata?.trialDays) && obj.payment_status !== 'paid')
        ? 'trialing'
        : 'active';
    if (userId) {
      await upsertHostingSubscription(env.DB, {
        userId,
        stripeCustomerId: obj.customer ?? null,
        stripeSubscriptionId: obj.subscription ?? null,
        plan,
        status,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
      });
      await ensureManagedUserSpace(env.DB, env, userId).catch(() => undefined);
      await resumePausedTrialProjects({ env, userId }).catch(() => undefined);
    }
    return Response.json({ received: true }, { headers: NO_STORE });
  }

  if (
    eventType === 'customer.subscription.created' ||
    eventType === 'customer.subscription.updated' ||
    eventType === 'customer.subscription.deleted'
  ) {
    const subscriptionId = obj.id ?? null;
    const customerId = obj.customer ?? null;
    const matched = await findSubscriptionUserByStripeIds(env.DB, { customerId, subscriptionId });
    const userId = obj.metadata?.userId ?? matched?.userId ?? null;
    const firstPriceId = obj.items?.data?.[0]?.price?.id ?? null;
    const plan =
      planForStripePriceId(stripe, firstPriceId) ?? parsePaidPlan(obj.metadata?.plan) ?? matched?.plan ?? 'starter';
    const status: SubscriptionStatus =
      eventType === 'customer.subscription.deleted' ? 'canceled' : normalizeStripeStatus(obj.status);
    const periodEndSec =
      (status === 'trialing' ? obj.trial_end : null) ??
      obj.current_period_end ??
      obj.items?.data?.[0]?.current_period_end ??
      null;
    if (userId) {
      await upsertHostingSubscription(env.DB, {
        userId,
        stripeCustomerId: customerId,
        stripeSubscriptionId: subscriptionId,
        plan,
        status,
        currentPeriodEnd: periodEndSec ? periodEndSec * 1000 : null,
        cancelAtPeriodEnd: obj.cancel_at_period_end === true,
      });
      if (status === 'active' || status === 'trialing') {
        await ensureManagedUserSpace(env.DB, env, userId).catch(() => undefined);
        await resumePausedTrialProjects({ env, userId }).catch(() => undefined);
      }
    }
    return Response.json({ received: true }, { headers: NO_STORE });
  }

  if (eventType === 'invoice.paid' || eventType === 'invoice.payment_succeeded') {
    const matched = await findSubscriptionUserByStripeIds(env.DB, {
      customerId: obj.customer ?? null,
      subscriptionId: obj.subscription ?? null,
    });
    if (matched) {
      // Stripe emits a $0 invoice when a free trial begins; keep status as `trialing` until a paid charge succeeds.
      const nextStatus: SubscriptionStatus =
        matched.status === 'trialing' && obj.amount_paid === 0 ? 'trialing' : 'active';
      await upsertHostingSubscription(env.DB, {
        userId: matched.userId,
        stripeCustomerId: obj.customer ?? null,
        stripeSubscriptionId: obj.subscription ?? null,
        plan: matched.plan,
        status: nextStatus,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
      });
      await ensureManagedUserSpace(env.DB, env, matched.userId).catch(() => undefined);
      await resumePausedTrialProjects({ env, userId: matched.userId }).catch(() => undefined);
    }
    return Response.json({ received: true }, { headers: NO_STORE });
  }

  if (eventType === 'invoice.payment_failed') {
    const matched = await findSubscriptionUserByStripeIds(env.DB, {
      customerId: obj.customer ?? null,
      subscriptionId: obj.subscription ?? null,
    });
    if (matched) {
      await upsertHostingSubscription(env.DB, {
        userId: matched.userId,
        stripeCustomerId: obj.customer ?? null,
        stripeSubscriptionId: obj.subscription ?? null,
        plan: matched.plan,
        status: 'past_due',
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
      });
    }
  }

  return Response.json({ received: true }, { headers: NO_STORE });
}

// ---------------------------------------------------------------------------------------------------------------
// Operator friend invites
// ---------------------------------------------------------------------------------------------------------------

/** `GET /api/operator/invites`: operator-only list of invited emails granted free hosting. */
export function operatorListInvitesAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    if (!isOperatorUser(env, session.user.id)) {
      return Response.json({ error: 'Not found.' }, { status: 404, headers: NO_STORE });
    }
    return Response.json({ invites: await listHostingInvites(env.DB) }, { headers: NO_STORE });
  });
}

const addInviteSchema = z.strictObject({
  email: z.email(),
  note: z.optional(z.string().check(z.maxLength(120))),
});

/** `POST /api/operator/invites/add`: operator grants free hosting to a friend by email. */
export function operatorAddInviteAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    if (!isOperatorUser(env, session.user.id)) {
      return Response.json({ error: 'Not found.' }, { status: 404, headers: NO_STORE });
    }
    const body = await readJsonRequest(request, addInviteSchema, 'Enter a valid email address.');
    if ('response' in body) {
      return body.response;
    }
    const added = await addHostingInvite(env.DB, {
      email: body.data.email,
      note: body.data.note ?? null,
      invitedBy: session.user.id,
    });
    if (added.existingUserId) {
      await ensureManagedUserSpace(env.DB, env, added.existingUserId).catch(() => undefined);
      await resumePausedTrialProjects({ env, userId: added.existingUserId }).catch(() => undefined);
    }
    return Response.json({ invites: await listHostingInvites(env.DB) }, { status: 201, headers: NO_STORE });
  });
}

const removeInviteSchema = z.strictObject({ email: z.email() });

/** `POST /api/operator/invites/remove`: operator revokes a free-hosting email invite. */
export function operatorRemoveInviteAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    if (!isOperatorUser(env, session.user.id)) {
      return Response.json({ error: 'Not found.' }, { status: 404, headers: NO_STORE });
    }
    const body = await readJsonRequest(request, removeInviteSchema, 'Name the email to remove.');
    if ('response' in body) {
      return body.response;
    }
    await removeHostingInvite(env.DB, body.data.email);
    return Response.json({ invites: await listHostingInvites(env.DB) }, { headers: NO_STORE });
  });
}
