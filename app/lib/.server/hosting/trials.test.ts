import { describe, expect, it, vi } from 'vitest';
import * as z from 'zod/mini';
import { SENDER } from '~/lib/.server/email-sender';
import { controlPlaneDatabase } from '~/test/control-plane-d1';
import {
  addHostingInvite,
  assertCanAddCollaborator,
  assertCanCreateProject,
  assertCanDeployProject,
  ensureFreeTrialStarted,
  resolveUserHostingPlan,
  upsertHostingSubscription,
} from './plans';
import {
  resumePausedTrialProjects,
  sweepHostingTrials,
  TRIAL_REMINDER_LEAD_MS,
  type OpenTrialAccountApi,
  type TrialCloudflareApi,
} from './trials';

const ACCOUNT_ID = 'acct-platform';
const BASE_NOW = 1_800_000_000_000;
const DAY_MS = 24 * 60 * 60_000;

function seedWorld() {
  const { database, db } = controlPlaneDatabase();
  database.exec(`
    INSERT INTO "user" (id, name, email, username, emailVerified, createdAt, updatedAt, email_proven_at) VALUES
      ('op', 'Operator', 'op@ghostbuild.dev', 'op', 1, 1, 1, 1),
      ('alice', 'Alice', 'Alice@Example.com', 'alice', 1, 1, 1, 1),
      ('lurker', 'Lurker', 'lurker@example.com', 'lurker', 1, 1, 1, 1),
      ('friend', 'Friend', 'friend@example.com', 'friend', 1, 1, 1, 1);
    INSERT INTO organizations (id, name, personal_user_id, created_at, updated_at) VALUES
      ('org-op', 'Op', 'op', 1, 1),
      ('org-alice', 'Alice', 'alice', 1, 1);
    INSERT INTO cloudflare_connections (id, org_id, account_id, account_name, status, connected_at, created_at, updated_at, connection_generation) VALUES
      ('conn-op', 'org-op', '${ACCOUNT_ID}', 'Managed', 'active', 1, 1, 1, 1),
      ('conn-alice', 'org-alice', '${ACCOUNT_ID}', 'Managed', 'active', 1, 1, 1, 1);
    INSERT INTO platform_hosting_backends (id, provider, account_id, host_connection_id, is_default, created_at, updated_at) VALUES
      ('cloudflare-default', 'cloudflare', '${ACCOUNT_ID}', 'conn-op', 1, 1, 1);
    INSERT INTO org_projects (id, connection_id, name, slug, artifact_repo, created_from, visibility, deploy_worker_name, site_url, created_by, created_at) VALUES
      ('22222222-2222-4222-8222-222222222222', 'conn-alice', 'Alice App', 'alice-app', 'r-a1', 'zip', 'public', 'cc-alice-app-22222222', 'https://cc-alice-app-22222222.ghostbuild.dev', 'alice', 1);
    INSERT INTO posts (id, project_id, author_id, commit_sha, site_url, status, shown_at, created_at, updated_at) VALUES
      ('post-alice', '22222222-2222-4222-8222-222222222222', 'alice', '${'a'.repeat(40)}', 'https://cc-alice-app-22222222.ghostbuild.dev', 'visible', 1, 1, 1);
  `);
  return { database, db };
}

function makeFakeCloudflareApi() {
  const calls: string[] = [];
  const api: TrialCloudflareApi = {
    listWorkerDomains: vi.fn(async (scriptName: string) => {
      calls.push(`listDomains:${scriptName}`);
      return [
        {
          id: 'dom-1',
          hostname: `${scriptName}.ghostbuild.dev`,
          zoneId: 'zone-gb',
          zoneName: 'ghostbuild.dev',
          environment: 'production',
        },
      ];
    }),
    detachWorkerDomain: vi.fn(async (domainId: string) => {
      calls.push(`detachDomain:${domainId}`);
    }),
    disableWorkerSubdomain: vi.fn(async (workerName: string) => {
      calls.push(`disableSubdomain:${workerName}`);
    }),
    workerBindings: vi.fn(async (workerName: string) => {
      calls.push(`workerBindings:${workerName}`);
      return [];
    }),
    enableWorkerSubdomain: vi.fn(async (workerName: string) => {
      calls.push(`enableSubdomain:${workerName}`);
    }),
    listAccountZones: vi.fn(async () => {
      calls.push('listZones');
      return [{ id: 'zone-gb', name: 'ghostbuild.dev', status: 'active' }];
    }),
    attachWorkerDomain: vi.fn(async ({ scriptName, hostname, zoneId }) => {
      calls.push(`attachDomain:${scriptName}:${hostname}:${zoneId}`);
      return { id: 'dom-2', hostname, zoneId, zoneName: 'ghostbuild.dev', environment: 'production' };
    }),
    getWorkersSubdomain: vi.fn(async () => 'ghostbuild'),
  };
  const openAccount: OpenTrialAccountApi = async () => api;
  return { api, openAccount, calls };
}

