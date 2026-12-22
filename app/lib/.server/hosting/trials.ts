import type { CloudflareConnection } from '~/lib/.server/cloudflare/cloudflare-connection-repository';
import { openConnectionAccountApi } from '~/lib/.server/cloudflare/connection-account-api';
import { isCloudChefResourceName } from '~/lib/.server/cloudflare/deploy-api-policy';
import type { AccountZone, UserCloudflareAccountApi } from '~/lib/.server/cloudflare/user-account-api';
import { SENDER } from '~/lib/.server/email-sender';
import { isOperatorUser, resolveUserHostingPlan, trialEmailHash } from './plans';
import { findDefaultPlatformBackend } from './platform-hosting';
import { readPlatformHostingConfig, type PlatformHostingBackend, type PlatformHostingEnv } from './types';

/** Send the trial expiry reminder 48 hours before day 7. */
export const TRIAL_REMINDER_LEAD_MS = 48 * 60 * 60_000;
const TRIAL_SWEEP_BATCH_LIMIT = 50;

export type TrialCloudflareApi = Pick<
  UserCloudflareAccountApi,
  | 'listWorkerDomains'
  | 'detachWorkerDomain'
  | 'disableWorkerSubdomain'
  | 'workerBindings'
  | 'enableWorkerSubdomain'
  | 'listAccountZones'
  | 'attachWorkerDomain'
  | 'getWorkersSubdomain'
>;

export type OpenTrialAccountApi = (
  env: Env,
  connection: Pick<CloudflareConnection, 'accountId' | 'credentialHandle'>,
) => Promise<TrialCloudflareApi>;

type TrialEnv = Pick<Env, 'DB'> & Partial<Pick<Env, 'SIGN_IN_EMAIL'>> & PlatformHostingEnv;

type TrialCandidateRow = {
  email_hash: string;
  user_id: string | null;
  ends_at: number;
  email: string | null;
};

type ManagedWorkerProjectRow = {
  id: string;
  name: string;
  deploy_worker_name: string | null;
};

export type TrialSweepSummary = {
  reminded: number;
  paused: number;
  pausedWorkers: number;
  skipped: 'no_backend' | null;
};

function matchBaseDomainZone(baseDomain: string, zones: readonly AccountZone[]): AccountZone | null {
  const normalized = baseDomain
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '');
  if (!normalized) {
    return null;
  }
  const matches = zones
    .filter((zone) => {
      const zoneName = zone.name.toLowerCase();
      return normalized === zoneName || normalized.endsWith(`.${zoneName}`);
    })
    .sort((left, right) => right.name.length - left.name.length);
  return matches[0] ?? null;
}

async function openPlatformAccountApi(
  env: TrialEnv,
  backend: PlatformHostingBackend,
  openAccount: OpenTrialAccountApi,
): Promise<TrialCloudflareApi> {
  const authRow = await env.DB.prepare(
    'SELECT credential_handle FROM cloudflare_authorizations WHERE account_id = ?1 LIMIT 1',
  )
    .bind(backend.accountId)
    .first<{ credential_handle: string | null }>()
    .catch(() => null);
  // SAFETY: `openConnectionAccountApi` only reads `PLATFORM_HOSTING_*` and Cloudflare vault bindings from `env`.
  return openAccount(env as Env, {
    accountId: backend.accountId,
    credentialHandle: authRow?.credential_handle ?? null,
  });
}

async function listManagedUserProjects(
  db: D1Database,
  accountId: string,
  userId: string,
): Promise<ManagedWorkerProjectRow[]> {
  const { results } = await db
    .prepare(
      `SELECT projects.id, projects.name, projects.deploy_worker_name
       FROM org_projects AS projects
       JOIN cloudflare_connections AS connections ON connections.id = projects.connection_id
       WHERE connections.account_id = ?1
         AND connections.status = 'active'
         AND projects.created_by = ?2`,
    )
    .bind(accountId, userId)
    .all<ManagedWorkerProjectRow>();
  return results;
}

