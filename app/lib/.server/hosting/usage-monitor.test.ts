import { describe, expect, it, vi } from 'vitest';
import * as z from 'zod/mini';
import { projectResourcePrefix } from '~/lib/.server/cloudflare/deploy-api-policy';
import { SENDER } from '~/lib/.server/email-sender';
import { controlPlaneDatabase } from '~/test/control-plane-d1';
import { ensureFreeTrialStarted, resolveUserHostingPlan, upsertHostingSubscription } from './plans';
import {
  sweepManagedHostingUsage,
  USAGE_SWEEP_INTERVAL_MS,
  USAGE_WARNING_COOLDOWN_MS,
  USAGE_WARNING_THRESHOLD,
} from './usage-monitor';

const ACCOUNT_ID = 'acct-platform';
const BASE_NOW = 1_800_000_000_000;

function seedWorld() {
  const { database, db } = controlPlaneDatabase();
  database.exec(`
    INSERT INTO "user" (id, name, email, username, emailVerified, createdAt, updatedAt) VALUES
      ('op', 'Operator', 'op@ghostbuild.dev', 'op', 1, 1, 1),
      ('alice', 'Alice', 'alice@example.com', 'alice', 1, 1, 1),
      ('bob', 'Bob', 'bob@example.com', 'bob', 1, 1, 1);
    INSERT INTO organizations (id, name, personal_user_id, created_at, updated_at) VALUES
      ('org-op', 'Op', 'op', 1, 1),
      ('org-alice', 'Alice', 'alice', 1, 1),
      ('org-bob', 'Bob', 'bob', 1, 1);
    INSERT INTO cloudflare_connections (id, org_id, account_id, account_name, status, connected_at, created_at, updated_at, connection_generation) VALUES
      ('conn-op', 'org-op', '${ACCOUNT_ID}', 'Managed', 'active', 1, 1, 1, 1),
      ('conn-alice', 'org-alice', '${ACCOUNT_ID}', 'Managed', 'active', 1, 1, 1, 1),
      ('conn-bob', 'org-bob', '${ACCOUNT_ID}', 'Managed', 'active', 1, 1, 1, 1);
    INSERT INTO platform_hosting_backends (id, provider, account_id, host_connection_id, is_default, created_at, updated_at) VALUES
      ('cloudflare-default', 'cloudflare', '${ACCOUNT_ID}', 'conn-op', 1, 1, 1);
    INSERT INTO org_projects (id, connection_id, name, slug, artifact_repo, created_from, deploy_worker_name, created_by, created_at) VALUES
      ('11111111-1111-4111-8111-111111111111', 'conn-op', 'Op App', 'op-app', 'r-op', 'zip', 'op-worker', 'op', 1),
      ('22222222-2222-4222-8222-222222222222', 'conn-alice', 'Alice One', 'alice-one', 'r-a1', 'zip', 'alice-worker-1', 'alice', 1),
      ('33333333-3333-4333-8333-333333333333', 'conn-alice', 'Alice Two', 'alice-two', 'r-a2', 'zip', 'alice-worker-2', 'alice', 1),
      ('44444444-4444-4444-8444-444444444444', 'conn-bob', 'Bob App', 'bob-app', 'r-b1', 'zip', 'bob-worker', 'bob', 1);
  `);
  return { database, db };
}

function makeGraphqlFetcher(args: {
  workers: Array<{ scriptName: string; requests: number }>;
  buckets?: Array<{ bucketName: string; payloadSize: number; metadataSize?: number }>;
}) {
  return vi.fn<typeof fetch>(async () =>
    Response.json({
      data: {
        viewer: {
          accounts: [
            {
              workersInvocationsAdaptive: args.workers.map((item) => ({
                sum: { requests: item.requests },
                dimensions: { scriptName: item.scriptName },
              })),
              r2StorageAdaptiveGroups: (args.buckets ?? []).map((item) => ({
                max: { payloadSize: item.payloadSize, metadataSize: item.metadataSize ?? 0 },
                dimensions: { bucketName: item.bucketName },
              })),
            },
          ],
        },
      },
    }),
  );
}