describe('7-day no-card free trial lifecycle', () => {
  it('starts once per normalized email hash, enforces trial caps, and resists delete-and-recreate resets', async () => {
    const { database, db } = seedWorld();
    const env = { OPERATOR_USER_IDS: 'op' };

    // Operators and invited friends do not create trial rows.
    await addHostingInvite(db, { email: 'friend@example.com', invitedBy: 'op' });
    expect(await ensureFreeTrialStarted(db, env, 'op', BASE_NOW)).toBeNull();
    expect(await ensureFreeTrialStarted(db, env, 'friend', BASE_NOW)).toBeNull();

    // First sign-in grants a 7-day trial with exact caps.
    const started = await ensureFreeTrialStarted(db, env, 'alice', BASE_NOW);
    expect(started).toEqual({
      startedAt: BASE_NOW,
      endsAt: BASE_NOW + 7 * DAY_MS,
      pausedAt: null,
      active: true,
      expired: false,
    });

    const plan = await resolveUserHostingPlan(db, env, 'alice', BASE_NOW + DAY_MS);
    expect(plan.tier).toBe('trial');
    expect(plan.limits).toMatchObject({
      label: 'Free Trial',
      maxProjects: 1,
      maxDeploysPerDay: 5,
      maxDeploysPerMonth: 35,
      maxCollaboratorsPerProject: 0,
      includedRequestsPerMonth: 100_000,
      includedStorageGb: 0.05,
      allowAddons: false,
      canHost: true,
    });

    // Alice already has 1 project -> creating a second is blocked with 403.
    expect(await assertCanCreateProject(db, env, 'alice', BASE_NOW + DAY_MS)).toMatchObject({
      allowed: false,
      status: 403,
      code: 'project_quota_exceeded',
    });

    // Collaborators are blocked during free trial.
    expect(
      await assertCanAddCollaborator(db, env, '22222222-2222-4222-8222-222222222222', 'alice', BASE_NOW + DAY_MS),
    ).toMatchObject({
      allowed: false,
      status: 402,
      code: 'hosting_plan_required',
    });

    // Storage snapshot over 50 MB blocks deploys on trial.
    database
      .prepare(
        'INSERT INTO hosting_usage_snapshots (user_id, requests_30d, storage_bytes, measured_at) VALUES (?, 0, ?, ?)',
      )
      .run('alice', 50_000_001, BASE_NOW + DAY_MS);
    expect(await assertCanDeployProject(db, env, 'alice', BASE_NOW + DAY_MS)).toMatchObject({
      allowed: false,
      status: 402,
      code: 'storage_quota_exceeded',
    });

    // Deleting Alice and re-creating a new user with the same email (different case) does NOT reset endsAt.
    database.exec(`
      DELETE FROM "user" WHERE id = 'alice';
      INSERT INTO "user" (id, name, email, username, emailVerified, createdAt, updatedAt, email_proven_at)
        VALUES ('alice-reborn', 'Alice', '  ALICE@example.com ', 'alice2', 1, 2, 2, 2);
    `);
    const relinked = await ensureFreeTrialStarted(db, env, 'alice-reborn', BASE_NOW + 10 * DAY_MS);
    expect(relinked).toMatchObject({
      startedAt: BASE_NOW,
      endsAt: BASE_NOW + 7 * DAY_MS,
      active: false,
      expired: true,
    });
    expect((await resolveUserHostingPlan(db, env, 'alice-reborn', BASE_NOW + 10 * DAY_MS)).tier).toBe('none');
  });

  it('sends a 48h reminder only to users with projects, pauses live Workers at day 7, and resumes on Starter upgrade', async () => {
    const { database, db } = seedWorld();
    const sentEmailSchema = z.object({ from: z.string(), to: z.string(), subject: z.string(), text: z.string() });
    const sentEmails: Array<z.infer<typeof sentEmailSchema>> = [];
    const env = {
      DB: db,
      OPERATOR_USER_IDS: 'op',
      APP_BASE_DOMAIN: 'ghostbuild.dev',
      SIGN_IN_EMAIL: {
        send: async (message: EmailMessage | EmailMessageBuilder) => {
          sentEmails.push(sentEmailSchema.parse(message));
          return { messageId: 'sent' };
        },
      },
    };
    const { openAccount, calls } = makeFakeCloudflareApi();

    await ensureFreeTrialStarted(db, env, 'alice', BASE_NOW);
    await ensureFreeTrialStarted(db, env, 'lurker', BASE_NOW);

    // Day 2: too early for reminder or pause.
    const day2 = await sweepHostingTrials({ env, scheduledTime: BASE_NOW + 2 * DAY_MS, openAccount });
    expect(day2).toEqual({ reminded: 0, paused: 0, pausedWorkers: 0, skipped: null });
    expect(sentEmails).toHaveLength(0);

    // Day 5 (inside 48h window): Alice gets 1 reminder; lurker (0 projects) is not spammed.
    const day5Time = BASE_NOW + 7 * DAY_MS - TRIAL_REMINDER_LEAD_MS + 60_000;
    const day5 = await sweepHostingTrials({ env, scheduledTime: day5Time, openAccount });
    expect(day5).toEqual({ reminded: 1, paused: 0, pausedWorkers: 0, skipped: null });
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]).toMatchObject({
      from: SENDER,
      to: 'Alice@Example.com',
      subject: 'Your GhostBuild free trial ends in 2 days',
    });
    expect(sentEmails[0]?.text).not.toContain('—');

    // Repeat sweep does not resend reminder.
    const day5Repeat = await sweepHostingTrials({ env, scheduledTime: day5Time + 15 * 60_000, openAccount });
    expect(day5Repeat).toEqual({ reminded: 0, paused: 0, pausedWorkers: 0, skipped: null });
    expect(sentEmails).toHaveLength(1);

    // Day 7 expiry: Alice's live Worker is paused (domain detached, workers.dev disabled, site_url cleared) and she is emailed.
    const day7Time = BASE_NOW + 7 * DAY_MS + 1_000;
    const day7 = await sweepHostingTrials({ env, scheduledTime: day7Time, openAccount });
    expect(day7).toEqual({ reminded: 0, paused: 2, pausedWorkers: 1, skipped: null });
    expect(calls).toEqual([
      'listDomains:cc-alice-app-22222222',
      'detachDomain:dom-1',
      'disableSubdomain:cc-alice-app-22222222',
    ]);
    expect(
      database
        .prepare('SELECT deploy_worker_name, site_url FROM org_projects WHERE id = ?')
        .get('22222222-2222-4222-8222-222222222222'),
    ).toEqual({
      deploy_worker_name: 'cc-alice-app-22222222',
      site_url: null,
    });
    expect(database.prepare('SELECT site_url FROM posts WHERE id = ?').get('post-alice')).toEqual({ site_url: '' });
    expect(sentEmails).toHaveLength(2);
    expect(sentEmails[1]).toMatchObject({
      from: SENDER,
      to: 'Alice@Example.com',
      subject: 'Your GhostBuild app is paused',
    });
    expect(sentEmails[1]?.text).not.toContain('—');

    // Expired trial blocks new deploys with 402.
    expect(await assertCanDeployProject(db, env, 'alice', day7Time)).toMatchObject({
      allowed: false,
      status: 402,
      code: 'hosting_plan_required',
    });

    // Upgrading to Starter and calling resumePausedTrialProjects restores the live domain & site_url immediately.
    await upsertHostingSubscription(db, {
      userId: 'alice',
      stripeCustomerId: 'cus_alice',
      stripeSubscriptionId: 'sub_alice',
      plan: 'starter',
      status: 'active',
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
    });
    calls.length = 0;
    const resumed = await resumePausedTrialProjects({ env, userId: 'alice', openAccount });
    expect(resumed).toEqual({ resumedWorkers: 1 });
    expect(calls).toEqual([
      'listZones',
      'workerBindings:cc-alice-app-22222222',
      'enableSubdomain:cc-alice-app-22222222',
      'attachDomain:cc-alice-app-22222222:cc-alice-app-22222222.ghostbuild.dev:zone-gb',
    ]);
    expect(
      database
        .prepare('SELECT deploy_worker_name, site_url FROM org_projects WHERE id = ?')
        .get('22222222-2222-4222-8222-222222222222'),
    ).toEqual({
      deploy_worker_name: 'cc-alice-app-22222222',
      site_url: 'https://cc-alice-app-22222222.ghostbuild.dev',
    });
    expect(database.prepare('SELECT site_url FROM posts WHERE id = ?').get('post-alice')).toEqual({
      site_url: 'https://cc-alice-app-22222222.ghostbuild.dev',
    });

    // Subsequent call is a clean no-op.
    expect(await resumePausedTrialProjects({ env, userId: 'alice', openAccount })).toEqual({ resumedWorkers: 0 });
  });
});