function buildTrialReminderEmail(endsAt: number) {
  const endDate = new Date(endsAt).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
  return {
    subject: 'Your GhostBuild free trial ends in 2 days',
    text: [
      `Your 7-day GhostBuild free trial ends on ${endDate}.`,
      '',
      'When the trial ends, your live app pauses automatically. Your code stays safe and downloadable as a ZIP anytime.',
      '',
      'Upgrade to Starter ($5/mo for 3 apps, 1M visits, and 1 GB) to keep your app online:',
      'https://ghostbuild.dev/pricing?checkout=starter',
    ].join('\n'),
  };
}

function buildTrialPausedEmail() {
  return {
    subject: 'Your GhostBuild app is paused',
    text: [
      'Your 7-day GhostBuild free trial ended, so your live app is paused.',
      '',
      'Your code stays safe and downloadable as a ZIP anytime.',
      '',
      'Upgrade to Starter ($5/mo) to bring your app right back online:',
      'https://ghostbuild.dev/pricing?checkout=starter',
    ].join('\n'),
  };
}

/**
 * Pauses every live managed Worker owned by `userId` by detaching its custom domains and disabling its
 * `*.workers.dev` route while keeping the Worker script, secrets, and git repository intact for instant resume.
 */
async function pauseTrialProjects(args: {
  env: TrialEnv;
  backend: PlatformHostingBackend;
  userId: string;
  emailHash: string;
  now: number;
  openAccount?: OpenTrialAccountApi;
}): Promise<{ pausedWorkers: number }> {
  const projects = await listManagedUserProjects(args.env.DB, args.backend.accountId, args.userId);
  const deployed = projects.filter(
    (project): project is ManagedWorkerProjectRow & { deploy_worker_name: string } =>
      Boolean(project.deploy_worker_name) && !isCloudChefResourceName(project.deploy_worker_name ?? ''),
  );

  let pausedWorkers = 0;
  if (deployed.length > 0) {
    const api = await openPlatformAccountApi(args.env, args.backend, args.openAccount ?? openConnectionAccountApi);
    for (const project of deployed) {
      const domains = await api.listWorkerDomains(project.deploy_worker_name);
      for (const domain of domains) {
        await api.detachWorkerDomain(domain.id);
      }
      await api.disableWorkerSubdomain(project.deploy_worker_name);
      await args.env.DB.batch([
        args.env.DB.prepare('UPDATE org_projects SET site_url = NULL WHERE id = ?1').bind(project.id),
        args.env.DB.prepare("UPDATE posts SET site_url = '' WHERE project_id = ?1").bind(project.id),
      ]);
      pausedWorkers += 1;
    }
  }

  await args.env.DB.prepare('UPDATE hosting_trials SET paused_at = ?1 WHERE email_hash = ?2')
    .bind(args.now, args.emailHash)
    .run();

  return { pausedWorkers };
}

/**
 * Re-attaches live routes for any projects paused when `userId`'s 7-day no-card trial expired, immediately
 * bringing their app back online upon upgrading to a paid plan or receiving an operator invite.
 */