describe('managed hosting daily Cloudflare usage monitor', () => {
  it('aggregates 30-day requests + R2 storage per owner, skips operators, emails at >=80%, and respects cooldowns', async () => {
    const { db } = seedWorld();
    await upsertHostingSubscription(db, {
      userId: 'alice',
      stripeCustomerId: 'cus_alice',
      stripeSubscriptionId: 'sub_alice',
      plan: 'starter',
      status: 'active',
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
    });
    await upsertHostingSubscription(db, {
      userId: 'bob',
      stripeCustomerId: 'cus_bob',
      stripeSubscriptionId: 'sub_bob',
      plan: 'pro',
      status: 'active',
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
    });

    const sentEmailSchema = z.object({
      from: z.string(),
      to: z.string(),
      subject: z.string(),
      text: z.string(),
    });
    const sentEmails: Array<z.infer<typeof sentEmailSchema>> = [];
    const env = {
      DB: db,
      OPERATOR_USER_IDS: 'op',
      PLATFORM_HOSTING_ACCOUNT_ID: ACCOUNT_ID,
      PLATFORM_HOSTING_API_TOKEN: 'cf-token-test',
      SIGN_IN_EMAIL: {
        send: async (message: EmailMessage | EmailMessageBuilder) => {
          sentEmails.push(sentEmailSchema.parse(message));
          return { messageId: 'sent' };
        },
      },
    };

    const bobBucket = `${projectResourcePrefix('44444444-4444-4444-8444-444444444444')}storage`;
    const fetcher = makeGraphqlFetcher({
      workers: [
        // Operator worker has huge traffic but must be ignored.
        { scriptName: 'op-worker', requests: 900_000_000 },
        // Alice (Starter: 1M reqs/mo) hits 850k across two apps => 85% >= 80%.
        { scriptName: 'alice-worker-1', requests: 500_000 },
        { scriptName: 'alice-worker-2', requests: 350_000 },
        // Bob (Pro: 10M reqs/mo, 5 GB storage) has low requests (200k) but 4.2 GB storage => 84% >= 80%.
        { scriptName: 'bob-worker', requests: 200_000 },
      ],
      buckets: [{ bucketName: bobBucket, payloadSize: 4_150_000_000, metadataSize: 50_000_000 }],
    });

    expect(USAGE_WARNING_THRESHOLD).toBe(0.8);
    const first = await sweepManagedHostingUsage({ env, scheduledTime: BASE_NOW, fetcher });
    expect(first).toEqual({ checked: 2, warned: 2, skipped: null });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(sentEmails).toHaveLength(2);

    const aliceMail = sentEmails.find((item) => item.to === 'alice@example.com');
    expect(aliceMail?.from).toBe(SENDER);
    expect(aliceMail?.subject).toBe('GhostBuild usage is at 85% of your Starter plan');
    expect(aliceMail?.text).toContain('850k / 1M');
    expect(aliceMail?.text).toContain('Upgrade to Pro ($20/mo');
    expect(aliceMail?.text).not.toContain('—');

    const bobMail = sentEmails.find((item) => item.to === 'bob@example.com');
    expect(bobMail?.subject).toBe('GhostBuild usage is at 84% of your Pro plan');
    expect(bobMail?.text).toContain('4.2 GB / 5 GB');
    expect(bobMail?.text).toContain('Upgrade to Scale ($50/mo');

    // Stored snapshots are surfaced by resolveUserHostingPlan.
    const alicePlan = await resolveUserHostingPlan(db, env, 'alice', BASE_NOW);
    expect(alicePlan.usage).toMatchObject({
      requests30d: 850_000,
      storageBytes: 0,
      usageMeasuredAt: BASE_NOW,
    });
    const bobPlan = await resolveUserHostingPlan(db, env, 'bob', BASE_NOW);
    expect(bobPlan.usage).toMatchObject({
      requests30d: 200_000,
      storageBytes: 4_200_000_000,
      usageMeasuredAt: BASE_NOW,
    });

    // Running again 15 minutes later skips GraphQL because of the 23h sweep interval.
    const throttled = await sweepManagedHostingUsage({ env, scheduledTime: BASE_NOW + 15 * 60_000, fetcher });
    expect(throttled).toEqual({ checked: 0, warned: 0, skipped: 'recently_checked' });
    expect(fetcher).toHaveBeenCalledOnce();

    // Running next day measures usage again but does NOT re-email within the 14-day cooldown.
    const nextDay = await sweepManagedHostingUsage({
      env,
      scheduledTime: BASE_NOW + USAGE_SWEEP_INTERVAL_MS + 60_000,
      fetcher,
    });
    expect(nextDay).toEqual({ checked: 2, warned: 0, skipped: null });
    expect(sentEmails).toHaveLength(2);

    // If Alice upgrades to Scale and hits 82% of Scale (41M reqs), she gets a new Scale warning immediately (tier changed).
    await upsertHostingSubscription(db, {
      userId: 'alice',
      stripeCustomerId: 'cus_alice',
      stripeSubscriptionId: 'sub_alice',
      plan: 'scale',
      status: 'active',
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
    });
    const scaleFetcher = makeGraphqlFetcher({
      workers: [
        { scriptName: 'alice-worker-1', requests: 41_000_000 },
        { scriptName: 'bob-worker', requests: 200_000 },
      ],
      buckets: [{ bucketName: bobBucket, payloadSize: 4_200_000_000 }],
    });
    const afterUpgrade = await sweepManagedHostingUsage({
      env,
      scheduledTime: BASE_NOW + 2 * USAGE_SWEEP_INTERVAL_MS + 120_000,
      fetcher: scaleFetcher,
    });
    expect(afterUpgrade).toEqual({ checked: 2, warned: 1, skipped: null });
    expect(sentEmails.at(-1)).toMatchObject({
      to: 'alice@example.com',
      subject: 'GhostBuild usage is at 82% of your Scale plan',
    });
    expect(sentEmails.at(-1)?.text).toContain('support@ghostbuild.dev');

    // After 14 days cooldown expires, Bob can be warned again.
    const afterCooldown = await sweepManagedHostingUsage({
      env,
      scheduledTime: BASE_NOW + USAGE_WARNING_COOLDOWN_MS + 60_000,
      fetcher: scaleFetcher,
    });
    expect(afterCooldown).toEqual({ checked: 2, warned: 1, skipped: null });
    expect(sentEmails.at(-1)?.to).toBe('bob@example.com');
  });

  it('skips cleanly when no platform API token is configured or no non-operator projects exist', async () => {
    const { database, db } = seedWorld();
    const noToken = await sweepManagedHostingUsage({
      env: { DB: db, OPERATOR_USER_IDS: 'op' },
      scheduledTime: BASE_NOW,
    });
    expect(noToken).toEqual({ checked: 0, warned: 0, skipped: 'no_token' });

    database.exec(`DELETE FROM org_projects WHERE created_by <> 'op'`);
    const noManaged = await sweepManagedHostingUsage({
      env: { DB: db, OPERATOR_USER_IDS: 'op', PLATFORM_HOSTING_API_TOKEN: 'cf-token-test' },
      scheduledTime: BASE_NOW,
    });
    expect(noManaged).toEqual({ checked: 0, warned: 0, skipped: 'no_managed_projects' });
  });

  it('formats 50 MB trial storage cleanly and recommends Starter ($5/mo) on 80% trial warning', async () => {
    const { db } = seedWorld();
    await ensureFreeTrialStarted(db, { OPERATOR_USER_IDS: 'op' }, 'alice', BASE_NOW);
    const sentEmailSchema = z.object({ to: z.string(), subject: z.string(), text: z.string() });
    const sentEmails: Array<z.infer<typeof sentEmailSchema>> = [];
    const env = {
      DB: db,
      OPERATOR_USER_IDS: 'op',
      PLATFORM_HOSTING_ACCOUNT_ID: ACCOUNT_ID,
      PLATFORM_HOSTING_API_TOKEN: 'cf-token-test',
      SIGN_IN_EMAIL: {
        send: async (message: EmailMessage | EmailMessageBuilder) => {
          sentEmails.push(sentEmailSchema.parse(message));
          return { messageId: 'sent' };
        },
      },
    };
    const fetcher = makeGraphqlFetcher({
      workers: [{ scriptName: 'alice-worker-1', requests: 85_000 }],
    });
    const result = await sweepManagedHostingUsage({ env, scheduledTime: BASE_NOW, fetcher });
    expect(result).toEqual({ checked: 2, warned: 1, skipped: null });
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]?.subject).toBe('GhostBuild usage is at 85% of your Free Trial plan');
    expect(sentEmails[0]?.text).toContain('85k / 100k');
    expect(sentEmails[0]?.text).toContain('/ 50 MB');
    expect(sentEmails[0]?.text).toContain('Upgrade to Starter ($5/mo');
  });
});
