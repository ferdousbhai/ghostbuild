import * as z from 'zod/mini';
import { projectResourcePrefix } from '~/lib/.server/cloudflare/deploy-api-policy';
import { SENDER } from '~/lib/.server/email-sender';
import {
  formatStorageAllowance,
  formatUsageRequests,
  formatUsageStorage,
  type HostingPlanTier,
} from '~/lib/hosting-plans';
import { isOperatorUser, resolveUserHostingPlan } from './plans';
import { findDefaultPlatformBackend } from './platform-hosting';
import { readPlatformHostingConfig, type PlatformHostingEnv } from './types';

const CLOUDFLARE_GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';
const GRAPHQL_TIMEOUT_MS = 20_000;
const DAY_MS = 24 * 60 * 60_000;
/** Minimum gap between full GraphQL sweeps when invoked from the 15-minute cron. */
export const USAGE_SWEEP_INTERVAL_MS = 23 * 60 * 60_000;
/** 29d 23h stays safely inside Cloudflare GraphQL's 30-day max query range. */
const REQUESTS_WINDOW_MS = 30 * DAY_MS - 60 * 60_000;
const STORAGE_WINDOW_MS = 2 * DAY_MS;
/** Send an upgrade heads-up once an owner reaches 80% of included requests or storage. */
export const USAGE_WARNING_THRESHOLD = 0.8;
/** Do not email the same owner more than once every 14 days unless their plan tier changes. */
export const USAGE_WARNING_COOLDOWN_MS = 14 * DAY_MS;
const BYTES_PER_GB = 1_000_000_000;

const USAGE_QUERY = `query ($account: string!, $month: Time!, $recent: Time!, $now: Time!) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      workersInvocationsAdaptive(limit: 10000, filter: { datetime_geq: $month, datetime_leq: $now }) {
        sum { requests }
        dimensions { scriptName }
      }
      r2StorageAdaptiveGroups(limit: 10000, filter: { datetime_geq: $recent, datetime_leq: $now }) {
        max { payloadSize metadataSize }
        dimensions { bucketName }
      }
    }
  }
}`;

const graphqlResponseSchema = z.looseObject({
  data: z.nullish(
    z.looseObject({
      viewer: z.nullish(
        z.looseObject({
          accounts: z.nullish(
            z.array(
              z.looseObject({
                workersInvocationsAdaptive: z.nullish(
                  z.array(
                    z.looseObject({
                      sum: z.nullish(z.looseObject({ requests: z.nullish(z.number()) })),
                      dimensions: z.nullish(z.looseObject({ scriptName: z.nullish(z.string()) })),
                    }),
                  ),
                ),
                r2StorageAdaptiveGroups: z.nullish(
                  z.array(
                    z.looseObject({
                      max: z.nullish(
                        z.looseObject({
                          payloadSize: z.nullish(z.number()),
                          metadataSize: z.nullish(z.number()),
                        }),
                      ),
                      dimensions: z.nullish(z.looseObject({ bucketName: z.nullish(z.string()) })),
                    }),
                  ),
                ),
              }),
            ),
          ),
        }),
      ),
    }),
  ),
  errors: z.nullish(z.array(z.looseObject({ message: z.optional(z.string()) }))),
});

type UsageSweepSummary = {
  checked: number;
  warned: number;
  skipped: 'no_backend' | 'no_token' | 'no_managed_projects' | 'recently_checked' | null;
};

type ManagedProjectRow = {
  id: string;
  deploy_worker_name: string | null;
  created_by: string;
  email: string | null;
};

type SnapshotWarningRow = {
  last_warning_at: number | null;
  last_warning_tier: string | null;
};

type UsageMonitorEnv = Pick<Env, 'DB'> & PlatformHostingEnv;

type CloudflareAccountUsage = {
  workerRequests: Map<string, number>;
  bucketBytes: Map<string, number>;
};