export async function resumePausedTrialProjects(args: {
  env: TrialEnv;
  userId: string;
  openAccount?: OpenTrialAccountApi;
}): Promise<{ resumedWorkers: number }> {
  const userRow = await args.env.DB.prepare('SELECT email FROM "user" WHERE id = ?1')
    .bind(args.userId)
    .first<{ email: string | null }>()
    .catch(() => null);
  const emailHash = userRow?.email ? await trialEmailHash(userRow.email) : null;
  const pausedRow = emailHash
    ? await args.env.DB.prepare(
        `SELECT email_hash FROM hosting_trials
         WHERE (email_hash = ?1 OR user_id = ?2) AND paused_at IS NOT NULL
         LIMIT 1`,
      )
        .bind(emailHash, args.userId)
        .first<{ email_hash: string }>()
        .catch(() => null)
    : await args.env.DB.prepare(
        'SELECT email_hash FROM hosting_trials WHERE user_id = ?1 AND paused_at IS NOT NULL LIMIT 1',
      )
        .bind(args.userId)
        .first<{ email_hash: string }>()
        .catch(() => null);

  if (!pausedRow) {
    return { resumedWorkers: 0 };
  }

  const backend = await findDefaultPlatformBackend(args.env.DB, args.env);
  if (!backend || backend.provider !== 'cloudflare') {
    await args.env.DB.prepare('UPDATE hosting_trials SET paused_at = NULL WHERE email_hash = ?1')
      .bind(pausedRow.email_hash)
      .run()
      .catch(() => undefined);
    return { resumedWorkers: 0 };
  }

  const projects = await listManagedUserProjects(args.env.DB, backend.accountId, args.userId);
  const deployed = projects.filter(
    (project): project is ManagedWorkerProjectRow & { deploy_worker_name: string } =>
      Boolean(project.deploy_worker_name) && !isCloudChefResourceName(project.deploy_worker_name ?? ''),
  );

  let resumedWorkers = 0;
  if (deployed.length > 0) {
    const api = await openPlatformAccountApi(args.env, backend, args.openAccount ?? openConnectionAccountApi);
    const appBaseDomain = readPlatformHostingConfig(args.env).appBaseDomain;
    const zone = appBaseDomain
      ? matchBaseDomainZone(appBaseDomain, await api.listAccountZones().catch((): AccountZone[] => []))
      : null;
    const workersSubdomain = zone ? null : await api.getWorkersSubdomain().catch(() => null);

    for (const project of deployed) {
      const bindings = await api.workerBindings(project.deploy_worker_name);
      if (bindings === null) {
        continue;
      }
      await api.enableWorkerSubdomain(project.deploy_worker_name).catch(() => undefined);
      let liveUrl: string | null = null;
      if (zone && appBaseDomain) {
        const hostname = `${project.deploy_worker_name}.${appBaseDomain.toLowerCase()}`;
        await api.attachWorkerDomain({
          scriptName: project.deploy_worker_name,
          hostname,
          zoneId: zone.id,
        });
        liveUrl = `https://${hostname}`;
      } else if (workersSubdomain) {
        liveUrl = `https://${project.deploy_worker_name}.${workersSubdomain}.workers.dev`;
      }
      if (liveUrl) {
        await args.env.DB.batch([
          args.env.DB.prepare('UPDATE org_projects SET site_url = ?1 WHERE id = ?2').bind(liveUrl, project.id),
          args.env.DB.prepare('UPDATE posts SET site_url = ?1 WHERE project_id = ?2').bind(liveUrl, project.id),
        ]);
      }
      resumedWorkers += 1;
    }
  }

  await args.env.DB.prepare('UPDATE hosting_trials SET paused_at = NULL WHERE email_hash = ?1')
    .bind(pausedRow.email_hash)
    .run();

  return { resumedWorkers };
}

/**
 * Scheduled lifecycle sweep for 7-day no-card free trials:
 * 1. Emails users who created a project 48 hours before their trial ends.
 * 2. Pauses live apps once day 7 passes without a paid upgrade or invite, and emails affected owners.
 */
