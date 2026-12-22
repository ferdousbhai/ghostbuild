/**
 * Shared GhostBuild managed hosting tier definitions and quota limits (used by both server enforcement and UI).
 *
 * - `none`: signed-in visitor without an active trial, invite, or paid plan (can explore, comment, and collaborate on
 *   shared projects, but cannot create/host projects in a personal space).
 * - `trial`: 7-day no-card free trial (1 simple app, 100k reqs/mo, 50 MB storage, 5 deploys/day, solo, no add-ons;
 *   automatically pauses at day 7 unless upgraded).
 * - `invited`: friends personally invited by the operator (free, generous limits, all add-ons).
 * - `starter`: $5/mo tier (3 projects, 1M reqs/mo, 1 GB storage, 10 deploys/day, 1 collaborator/project).
 * - `pro`: $20/mo tier (20 projects, 10M reqs/mo, 5 GB storage, 60 deploys/day, 5 collaborators/project, add-ons).
 * - `scale`: $50/mo tier (50 projects, 50M reqs/mo, 25 GB storage, 150 deploys/day, 15 collaborators/project, add-ons).
 * - `operator`: platform operator account.
 */
export type HostingPlanTier = 'none' | 'trial' | 'invited' | 'starter' | 'pro' | 'scale' | 'operator';
export type PaidHostingPlan = 'starter' | 'pro' | 'scale';
export type SubscriptionStatus = 'active' | 'trialing' | 'past_due' | 'canceled' | 'incomplete';

/** Length of the automatic no-card free trial granted on first sign-in. */
export const FREE_TRIAL_DAYS = 7;
/** Storage ceiling for the 7-day no-card free trial (50 MB decimal). */
export const FREE_TRIAL_STORAGE_BYTES = 50_000_000;

export type HostingPlanLimits = {
  tier: HostingPlanTier;
  label: string;
  priceMonthlyUsd: number | null;
  maxProjects: number;
  maxDeploysPerDay: number;
  maxDeploysPerMonth: number;
  maxCollaboratorsPerProject: number;
  includedRequestsPerMonth: number;
  includedStorageGb: number;
  allowAddons: boolean;
  canHost: boolean;
};

const PLAN_LIMITS_BY_TIER = {
  none: {
    tier: 'none',
    label: 'Community',
    priceMonthlyUsd: null,
    maxProjects: 0,
    maxDeploysPerDay: 0,
    maxDeploysPerMonth: 0,
    maxCollaboratorsPerProject: 0,
    includedRequestsPerMonth: 0,
    includedStorageGb: 0,
    allowAddons: false,
    canHost: false,
  },
  trial: {
    tier: 'trial',
    label: 'Free Trial',
    priceMonthlyUsd: 0,
    maxProjects: 1,
    maxDeploysPerDay: 5,
    maxDeploysPerMonth: 35,
    maxCollaboratorsPerProject: 0,
    includedRequestsPerMonth: 100_000,
    includedStorageGb: 0.05,
    allowAddons: false,
    canHost: true,
  },
  starter: {
    tier: 'starter',
    label: 'Starter',
    priceMonthlyUsd: 5,
    maxProjects: 3,
    maxDeploysPerDay: 10,
    maxDeploysPerMonth: 100,
    maxCollaboratorsPerProject: 1,
    includedRequestsPerMonth: 1_000_000,
    includedStorageGb: 1,
    allowAddons: false,
    canHost: true,
  },
  invited: {
    tier: 'invited',
    label: 'Invited (Free)',
    priceMonthlyUsd: 0,
    maxProjects: 10,
    maxDeploysPerDay: 30,
    maxDeploysPerMonth: 300,
    maxCollaboratorsPerProject: 10,
    includedRequestsPerMonth: 10_000_000,
    includedStorageGb: 5,
    allowAddons: true,
    canHost: true,
  },
  pro: {
    tier: 'pro',
    label: 'Pro',
    priceMonthlyUsd: 20,
    maxProjects: 20,
    maxDeploysPerDay: 60,
    maxDeploysPerMonth: 600,
    maxCollaboratorsPerProject: 5,
    includedRequestsPerMonth: 10_000_000,
    includedStorageGb: 5,
    allowAddons: true,
    canHost: true,
  },
  scale: {
    tier: 'scale',
    label: 'Scale',
    priceMonthlyUsd: 50,
    maxProjects: 50,
    maxDeploysPerDay: 150,
    maxDeploysPerMonth: 1500,
    maxCollaboratorsPerProject: 15,
    includedRequestsPerMonth: 50_000_000,
    includedStorageGb: 25,
    allowAddons: true,
    canHost: true,
  },
  operator: {
    tier: 'operator',
    label: 'Operator',
    priceMonthlyUsd: 0,
    maxProjects: 500,
    maxDeploysPerDay: 500,
    maxDeploysPerMonth: 5000,
    maxCollaboratorsPerProject: 100,
    includedRequestsPerMonth: 500_000_000,
    includedStorageGb: 250,
    allowAddons: true,
    canHost: true,
  },
} as const satisfies Record<HostingPlanTier, HostingPlanLimits>;

export function limitsForHostingPlan(tier: HostingPlanTier): HostingPlanLimits {
  return PLAN_LIMITS_BY_TIER[tier];
}

const BYTES_PER_GB = 1_000_000_000;
const BYTES_PER_MB = 1_000_000;

/** Formats a request count concisely for emails and Settings (e.g. `850k`, `8.4M`, `50M`). */
export function formatUsageRequests(count: number): string {
  const safe = Math.max(0, Math.round(count));
  if (safe >= 1_000_000) {
    const millions = safe / 1_000_000;
    return `${Number.isInteger(millions) ? millions : Number(millions.toFixed(1))}M`;
  }
  if (safe >= 1_000) {
    const thousands = safe / 1_000;
    return `${Number.isInteger(thousands) ? thousands : Number(thousands.toFixed(1))}k`;
  }
  return String(safe);
}

/** Formats storage bytes concisely in decimal MB/GB (matching Cloudflare R2 billing). */
export function formatUsageStorage(bytes: number): string {
  const safe = Math.max(0, bytes);
  if (safe >= BYTES_PER_GB) {
    const gb = safe / BYTES_PER_GB;
    return `${Number.isInteger(gb) ? gb : Number(gb.toFixed(1))} GB`;
  }
  if (safe >= BYTES_PER_MB) {
    return `${Math.round(safe / BYTES_PER_MB)} MB`;
  }
  return safe === 0 ? '0 GB' : '<1 MB';
}

/** Formats a plan's included storage allowance in GB cleanly (e.g. `0.05` -> `50 MB`, `1` -> `1 GB`). */
export function formatStorageAllowance(gb: number): string {
  return formatUsageStorage(gb * BYTES_PER_GB);
}