async function fetchCloudflareAccountUsage(args: {
  accountId: string;
  apiToken: string;
  now: number;
  fetcher: typeof fetch;
}): Promise<CloudflareAccountUsage> {
  const response = await args.fetcher(CLOUDFLARE_GRAPHQL_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${args.apiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query: USAGE_QUERY,
      variables: {
        account: args.accountId,
        month: new Date(args.now - REQUESTS_WINDOW_MS).toISOString(),
        recent: new Date(args.now - STORAGE_WINDOW_MS).toISOString(),
        now: new Date(args.now).toISOString(),
      },
    }),
    signal: AbortSignal.timeout(GRAPHQL_TIMEOUT_MS),
  });

  const payload: unknown = await response.json().catch(() => null);
  const parsed = graphqlResponseSchema.safeParse(payload);
  const errors = parsed.success ? (parsed.data.errors ?? []) : [];
  const account = parsed.success ? (parsed.data.data?.viewer?.accounts?.[0] ?? null) : null;
  if (!response.ok || errors.length > 0 || !account) {
    const reason =
      errors
        .map((item) => item.message)
        .filter(Boolean)
        .join('; ') || `HTTP ${response.status}`;
    throw new Error(`Cloudflare usage query failed: ${reason}`);
  }

  const workerRequests = new Map<string, number>();
  for (const row of account.workersInvocationsAdaptive ?? []) {
    const scriptName = row.dimensions?.scriptName?.trim().toLowerCase();
    const requests = Number(row.sum?.requests ?? 0);
    if (scriptName && Number.isFinite(requests) && requests > 0) {
      workerRequests.set(scriptName, (workerRequests.get(scriptName) ?? 0) + requests);
    }
  }

  const bucketBytes = new Map<string, number>();
  for (const row of account.r2StorageAdaptiveGroups ?? []) {
    const bucketName = row.dimensions?.bucketName?.trim().toLowerCase();
    const bytes = Number(row.max?.payloadSize ?? 0) + Number(row.max?.metadataSize ?? 0);
    if (bucketName && Number.isFinite(bytes) && bytes > 0) {
      bucketBytes.set(bucketName, Math.max(bucketBytes.get(bucketName) ?? 0, bytes));
    }
  }

  return { workerRequests, bucketBytes };
}

function buildUsageWarningEmail(args: {
  tier: HostingPlanTier;
  planLabel: string;
  peakPercent: number;
  requests30d: number;
  includedRequestsPerMonth: number;
  storageBytes: number;
  includedStorageGb: number;
}) {
  const upgradeLine =
    args.tier === 'trial'
      ? 'Upgrade to Starter ($5/mo: 3 apps, 1M requests, 1 GB storage) or Pro ($20/mo: 10M requests, 5 GB storage, databases & file uploads) at https://ghostbuild.dev/pricing'
      : args.tier === 'starter'
        ? 'Upgrade to Pro ($20/mo: 10M requests, 5 GB storage, 5 collaborators) or Scale ($50/mo: 50M requests, 25 GB storage, 15 collaborators) at https://ghostbuild.dev/pricing'
        : args.tier === 'scale'
          ? 'Need more than 50M requests/mo or 25 GB storage? Reply to this email or write to support@ghostbuild.dev for custom high-volume hosting.'
          : 'Upgrade to Scale ($50/mo: 50M requests, 25 GB storage, 15 collaborators) at https://ghostbuild.dev/pricing';

  return {
    subject: `GhostBuild usage is at ${args.peakPercent}% of your ${args.planLabel} plan`,
    text: [
      `Your GhostBuild apps are at ${args.peakPercent}% of your ${args.planLabel} plan allowance over the last 30 days.`,
      '',
      `Requests (30d): ${formatUsageRequests(args.requests30d)} / ${formatUsageRequests(args.includedRequestsPerMonth)}`,
      `Storage: ${formatUsageStorage(args.storageBytes)} / ${formatStorageAllowance(args.includedStorageGb)}`,
      '',
      'Your apps stay online and there are no surprise overage charges.',
      '',
      upgradeLine,
    ].join('\n'),
  };
}

/**
 * Checks 30-day Worker requests and peak R2 storage across managed projects via Cloudflare GraphQL once per day,
 * stores per-owner usage snapshots in D1, and sends a plain-English 80% warning email when an owner nears their tier allowance.
 */