export async function sweepHostingTrials(args: {
  env: TrialEnv;
  scheduledTime: number;
  openAccount?: OpenTrialAccountApi;
}): Promise<TrialSweepSummary> {
  const now = args.scheduledTime;
  const backend = await findDefaultPlatformBackend(args.env.DB, args.env);
  if (!backend || backend.provider !== 'cloudflare') {
    return { reminded: 0, paused: 0, pausedWorkers: 0, skipped: 'no_backend' };
  }

  let reminded = 0;
  let paused = 0;
  let pausedWorkers = 0;

  if (args.env.SIGN_IN_EMAIL) {
    const { results: reminderRows } = await args.env.DB.prepare(
      `SELECT t.email_hash, t.user_id, t.ends_at, u.email
       FROM hosting_trials AS t
       JOIN "user" AS u ON u.id = t.user_id
       WHERE t.paused_at IS NULL
         AND t.reminder_sent_at IS NULL
         AND t.ends_at > ?1
         AND t.ends_at <= ?2
         AND NOT EXISTS (SELECT 1 FROM hosting_subscriptions AS s WHERE s.user_id = t.user_id)
         AND NOT EXISTS (SELECT 1 FROM hosting_invites AS i WHERE i.email = LOWER(u.email))
       LIMIT ?3`,
    )
      .bind(now, now + TRIAL_REMINDER_LEAD_MS, TRIAL_SWEEP_BATCH_LIMIT)
      .all<TrialCandidateRow>();

    for (const row of reminderRows) {
      if (!row.user_id || !row.email || isOperatorUser(args.env, row.user_id)) {
        continue;
      }
      const countRow = await args.env.DB.prepare('SELECT COUNT(*) AS count FROM org_projects WHERE created_by = ?1')
        .bind(row.user_id)
        .first<{ count: number }>()
        .catch(() => ({ count: 0 }));
      if ((countRow?.count ?? 0) === 0) {
        continue;
      }
      const email = buildTrialReminderEmail(row.ends_at);
      try {
        await args.env.SIGN_IN_EMAIL.send({
          from: SENDER,
          to: row.email,
          subject: email.subject,
          text: email.text,
        });
        await args.env.DB.prepare('UPDATE hosting_trials SET reminder_sent_at = ?1 WHERE email_hash = ?2')
          .bind(now, row.email_hash)
          .run();
        reminded += 1;
      } catch (error) {
        console.warn({
          event: 'hosting_trial_reminder_email_failed',
          message: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    }
  }

  const { results: expiredRows } = await args.env.DB.prepare(
    `SELECT t.email_hash, t.user_id, t.ends_at, u.email
     FROM hosting_trials AS t
     LEFT JOIN "user" AS u ON u.id = t.user_id
     WHERE t.paused_at IS NULL
       AND t.ends_at <= ?1
       AND (t.user_id IS NULL OR NOT EXISTS (SELECT 1 FROM hosting_subscriptions AS s WHERE s.user_id = t.user_id))
       AND (u.email IS NULL OR NOT EXISTS (SELECT 1 FROM hosting_invites AS i WHERE i.email = LOWER(u.email)))
     LIMIT ?2`,
  )
    .bind(now, TRIAL_SWEEP_BATCH_LIMIT)
    .all<TrialCandidateRow>();

  for (const row of expiredRows) {
    if (!row.user_id) {
      await args.env.DB.prepare('UPDATE hosting_trials SET paused_at = ?1 WHERE email_hash = ?2')
        .bind(now, row.email_hash)
        .run();
      paused += 1;
      continue;
    }
    if (isOperatorUser(args.env, row.user_id)) {
      continue;
    }
    const plan = await resolveUserHostingPlan(args.env.DB, args.env, row.user_id, now);
    if (plan.limits.canHost || plan.subscription !== null || plan.invited) {
      continue;
    }
    try {
      const outcome = await pauseTrialProjects({
        env: args.env,
        backend,
        userId: row.user_id,
        emailHash: row.email_hash,
        now,
        openAccount: args.openAccount,
      });
      paused += 1;
      pausedWorkers += outcome.pausedWorkers;
      if (outcome.pausedWorkers > 0 && row.email && args.env.SIGN_IN_EMAIL) {
        const email = buildTrialPausedEmail();
        await args.env.SIGN_IN_EMAIL.send({
          from: SENDER,
          to: row.email,
          subject: email.subject,
          text: email.text,
        }).catch((error: Error) => {
          console.warn({
            event: 'hosting_trial_paused_email_failed',
            message: error instanceof Error ? error.message : 'Unknown error',
          });
        });
      }
    } catch (error) {
      console.warn({
        event: 'hosting_trial_pause_failed',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  if (reminded > 0 || paused > 0) {
    console.info({ event: 'hosting_trial_sweep', reminded, paused, pausedWorkers });
  }
  return { reminded, paused, pausedWorkers, skipped: null };
}

export async function sweepHostingTrialsBestEffort(env: TrialEnv, scheduledTime: number): Promise<void> {
  try {
    await sweepHostingTrials({ env, scheduledTime });
  } catch (error) {
    console.error('Hosting trial sweep failed', error instanceof Error ? error.message : 'Unknown error');
  }
}
