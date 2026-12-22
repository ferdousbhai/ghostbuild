import { afterEach, describe, expect, it, vi } from 'vitest';
import * as z from 'zod/mini';
import { createAuthSession } from '~/lib/.server/auth';
import { ensureFreeTrialStarted, resolveUserHostingPlan } from '~/lib/.server/hosting/plans';
import { verifyStripeWebhookSignature } from '~/lib/.server/hosting/stripe';
import { controlPlaneDatabase, createProvenEmailUser, envWith } from '~/test/control-plane-d1';
import {
  billingCheckoutAction,
  billingConfirmAction,
  billingStatusAction,
  billingWebhookAction,
  operatorAddInviteAction,
  operatorListInvitesAction,
  operatorRemoveInviteAction,
} from './billing';

const ORIGIN = 'https://ghostbuild.dev';
const OPERATOR_ID = '4128ec6e-8d8b-4c8a-8f93-ea2973525d00';
const WEBHOOK_SECRET = 'whsec_test_secret_1234567890';
const STARTER_PRICE = 'price_starter_5';
const PRO_PRICE = 'price_pro_20';

async function signStripePayload(payload: string, secret: string, timestamp: number): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${payload}`));
  const hex = Array.from(new Uint8Array(mac))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  return `t=${timestamp},v1=${hex}`;
}

async function setupWorld() {
  const { database, db } = controlPlaneDatabase();
  database.exec(`
    INSERT INTO "user" (id, name, email, username, emailVerified, createdAt, updatedAt, email_proven_at)
      VALUES ('${OPERATOR_ID}', 'Operator', 'op@cloudchef.build', 'op', 1, 1, 1, 1);
  `);
  const op = { id: OPERATOR_ID };
  const alice = await createProvenEmailUser(db, 'alice@example.com');
  await db.prepare('UPDATE "user" SET username = ? WHERE id = ?').bind('alice', alice.id).run();

  database.exec(`
    INSERT INTO organizations (id, name, personal_user_id, created_at, updated_at)
      VALUES ('org-host', 'Platform', '${OPERATOR_ID}', 1, 1);
    INSERT INTO cloudflare_connections (id, org_id, account_id, account_name, status, connected_at, created_at, updated_at, connection_generation)
      VALUES ('conn-host', 'org-host', 'acct-platform', 'Platform', 'active', 1, 1, 1, 1);
    INSERT INTO platform_hosting_backends (id, provider, account_id, host_connection_id, is_default, created_at, updated_at)
      VALUES ('cloudflare-default', 'cloudflare', 'acct-platform', 'conn-host', 1, 1, 1);
  `);

  const env: Env = Object.assign(
    envWith({
      DB: db,
      OPERATOR_USER_IDS: OPERATOR_ID,
    }),
    {
      STRIPE_SECRET_KEY: 'sk_test_123',
      STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
      STRIPE_STARTER_PRICE_ID: STARTER_PRICE,
      STRIPE_PRO_PRICE_ID: PRO_PRICE,
    },
  );

  const opCookie = (await createAuthSession(env, op.id, new Request(`${ORIGIN}/`))).cookie.split(';')[0]!;
  const aliceCookie = (await createAuthSession(env, alice.id, new Request(`${ORIGIN}/`))).cookie.split(';')[0]!;

  return { db, env, op, alice, opCookie, aliceCookie };
}

describe('Stripe webhook signature verification', () => {
  it('accepts valid signatures and rejects tampered payloads or stale timestamps', async () => {
    const nowSec = 1_750_000_000;
    const payload = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed' });
    const header = await signStripePayload(payload, WEBHOOK_SECRET, nowSec);

    await expect(
      verifyStripeWebhookSignature({ payload, signatureHeader: header, webhookSecret: WEBHOOK_SECRET, nowSec }),
    ).resolves.toBe(true);
    await expect(
      verifyStripeWebhookSignature({
        payload: `${payload} `,
        signatureHeader: header,
        webhookSecret: WEBHOOK_SECRET,
        nowSec,
      }),
    ).resolves.toBe(false);
    await expect(
      verifyStripeWebhookSignature({ payload, signatureHeader: header, webhookSecret: 'whsec_wrong', nowSec }),
    ).resolves.toBe(false);
    await expect(
      verifyStripeWebhookSignature({
        payload,
        signatureHeader: header,
        webhookSecret: WEBHOOK_SECRET,
        nowSec: nowSec + 301,
      }),
    ).resolves.toBe(false);
  });
});

describe('billing & operator invites server handlers', () => {
  it('processes Stripe checkout, Pro upgrade, payment failure, and cancellation webhooks', async () => {
    const { db, env, alice, aliceCookie } = await setupWorld();
    const nowSec = Math.floor(Date.now() / 1000);

    type TestWebhookEvent = {
      type: string;
      data: {
        object: {
          id?: string;
          customer?: string;
          subscription?: string;
          client_reference_id?: string;
          status?: string;
          cancel_at_period_end?: boolean;
          current_period_end?: number;
          metadata?: { userId?: string; plan?: string };
          items?: { data: Array<{ price: { id: string } }> };
        };
      };
    };

    const postWebhook = async (event: TestWebhookEvent, badSig = false) => {
      const raw = JSON.stringify(event);
      const signature = badSig
        ? `t=${nowSec},v1=${'0'.repeat(64)}`
        : await signStripePayload(raw, WEBHOOK_SECRET, nowSec);
      return billingWebhookAction({
        env,
        request: new Request(`${ORIGIN}/api/billing/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'stripe-signature': signature },
          body: raw,
        }),
      });
    };

    // Invalid signature is rejected.
    expect((await postWebhook({ type: 'checkout.session.completed', data: { object: {} } }, true)).status).toBe(400);

    // Checkout activates Starter and auto-provisions Alice's personal managed space.
    const checkoutRes = await postWebhook({
      type: 'checkout.session.completed',
      data: {
        object: {
          customer: 'cus_alice',
          subscription: 'sub_alice',
          client_reference_id: alice.id,
          metadata: { userId: alice.id, plan: 'starter' },
        },
      },
    });
    expect(checkoutRes.status).toBe(200);
    expect((await resolveUserHostingPlan(db, env, alice.id)).tier).toBe('starter');

    const spaceRow = await db
      .prepare('SELECT id FROM organizations WHERE personal_user_id = ?')
      .bind(alice.id)
      .first<{ id: string }>();
    expect(spaceRow).not.toBeNull();

    // Subscription updated to Pro price upgrades tier immediately.
    const upgradeRes = await postWebhook({
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_alice',
          customer: 'cus_alice',
          status: 'active',
          cancel_at_period_end: true,
          current_period_end: nowSec + 86_400,
          items: { data: [{ price: { id: PRO_PRICE } }] },
        },
      },
    });
    expect(upgradeRes.status).toBe(200);
    const statusRes = await billingStatusAction({
      env,
      request: new Request(`${ORIGIN}/api/billing/status`, { headers: { cookie: aliceCookie } }),
    });
    const statusJson = z
      .looseObject({
        tier: z.string(),
        stripeEnabled: z.boolean(),
        subscription: z.nullable(
          z.looseObject({ plan: z.string(), cancelAtPeriodEnd: z.boolean(), canOpenPortal: z.boolean() }),
        ),
      })
      .parse(await statusRes.json());
    expect(statusJson).toMatchObject({
      tier: 'pro',
      stripeEnabled: true,
      subscription: { plan: 'pro', cancelAtPeriodEnd: true, canOpenPortal: true },
    });

    // Payment failure revokes active hosting until settled, and invoice.paid restores it.
    await postWebhook({
      type: 'invoice.payment_failed',
      data: { object: { customer: 'cus_alice', subscription: 'sub_alice' } },
    });
    expect((await resolveUserHostingPlan(db, env, alice.id)).tier).toBe('none');

    await postWebhook({
      type: 'invoice.paid',
      data: { object: { customer: 'cus_alice', subscription: 'sub_alice' } },
    });
    expect((await resolveUserHostingPlan(db, env, alice.id)).tier).toBe('pro');

    // Subscription deletion marks canceled.
    await postWebhook({
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_alice', customer: 'cus_alice', status: 'canceled' } },
    });
    expect((await resolveUserHostingPlan(db, env, alice.id)).subscription?.status).toBe('canceled');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('confirms Stripe checkout immediately on redirect and prevents duplicate subscriptions via billing portal', async () => {
    const { db, env, alice, aliceCookie } = await setupWorld();
    const nowSec = Math.floor(Date.now() / 1000);
    const stripeCalls: Array<{ url: string; method: string; body: string }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        const method = init?.method ?? 'GET';
        const body = init?.body ? String(init.body) : '';
        stripeCalls.push({ url, method, body });

        if (url === 'https://api.stripe.com/v1/checkout/sessions' && method === 'POST') {
          return Response.json({ id: 'cs_test_123', url: 'https://checkout.stripe.com/c/pay/cs_test_123' });
        }
        if (url === 'https://api.stripe.com/v1/billing_portal/sessions' && method === 'POST') {
          return Response.json({ url: 'https://billing.stripe.com/p/session/portal_123' });
        }
        if (url.startsWith('https://api.stripe.com/v1/checkout/sessions/cs_test_123')) {
          return Response.json({
            id: 'cs_test_123',
            status: 'complete',
            payment_status: 'paid',
            customer: 'cus_alice',
            client_reference_id: alice.id,
            metadata: { userId: alice.id, plan: 'starter' },
            subscription: {
              id: 'sub_alice_1',
              status: 'active',
              cancel_at_period_end: false,
              current_period_end: nowSec + 2_592_000,
              items: { data: [{ price: { id: STARTER_PRICE } }] },
            },
          });
        }
        if (url.startsWith('https://api.stripe.com/v1/checkout/sessions/cs_test_other')) {
          return Response.json({
            id: 'cs_test_other',
            status: 'complete',
            payment_status: 'paid',
            customer: 'cus_bob',
            client_reference_id: 'other-user-id',
            metadata: { userId: 'other-user-id', plan: 'pro' },
            subscription: 'sub_bob_1',
          });
        }
        return Response.json({ error: { message: 'unexpected stripe url' } }, { status: 404 });
      }),
    );

    // 1. First checkout creates a Checkout Session with session_id return template.
    const checkoutRes = await billingCheckoutAction({
      env,
      request: new Request(`${ORIGIN}/api/billing/checkout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: aliceCookie },
        body: JSON.stringify({ plan: 'starter' }),
      }),
    });
    expect(checkoutRes.status).toBe(200);
    expect(z.object({ url: z.string() }).parse(await checkoutRes.json())).toEqual({
      url: 'https://checkout.stripe.com/c/pay/cs_test_123',
    });
    expect(stripeCalls[0]?.body).toContain('session_id%3D%7BCHECKOUT_SESSION_ID%7D');

    // 2. Malformed sessionId rejected with 400; another user's session rejected with 403.
    const badId = await billingConfirmAction({
      env,
      request: new Request(`${ORIGIN}/api/billing/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: aliceCookie },
        body: JSON.stringify({ sessionId: 'not-a-stripe-session' }),
      }),
    });
    expect(badId.status).toBe(400);

    const wrongUser = await billingConfirmAction({
      env,
      request: new Request(`${ORIGIN}/api/billing/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: aliceCookie },
        body: JSON.stringify({ sessionId: 'cs_test_other' }),
      }),
    });
    expect(wrongUser.status).toBe(403);

    // 3. Valid completed checkout activates Starter and provisions Alice's personal space without waiting for webhooks.
    const confirmRes = await billingConfirmAction({
      env,
      request: new Request(`${ORIGIN}/api/billing/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: aliceCookie },
        body: JSON.stringify({ sessionId: 'cs_test_123' }),
      }),
    });
    expect(confirmRes.status).toBe(200);
    expect(
      z
        .looseObject({ tier: z.string(), subscription: z.nullable(z.looseObject({ status: z.string() })) })
        .parse(await confirmRes.json()),
    ).toMatchObject({
      tier: 'starter',
      subscription: { status: 'active' },
    });
    expect((await resolveUserHostingPlan(db, env, alice.id)).tier).toBe('starter');

    // 4. Clicking Pro while already subscribed to Starter opens Billing Portal instead of making a second subscription.
    const upgradeAttempt = await billingCheckoutAction({
      env,
      request: new Request(`${ORIGIN}/api/billing/checkout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: aliceCookie },
        body: JSON.stringify({ plan: 'pro' }),
      }),
    });
    expect(upgradeAttempt.status).toBe(200);
    expect(z.object({ url: z.string() }).parse(await upgradeAttempt.json())).toEqual({
      url: 'https://billing.stripe.com/p/session/portal_123',
    });
    expect(stripeCalls.at(-1)?.url).toBe('https://api.stripe.com/v1/billing_portal/sessions');
  });

  it('restricts invite endpoints to operators and lets operators add/list/remove friends', async () => {
    const { db, env, alice, opCookie, aliceCookie } = await setupWorld();

    // Non-operator gets 404.
    const forbiddenList = await operatorListInvitesAction({
      env,
      request: new Request(`${ORIGIN}/api/operator/invites`, { headers: { cookie: aliceCookie } }),
    });
    expect(forbiddenList.status).toBe(404);

    // Operator invites Alice (already signed up) — her personal space is provisioned automatically.
    const addRes = await operatorAddInviteAction({
      env,
      request: new Request(`${ORIGIN}/api/operator/invites/add`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: opCookie },
        body: JSON.stringify({ email: 'alice@example.com', note: 'Friend' }),
      }),
    });
    expect(addRes.status).toBe(201);
    const invitesSchema = z.object({
      invites: z.array(z.looseObject({ email: z.string(), signedUp: z.boolean(), username: z.nullable(z.string()) })),
    });
    expect(invitesSchema.parse(await addRes.json()).invites).toEqual([
      expect.objectContaining({ email: 'alice@example.com', signedUp: true, username: 'alice' }),
    ]);
    expect((await resolveUserHostingPlan(db, env, alice.id)).tier).toBe('invited');

    // Operator revokes invite.
    const removeRes = await operatorRemoveInviteAction({
      env,
      request: new Request(`${ORIGIN}/api/operator/invites/remove`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: opCookie },
        body: JSON.stringify({ email: 'alice@example.com' }),
      }),
    });
    expect(removeRes.status).toBe(200);
    expect(invitesSchema.parse(await removeRes.json()).invites).toEqual([]);
    expect((await resolveUserHostingPlan(db, env, alice.id)).tier).toBe('none');
  });

  it('supports Scale ($50/mo) checkout via inline price_data when STRIPE_SCALE_PRICE_ID is unset and confirms to scale', async () => {
    const { db, env, alice, aliceCookie } = await setupWorld();
    const nowSec = Math.floor(Date.now() / 1000);
    const stripeBodies: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === 'https://api.stripe.com/v1/checkout/sessions' && init?.method === 'POST') {
          stripeBodies.push(String(init.body ?? ''));
          return Response.json({ id: 'cs_scale_123', url: 'https://checkout.stripe.com/c/pay/cs_scale_123' });
        }
        if (url.startsWith('https://api.stripe.com/v1/checkout/sessions/cs_scale_123')) {
          return Response.json({
            id: 'cs_scale_123',
            status: 'complete',
            payment_status: 'paid',
            customer: 'cus_alice_scale',
            client_reference_id: alice.id,
            metadata: { userId: alice.id, plan: 'scale' },
            subscription: {
              id: 'sub_alice_scale',
              status: 'active',
              cancel_at_period_end: false,
              current_period_end: nowSec + 2_592_000,
              items: { data: [{ price: { id: 'price_inline_generated' } }] },
            },
          });
        }
        return Response.json({ error: { message: 'unexpected stripe url' } }, { status: 404 });
      }),
    );

    const checkoutRes = await billingCheckoutAction({
      env,
      request: new Request(`${ORIGIN}/api/billing/checkout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: aliceCookie },
        body: JSON.stringify({ plan: 'scale' }),
      }),
    });
    expect(checkoutRes.status).toBe(200);
    expect(stripeBodies[0]).toContain('unit_amount%5D=5000');
    expect(stripeBodies[0]).toContain('metadata%5Bplan%5D=scale');

    const confirmRes = await billingConfirmAction({
      env,
      request: new Request(`${ORIGIN}/api/billing/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: aliceCookie },
        body: JSON.stringify({ sessionId: 'cs_scale_123' }),
      }),
    });
    expect(confirmRes.status).toBe(200);
    const resolved = await resolveUserHostingPlan(db, env, alice.id);
    expect(resolved.tier).toBe('scale');
    expect(resolved.limits.includedRequestsPerMonth).toBe(50_000_000);
    expect(resolved.limits.includedStorageGb).toBe(25);
    expect(resolved.limits.maxCollaboratorsPerProject).toBe(15);
  });

  it('surfaces active no-card trial status, bills Starter directly without double-trialing, and handles Stripe trialing webhooks', async () => {
    const { db, env, alice, aliceCookie } = await setupWorld();
    const nowSec = Math.floor(Date.now() / 1000);
    const trialEndSec = nowSec + 7 * 86_400;
    const stripeCalls: Array<{ url: string; body: string }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === 'https://api.stripe.com/v1/checkout/sessions' && init?.method === 'POST') {
          stripeCalls.push({ url, body: String(init.body ?? '') });
          return Response.json({ id: 'cs_test_starter_1', url: 'https://checkout.stripe.com/c/pay/cs_test_starter_1' });
        }
        if (url.startsWith('https://api.stripe.com/v1/checkout/sessions/cs_test_starter_1')) {
          return Response.json({
            id: 'cs_test_starter_1',
            status: 'complete',
            payment_status: 'paid',
            customer: 'cus_alice_starter',
            client_reference_id: alice.id,
            metadata: { userId: alice.id, plan: 'starter' },
            subscription: {
              id: 'sub_alice_starter',
              status: 'active',
              current_period_end: nowSec + 30 * 86_400,
              cancel_at_period_end: false,
              items: { data: [{ price: { id: STARTER_PRICE }, current_period_end: nowSec + 30 * 86_400 }] },
            },
          });
        }
        return Response.json({ error: { message: 'unexpected stripe url' } }, { status: 404 });
      }),
    );

    type TrialWebhookEvent = {
      type: string;
      data: {
        object: {
          id?: string;
          customer?: string;
          subscription?: string;
          payment_status?: string;
          amount_paid?: number;
          status?: string;
          trial_end?: number;
          client_reference_id?: string;
          metadata?: { userId?: string; plan?: string; trialDays?: string };
        };
      };
    };

    const postWebhook = async (event: TrialWebhookEvent) => {
      const raw = JSON.stringify(event);
      const signature = await signStripePayload(raw, WEBHOOK_SECRET, nowSec);
      return billingWebhookAction({
        env,
        request: new Request(`${ORIGIN}/api/billing/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'stripe-signature': signature },
          body: raw,
        }),
      });
    };

    // Start Alice's 7-day no-card free trial and verify status payload.
    await ensureFreeTrialStarted(db, env, alice.id);
    const trialStatus = z
      .looseObject({
        tier: z.string(),
        trial: z.nullable(z.looseObject({ active: z.boolean(), expired: z.boolean() })),
      })
      .parse(
        await (
          await billingStatusAction({
            env,
            request: new Request(`${ORIGIN}/api/billing/status`, { headers: { cookie: aliceCookie } }),
          })
        ).json(),
      );
    expect(trialStatus).toMatchObject({
      tier: 'trial',
      trial: { active: true, expired: false },
    });

    // Upgrading to Starter or Pro does NOT inject a second Stripe trial_period_days.
    await billingCheckoutAction({
      env,
      request: new Request(`${ORIGIN}/api/billing/checkout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: aliceCookie },
        body: JSON.stringify({ plan: 'starter' }),
      }),
    });
    expect(stripeCalls[0]?.body).not.toContain('trial_period_days');

    // Redirect confirmation upgrades Alice from trial -> active Starter.
    const confirmRes = await billingConfirmAction({
      env,
      request: new Request(`${ORIGIN}/api/billing/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: aliceCookie },
        body: JSON.stringify({ sessionId: 'cs_test_starter_1' }),
      }),
    });
    expect(confirmRes.status).toBe(200);
    expect(
      z
        .looseObject({
          tier: z.string(),
          subscription: z.nullable(z.looseObject({ status: z.string() })),
        })
        .parse(await confirmRes.json()),
    ).toMatchObject({
      tier: 'starter',
      subscription: { status: 'active' },
    });

    // Stripe trialing webhooks (e.g. from a promo) still transition cleanly to active on paid invoice.
    await postWebhook({
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_alice_starter',
          customer: 'cus_alice_starter',
          status: 'trialing',
          trial_end: trialEndSec,
        },
      },
    });
    await postWebhook({
      type: 'invoice.paid',
      data: { object: { customer: 'cus_alice_starter', subscription: 'sub_alice_starter', amount_paid: 0 } },
    });
    expect((await resolveUserHostingPlan(db, env, alice.id)).subscription).toMatchObject({
      status: 'trialing',
      currentPeriodEnd: trialEndSec * 1000,
    });

    await postWebhook({
      type: 'invoice.paid',
      data: { object: { customer: 'cus_alice_starter', subscription: 'sub_alice_starter', amount_paid: 500 } },
    });
    expect((await resolveUserHostingPlan(db, env, alice.id)).subscription?.status).toBe('active');
  });
});