export async function sweepManagedHostingUsage(args: {
  env: UsageMonitorEnv;
  scheduledTime: number;
  force?: boolean;
  fetcher?: typeof fetch;
}): Promise<UsageSweepSummary> {
  const now = args.scheduledTime;
  const backend = await findDefaultPlatformBackend(args.env.DB, args.env);
  if (!backend || backend.provider !== 'cloudflare') {
    return { checked: 0, warned: 0, skipped: 'no_backend' };
  }

  const config = readPlatformHostingConfig(args.env);
  if (!config.apiToken) {
    return { checked: 0, warned: 0, skipped: 'no_token' };
  }

  const { results: projectRows } = await args.env.DB.prepare(
    `SELECT projects.id, projects.deploy_worker_name, projects.created_by, users.email
     FROM org_projects AS projects
     JOIN cloudflare_connections AS connections ON connections.id = projects.connection_id
     JOIN "user" AS users ON users.id = projects.created_by
     WHERE connections.account_id = ?1
       AND connections.status = 'active'
       AND projects.created_by IS NOT NULL`,
  )
    .bind(backend.accountId)
    .all<ManagedProjectRow>();

  const managedProjects = projectRows.filter((row) => !isOperatorUser(args.env, row.created_by));
  if (managedProjects.length === 0) {
    return { checked: 0, warned: 0, skipped: 'no_managed_projects' };
  }

  if (!args.force) {
    const latest = await args.env.DB.prepare('SELECT MAX(measured_at) AS last_at FROM hosting_usage_snapshots')
      .first<{ last_at: number | null }>()
      .catch(() => null);
    if (latest?.last_at && now - latest.last_at < USAGE_SWEEP_INTERVAL_MS) {
      return { checked: 0, warned: 0, skipped: 'recently_checked' };
    }
  }

  const usage = await fetchCloudflareAccountUsage({
    accountId: backend.accountId,
    apiToken: config.apiToken,
    now,
    fetcher: args.fetcher ?? fetch,
  });

  const owners = new Map<string, { email: string | null; requests30d: number; storageBytes: number }>();
  const prefixToOwner = new Map<string, string>();

  for (const project of managedProjects) {
    const entry = owners.get(project.created_by) ?? { email: project.email, requests30d: 0, storageBytes: 0 };
    if (project.deploy_worker_name) {
      entry.requests30d += usage.workerRequests.get(project.deploy_worker_name.toLowerCase()) ?? 0;
    }
    owners.set(project.created_by, entry);
    prefixToOwner.set(projectResourcePrefix(project.id).toLowerCase(), project.created_by);
  }

  for (const [bucketName, bytes] of usage.bucketBytes) {
    const prefixMatch = /^(p-[a-z0-9]+-)/.exec(bucketName);
    const ownerId = prefixMatch?.[1] ? prefixToOwner.get(prefixMatch[1]) : undefined;
    if (!ownerId) {
      continue;
    }
    const entry = owners.get(ownerId);
    if (entry) {
      entry.storageBytes += bytes;
    }
  }

  let checked = 0;
  let warned = 0;

  for (const [userId, totals] of owners) {
    checked += 1;
    await args.env.DB.prepare(
      `INSERT INTO hosting_usage_snapshots (user_id, requests_30d, storage_bytes, measured_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(user_id) DO UPDATE SET
         requests_30d = excluded.requests_30d,
         storage_bytes = excluded.storage_bytes,
         measured_at = excluded.measured_at`,
    )
      .bind(userId, Math.round(totals.requests30d), Math.round(totals.storageBytes), now)
      .run();

    const plan = await resolveUserHostingPlan(args.env.DB, args.env, userId, now);
    if (!plan.limits.canHost || plan.isOperator) {
      continue;
    }

    const requestRatio =
      plan.limits.includedRequestsPerMonth > 0 ? totals.requests30d / plan.limits.includedRequestsPerMonth : 0;
    const storageLimitBytes = plan.limits.includedStorageGb * BYTES_PER_GB;
    const storageRatio = storageLimitBytes > 0 ? totals.storageBytes / storageLimitBytes : 0;
    const peakRatio = Math.max(requestRatio, storageRatio);

    if (peakRatio < USAGE_WARNING_THRESHOLD || !totals.email || !args.env.SIGN_IN_EMAIL) {
      continue;
    }

    const prior = await args.env.DB.prepare(
      'SELECT last_warning_at, last_warning_tier FROM hosting_usage_snapshots WHERE user_id = ?1',
    )
      .bind(userId)
      .first<SnapshotWarningRow>();
    if (
      prior?.last_warning_at &&
      prior.last_warning_tier === plan.tier &&
      now - prior.last_warning_at < USAGE_WARNING_COOLDOWN_MS
    ) {
      continue;
    }

    const email = buildUsageWarningEmail({
      tier: plan.tier,
      planLabel: plan.limits.label,
      peakPercent: Math.round(peakRatio * 100),
      requests30d: totals.requests30d,
      includedRequestsPerMonth: plan.limits.includedRequestsPerMonth,
      storageBytes: totals.storageBytes,
      includedStorageGb: plan.limits.includedStorageGb,
    });

    try {
      await args.env.SIGN_IN_EMAIL.send({
        from: SENDER,
        to: totals.email,
        subject: email.subject,
        text: email.text,
      });
      await args.env.DB.prepare(
        'UPDATE hosting_usage_snapshots SET last_warning_at = ?1, last_warning_tier = ?2 WHERE user_id = ?3',
      )
        .bind(now, plan.tier, userId)
        .run();
      warned += 1;
    } catch (error) {
      console.warn({
        event: 'hosting_usage_warning_email_failed',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  console.info({ event: 'hosting_usage_sweep', checked, warned });
  return { checked, warned, skipped: null };
}

export async function sweepManagedHostingUsageBestEffort(env: UsageMonitorEnv, scheduledTime: number): Promise<void> {
  try {
    await sweepManagedHostingUsage({ env, scheduledTime });
  } catch (error) {
    console.error('Managed hosting usage sweep failed', error instanceof Error ? error.message : 'Unknown error');
  }
}
