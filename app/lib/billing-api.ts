import * as z from 'zod/mini';
import { getJson, postJson } from '~/lib/json-request';
import type { PaidHostingPlan } from '~/lib/hosting-plans';

const tierSchema = z.enum(['none', 'trial', 'invited', 'starter', 'pro', 'scale', 'operator']);

const limitsSchema = z.object({
  tier: tierSchema,
  label: z.string(),
  priceMonthlyUsd: z.nullable(z.number()),
  maxProjects: z.number(),
  maxDeploysPerDay: z.number(),
  maxDeploysPerMonth: z.optional(z.number()),
  maxCollaboratorsPerProject: z.optional(z.number()),
  includedRequestsPerMonth: z.optional(z.number()),
  includedStorageGb: z.optional(z.number()),
  allowAddons: z.boolean(),
  canHost: z.boolean(),
});

const trialSchema = z.object({
  startedAt: z.number(),
  endsAt: z.number(),
  pausedAt: z.nullable(z.number()),
  active: z.boolean(),
  expired: z.boolean(),
});

const billingStatusSchema = z.object({
  tier: tierSchema,
  limits: limitsSchema,
  usage: z.object({
    projectCount: z.number(),
    deploysToday: z.number(),
    deploysThisMonth: z.optional(z.number()),
    requests30d: z.optional(z.number()),
    storageBytes: z.optional(z.number()),
    usageMeasuredAt: z.optional(z.nullable(z.number())),
  }),
  invited: z.boolean(),
  isOperator: z.boolean(),
  stripeEnabled: z.boolean(),
  trial: z.optional(z.nullable(trialSchema)),
  resumedApps: z.optional(z.number()),
  subscription: z.nullable(
    z.object({
      plan: z.enum(['starter', 'pro', 'scale']),
      status: z.enum(['active', 'trialing', 'past_due', 'canceled', 'incomplete']),
      currentPeriodEnd: z.nullable(z.number()),
      cancelAtPeriodEnd: z.boolean(),
      canOpenPortal: z.boolean(),
    }),
  ),
});

export type BillingStatus = z.infer<typeof billingStatusSchema>;

const inviteSchema = z.object({
  email: z.string(),
  note: z.nullable(z.string()),
  invitedBy: z.nullable(z.string()),
  createdAt: z.number(),
  signedUp: z.boolean(),
  userName: z.nullable(z.string()),
  username: z.nullable(z.string()),
});

export type OperatorInvite = z.infer<typeof inviteSchema>;

const invitesResponseSchema = z.object({ invites: z.array(inviteSchema) });
const redirectUrlSchema = z.object({ url: z.url() });

export function loadBillingStatus(signal?: AbortSignal): Promise<BillingStatus> {
  return getJson('/api/billing/status', billingStatusSchema, undefined, signal);
}

export async function startHostingCheckout(plan: PaidHostingPlan): Promise<string> {
  return (await postJson('/api/billing/checkout', { plan }, redirectUrlSchema, 'Could not start checkout right now.'))
    .url;
}

export function confirmBillingCheckout(sessionId: string): Promise<BillingStatus> {
  return postJson('/api/billing/confirm', { sessionId }, billingStatusSchema, 'Could not confirm checkout.');
}

export async function openBillingPortal(): Promise<string> {
  return (await postJson('/api/billing/portal', {}, redirectUrlSchema, 'Could not open billing portal.')).url;
}

export async function loadOperatorInvites(signal?: AbortSignal): Promise<OperatorInvite[]> {
  return (await getJson('/api/operator/invites', invitesResponseSchema, undefined, signal)).invites;
}

export async function addOperatorInvite(email: string, note?: string): Promise<OperatorInvite[]> {
  return (
    await postJson(
      '/api/operator/invites/add',
      note?.trim() ? { email, note: note.trim() } : { email },
      invitesResponseSchema,
      'Could not add invite.',
    )
  ).invites;
}

export async function removeOperatorInvite(email: string): Promise<OperatorInvite[]> {
  return (await postJson('/api/operator/invites/remove', { email }, invitesResponseSchema, 'Could not remove invite.'))
    .invites;
}
