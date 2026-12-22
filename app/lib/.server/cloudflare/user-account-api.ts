import * as z from 'zod/mini';
import { ACCOUNT_RUNTIME_CONTAINER_SCHEDULING_POLICY } from './account-runtime-image';
import { PayloadTooLargeError, readBodyBytesWithLimit } from '~/lib/bounded-body';

const CLOUDCHEF_CONTROL_PLANE_ENDPOINT = 'https://ghostbuild.dev';
const WORKER_PREVIEW_URLS_ENABLED = false as const;

const plainObjectSchema = z.looseObject({});
const containersEntitledSchema = z.looseObject({
  success: z.literal(true),
  result: z.looseObject({ limits: plainObjectSchema }),
});
const r2ObjectSchema = z.looseObject({ key: z.string().check(z.minLength(1), z.maxLength(1_024)) });
const cloudflareErrorPayloadSchema = z.looseObject({
  message: z.optional(z.string().check(z.minLength(1))),
  error: z.optional(z.string().check(z.minLength(1))),
  errors: z.optional(z.array(z.looseObject({ message: z.optional(z.string().check(z.minLength(1))) }))),
});

const API_ROOT = 'https://api.cloudflare.com/client/v4';
const CLOUDFLARE_API_TIMEOUT_MS = 30_000;
const MAX_CLOUDFLARE_RESPONSE_BYTES = 1024 * 1024;
/** Page size for whole-account listings; providers are free to return fewer. */
const ACCOUNT_LIST_PAGE_SIZE = 1000;
/** Documented Cloudflare `/zones` API maximum `per_page` value. */
const ZONES_LIST_PAGE_SIZE = 50;
/** Default number of Workers Observability events returned when a caller omits `limit`. */
export const DEFAULT_WORKER_LOG_LIMIT = 50;
/** Documented Cloudflare Workers Observability Telemetry API event ceiling per query. */
export const MAX_WORKER_LOG_LIMIT = 2_000;
/** Refuse rather than walk forever if a listing never signals its end. */
const MAX_ACCOUNT_LIST_PAGES = 50;
const ACCOUNT_LIST_TOO_LONG = 'Cloudflare returned more pages than one account listing may read.';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const R2_BUCKET_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const R2_CLEANUP_BATCH_SIZE = 100;
const R2_CLEANUP_LIFECYCLE_ID = 'cloudchef-project-deletion';
const R2_CLEANUP_MAX_AGE_SECONDS = 24 * 60 * 60;
/** How much of Cloudflare's own wording one entitlement verdict carries into an operator log. */
const PROVIDER_TEXT_LIMIT = 400;

/**
 * Text shapes that must never reach an operator log, whatever Cloudflare put in its refusal.
 * Every one is global, because these are applied with `replaceAll`.
 */
const CREDENTIAL_REDACTION_PATTERNS: readonly RegExp[] = [
  /\bbearer\s+\S+/gi,
  /\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+){1,2}/g,
  /[^\s@]+@[^\s@]+\.[A-Za-z]{2,}/g,
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
  /\b[0-9a-f]{16,}\b/gi,
  /[?&](?:key|token|secret|password|api_key|access_token)=[^\s&#]*/gi,
];

const durableObjectNamespaceSchema = z.looseObject({
  id: z.optional(z.string()),
  class: z.optional(z.string()),
  script: z.optional(z.string()),
  use_sqlite: z.optional(z.boolean()),
});

/**
 * Whether the connected account may run Cloudflare Containers. `undetermined` is deliberately not a
 * verdict: an unreachable or unreadable answer must not be spent as eligibility or as refusal.
 */
type WorkspaceContainersEntitlement =
  | { status: 'entitled' }
  | { status: 'plan_required'; message: string; upgradeUrl: string | null }
  | { status: 'undetermined'; reason: string };

type CloudflareEnvelope<T> = {
  success?: boolean;
  result?: T;
  result_info?: CloudflareResultInfo;
  errors?: Array<{ code?: number; message?: string }>;
};

/** The pagination counters Cloudflare returns alongside a listing, none of them guaranteed. */
type CloudflareResultInfo = {
  total_count?: number;
  total_pages?: number;
};

type EnvelopeResult<T> = { result: T; resultInfo: CloudflareResultInfo | undefined };

const workerSecretSchema = z.looseObject({
  name: z.string().check(z.minLength(1)),
  type: z._default(z.string(), 'secret_text'),
});

const workerDomainSchema = z.looseObject({
  id: z.string().check(z.minLength(1)),
  hostname: z.string().check(z.minLength(1)),
  zone_id: z.string().check(z.minLength(1)),
  zone_name: z._default(z.string(), ''),
  service: z._default(z.string(), ''),
  environment: z._default(z.string(), 'production'),
});

const accountZoneSchema = z.looseObject({
  id: z.string().check(z.minLength(1)),
  name: z.string().check(z.minLength(1)),
  status: z._default(z.string(), 'active'),
});

const telemetryEventSchema = z.looseObject({
  timestamp: z.optional(z.number()),
  source: z.optional(
    z.looseObject({
      level: z.optional(z.string()),
      message: z.optional(z.unknown()),
    }),
  ),
  $metadata: z.optional(
    z.looseObject({
      level: z.optional(z.string()),
      message: z.optional(z.string()),
      statusCode: z.optional(z.number()),
      requestId: z.optional(z.string()),
    }),
  ),
  $workers: z.optional(
    z.looseObject({
      outcome: z.optional(z.string()),
      event: z.optional(
        z.looseObject({
          request: z.optional(z.looseObject({ method: z.optional(z.string()), url: z.optional(z.string()) })),
          response: z.optional(z.looseObject({ status: z.optional(z.number()) })),
        }),
      ),
    }),
  ),
});

const telemetryQueryResultSchema = z.looseObject({
  events: z.optional(
    z.looseObject({
      events: z.optional(z.array(telemetryEventSchema)),
    }),
  ),
});

export type WorkerSecretInfo = { name: string; type: string };
export type WorkerCustomDomain = {
  id: string;
  hostname: string;
  zoneId: string;
  zoneName: string;
  environment: string;
};
export type AccountZone = { id: string; name: string; status: string };
export type WorkerLogEntry = {
  timestamp: number;
  level: string;
  outcome: string | null;
  statusCode: number | null;
  message: string;
  requestId: string | null;
};

/** A KV namespace as the account lists it; one listed without an id or title is not CloudChef's to use. */
const kvNamespaceSchema = z.looseObject({ id: z.string(), title: z.string() });
/** A Worker's deployments, each with the versions it routes traffic to. */
const workerDeploymentsSchema = z.looseObject({
  deployments: z.array(
    z.looseObject({
      id: z.string().check(z.minLength(1)),
      created_on: z.string().check(z.minLength(1)),
      versions: z.array(z.looseObject({ percentage: z.number(), version_id: z.string().check(z.minLength(1)) })),
    }),
  ),
});
type WorkerDeploymentRow = z.infer<typeof workerDeploymentsSchema>['deployments'][number];
/** The account's container applications, each named. */
const containerApplicationsSchema = z.array(z.looseObject({ name: z.string().check(z.minLength(1)) }));
/**
 * A container application CloudChef found by name: its id, the Durable Object namespace it serves, and its scheduling
 * policy (absent or `default` on one a release before the `durable_object` policy created).
 */
const containerApplicationSchema = z.looseObject({
  id: z.string().check(z.minLength(1)),
  durable_objects: z.looseObject({ namespace_id: z.string().check(z.minLength(1)) }),
  scheduling_policy: z.optional(z.string()),
});
/** The application Cloudflare created: the name and namespace asked for, on the `durable_object` policy. */
const createdContainerApplicationSchema = z.looseObject({
  name: z.string().check(z.minLength(1)),
  durable_objects: z.looseObject({ namespace_id: z.string().check(z.minLength(1)) }),
  scheduling_policy: z.optional(z.literal(ACCOUNT_RUNTIME_CONTAINER_SCHEDULING_POLICY)),
});

/** A Worker's tag, as the account lists it. */
const SCRIPT_TAG_PATTERN = /^[0-9a-f]{32}$/;

const workerScriptSchema = z.looseObject({
  id: z.string().check(z.regex(SCRIPT_TAG_PATTERN)),
  script_name: z.string().check(z.minLength(1)),
});

export type WorkerScriptSummary = { tag: string; name: string };

/** A Worker's binding as its settings report it, by what it names: a resource of the account, or something else. */
const workerBindingSchema = z.looseObject({
  type: z.string(),
  name: z.optional(z.string()),
  id: z.optional(z.string()),
  bucket_name: z.optional(z.string()),
  namespace_id: z.optional(z.string()),
  queue_name: z.optional(z.string()),
  index_name: z.optional(z.string()),
});
const workerSettingsSchema = z.looseObject({ bindings: z.nullish(z.array(workerBindingSchema)) });

/**
 * A resource a Worker binds: a D1 database, KV namespace or Hyperdrive config by id, an R2 bucket, queue or
 * Vectorize index by name, or another account resource a binding can name, by its type and name.
 */
export type WorkerBinding =
  | { kind: 'd1'; id: string }
  | { kind: 'kv'; id: string }
  | { kind: 'r2'; bucket: string }
  | { kind: 'queue'; name: string }
  | { kind: 'vectorize'; name: string }
  | { kind: 'hyperdrive'; id: string }
  | { kind: 'other'; type: string; name: string };

/** A queue of the account, with the Workers that send to it and that read from it. */
export type AccountQueue = { id: string; name: string; workers: string[] };

const queueSchema = z.looseObject({
  queue_id: z.string(),
  queue_name: z.string(),
  consumers: z.nullish(z.array(z.looseObject({ script: z.nullish(z.string()), script_name: z.nullish(z.string()) }))),
  producers: z.nullish(z.array(z.looseObject({ script: z.nullish(z.string()), script_name: z.nullish(z.string()) }))),
});
const QUEUE_LIST_PAGE_SIZE = 100;

export class UserCloudflareAccountApi {
  constructor(
    private readonly accountId: string,
    private accessToken: string,
    private readonly refreshAccessToken?: () => Promise<string>,
  ) {
    if (!accountId || !accessToken) {
      throw new Error('Cloudflare account credentials are required.');
    }
  }

  /** Remove a CloudChef-managed Worker and its script-owned Durable Objects. */
  async deleteManagedWorker(workerName: string): Promise<void> {
    requireWorkerName(workerName);
    await this.deleteOptional(`/workers/scripts/${encodeURIComponent(workerName)}?force=true`);
  }

  /** Delete a connected account's thin account-runtime Worker and its single ProjectBuilder container application. */
  async deleteAccountRuntime(workerName: string): Promise<void> {
    const applications = await this.callContainer<unknown>('/applications', { method: 'GET' });
    const application = existingContainerApplication(applications, `${workerName}-builder`);
    if (application) {
      await this.deleteOptional(`/containers/applications/${encodeURIComponent(application.id)}`);
    }
    await this.deleteManagedWorker(workerName);
  }

  /**
   * Delete by an id the caller already holds, from provisioning or from an account listing.
   */
  async deleteD1DatabaseById(databaseId: string): Promise<void> {
    requireProviderResourceId(databaseId);
    await this.deleteOptional(`/d1/database/${encodeURIComponent(databaseId)}`);
  }

  /** Delete by an id the caller already holds, from provisioning or from an account listing. */
  async deleteKvNamespaceById(namespaceId: string): Promise<void> {
    requireProviderResourceId(namespaceId);
    await this.deleteOptional(`/storage/kv/namespaces/${encodeURIComponent(namespaceId)}`);
  }

  /** Empty one bounded object batch, then delete the bucket once it is empty. */
  async deleteR2Bucket(resourceName: string): Promise<boolean> {
    requireR2BucketName(resourceName);
    const bucketPath = `/r2/buckets/${encodeURIComponent(resourceName)}`;
    const bucket = await this.callOptional<{ name?: string }>(bucketPath, { method: 'GET' });
    if (bucket === null) {
      return true;
    }
    if (bucket.name !== resourceName) {
      throw new CloudflareAccountApiError('Cloudflare returned an invalid R2 resource.');
    }

    // A deleted project cannot retain user-configured object locks that would
    // otherwise prevent its bucket from being emptied.
    await this.callOptional<unknown>(`${bucketPath}/lock`, {
      method: 'PUT',
      body: JSON.stringify({ rules: [] }),
    });
    // Lifecycle deletion covers multipart uploads and object keys that cannot
    // safely be represented in a normalized URL path (notably `.` and `..`).
    await this.callOptional<unknown>(`${bucketPath}/lifecycle`, {
      method: 'PUT',
      body: JSON.stringify({
        rules: [
          {
            id: R2_CLEANUP_LIFECYCLE_ID,
            enabled: true,
            conditions: { prefix: '' },
            deleteObjectsTransition: {
              condition: { type: 'Age', maxAge: R2_CLEANUP_MAX_AGE_SECONDS },
            },
            abortMultipartUploadsTransition: {
              condition: { type: 'Age', maxAge: R2_CLEANUP_MAX_AGE_SECONDS },
            },
          },
        ],
      }),
    });
    const objectKeys = await this.listR2ObjectKeys(resourceName);
    if (objectKeys.length > 0) {
      await Promise.all(
        objectKeys
          .filter(isR2ObjectKeySafeForPathDeletion)
          .map((key) => this.deleteOptional(`${bucketPath}/objects/${encodeR2ObjectKey(key)}`)),
      );
      return false;
    }
    await this.deleteOptional(bucketPath);
    return true;
  }

  /**
   * Read every page of a page-numbered account listing.
   *
   * Cloudflare is inconsistent about `result_info` - D1 reports `total_count` without
   * `total_pages`, others report both - so whichever total it offers decides, and a full page is
   * the fallback signal when it offers neither.
   */
  private async listAllPages(
    path: string,
    invalidMessage: string,
    pageSize: number = ACCOUNT_LIST_PAGE_SIZE,
    options?: { root?: boolean },
  ): Promise<unknown[]> {
    const listed: unknown[] = [];
    const separator = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= MAX_ACCOUNT_LIST_PAGES; page += 1) {
      const pagePath = `${path}${separator}page=${page}&per_page=${pageSize}`;
      const { result, resultInfo } = options?.root
        ? await this.callRootPage<unknown>(pagePath)
        : await this.callPage<unknown>(pagePath);
      if (!Array.isArray(result)) {
        throw new CloudflareAccountApiError(invalidMessage);
      }
      listed.push(...result);
      const more =
        typeof resultInfo?.total_pages === 'number'
          ? page < resultInfo.total_pages
          : typeof resultInfo?.total_count === 'number'
            ? listed.length < resultInfo.total_count
            : result.length >= pageSize;
      // An empty page cannot be followed by anything this walk could use.
      if (!more || result.length === 0) {
        return listed;
      }
    }
    throw new CloudflareAccountApiError(ACCOUNT_LIST_TOO_LONG);
  }

  /**
   * Cloudflare gates every `/containers` route on the Workers Paid entitlement and refuses an
   * ineligible account with its own upgrade instructions, so reading the account's container limits
   * settles the plan question without creating anything. The verdict is returned instead of thrown
   * because "Cloudflare did not answer" has to stay distinguishable from "Cloudflare said no".
   */
  async readWorkspaceContainersEntitlement(signal?: AbortSignal): Promise<WorkspaceContainersEntitlement> {
    let response: Response;
    try {
      response = await this.callRaw('/containers/me', {
        method: 'GET',
        headers: { 'content-type': 'application/json' },
        signal,
      });
    } catch (error) {
      return {
        status: 'undetermined',
        reason: `Cloudflare did not answer the Containers capability check: ${boundedProviderText(describeUnknownError(error))}`,
      };
    }
    const payload = await readBoundedJson<CloudflareEnvelope<unknown>>(response).catch(() => null);
    if (response.ok) {
      if (containersEntitledSchema.safeParse(payload).success) {
        return { status: 'entitled' };
      }
      return {
        status: 'undetermined',
        reason: `Cloudflare returned an unreadable Containers account response. ${describeContainersAnswer(response.status, payload)}`,
      };
    }
    const message = cloudflareErrorMessage(payload);
    if (message && isWorkspacePlanRequiredMessage(message)) {
      // The upgrade destination is read from the wording Cloudflare sent, before redaction can
      // touch it; only the copy that travels onwards into logs and the UI is bounded.
      return {
        status: 'plan_required',
        message: boundedProviderText(message),
        upgradeUrl: workersPlanUpgradeUrl(message),
      };
    }
    return {
      status: 'undetermined',
      reason: `Cloudflare refused the Containers capability check. ${describeContainersAnswer(response.status, payload)}`,
    };
  }

  async getWorkersSubdomain(): Promise<string> {
    const result = await this.call<{ subdomain?: string }>('/workers/subdomain', { method: 'GET' });
    if (!result.subdomain || !/^[a-z0-9-]+$/.test(result.subdomain)) {
      throw new CloudflareAccountApiError('Cloudflare returned an invalid Workers subdomain.');
    }
    return result.subdomain;
  }

  /** Lists the secret names (never values) bound to a Worker in the user's Cloudflare account. */
  async listWorkerSecrets(scriptName: string): Promise<WorkerSecretInfo[]> {
    requireWorkerName(scriptName);
    const listed = await this.callOptional<unknown>(`/workers/scripts/${encodeURIComponent(scriptName)}/secrets`, {
      method: 'GET',
    });
    if (listed === null) {
      return [];
    }
    const parsed = z.array(workerSecretSchema).safeParse(listed);
    if (!parsed.success) {
      throw new CloudflareAccountApiError('Cloudflare returned an invalid Worker secrets list.');
    }
    return parsed.data.map((item) => ({ name: item.name, type: item.type }));
  }

  /** Creates or updates a single Worker secret directly in the user's Cloudflare account. */
  async putWorkerSecret(scriptName: string, name: string, value: string): Promise<void> {
    requireWorkerName(scriptName);
    await this.call<unknown>(`/workers/scripts/${encodeURIComponent(scriptName)}/secrets`, {
      method: 'PUT',
      body: JSON.stringify({ name, text: value, type: 'secret_text' }),
    });
  }

  /** Removes a single Worker secret directly in the user's Cloudflare account. */
  async deleteWorkerSecret(scriptName: string, secretName: string): Promise<void> {
    requireWorkerName(scriptName);
    await this.deleteOptional(
      `/workers/scripts/${encodeURIComponent(scriptName)}/secrets/${encodeURIComponent(secretName)}?url_encoded=true`,
    );
  }

  /** Lists Workers Custom Domains attached to a single Worker in the user's Cloudflare account. */
  async listWorkerDomains(scriptName: string): Promise<WorkerCustomDomain[]> {
    requireWorkerName(scriptName);
    const listed = await this.callOptional<unknown>(
      `/workers/domains/records?service=${encodeURIComponent(scriptName)}`,
      { method: 'GET' },
    );
    if (listed === null) {
      return [];
    }
    const parsed = z.array(workerDomainSchema).safeParse(listed);
    if (!parsed.success) {
      throw new CloudflareAccountApiError('Cloudflare returned an invalid Workers domains list.');
    }
    return parsed.data
      .filter((record) => record.service === scriptName)
      .map((record) => ({
        id: record.id,
        hostname: record.hostname,
        zoneId: record.zone_id,
        zoneName: record.zone_name,
        environment: record.environment,
      }));
  }

  /** Lists all active zones in the user's Cloudflare account across every page so custom domains match reliably. */
  async listAccountZones(): Promise<AccountZone[]> {
    const query = new URLSearchParams({
      'account.id': this.accountId,
      status: 'active',
    });
    const listed = await this.listAllPages(
      `/zones?${query}`,
      'Cloudflare returned an invalid zones list.',
      ZONES_LIST_PAGE_SIZE,
      { root: true },
    );
    const parsed = z.array(accountZoneSchema).safeParse(listed);
    if (!parsed.success) {
      throw new CloudflareAccountApiError('Cloudflare returned an invalid zones list.');
    }
    return parsed.data.map((zone) => ({ id: zone.id, name: zone.name, status: zone.status }));
  }

  /** Attaches a Workers Custom Domain hostname to a Worker inside the matched zone. */
  async attachWorkerDomain(args: {
    scriptName: string;
    hostname: string;
    zoneId: string;
    environment?: string;
  }): Promise<WorkerCustomDomain> {
    requireWorkerName(args.scriptName);
    const result = await this.call<unknown>('/workers/domains/records', {
      method: 'PUT',
      body: JSON.stringify({
        hostname: args.hostname,
        service: args.scriptName,
        environment: args.environment ?? 'production',
        zone_id: args.zoneId,
      }),
    });
    const parsed = workerDomainSchema.safeParse(result);
    if (!parsed.success) {
      throw new CloudflareAccountApiError('Cloudflare returned an invalid custom domain response.');
    }
    return {
      id: parsed.data.id,
      hostname: parsed.data.hostname,
      zoneId: parsed.data.zone_id,
      zoneName: parsed.data.zone_name,
      environment: parsed.data.environment,
    };
  }

  /** Detaches one Workers Custom Domain by its record id. */
  async detachWorkerDomain(domainId: string): Promise<void> {
    await this.deleteOptional(`/workers/domains/records/${encodeURIComponent(domainId)}`);
  }

  /** Queries recent Workers Observability log events for one Worker (dry-run, saves nothing). */
  async queryWorkerLogs(args: {
    scriptName: string;
    sinceMs: number;
    limit?: number;
    level?: 'error' | 'all';
    now?: number;
  }): Promise<WorkerLogEntry[]> {
    requireWorkerName(args.scriptName);
    const now = args.now ?? Date.now();
    const limit = args.limit ?? DEFAULT_WORKER_LOG_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_WORKER_LOG_LIMIT) {
      throw new CloudflareAccountApiError(`Worker log limit must be an integer between 1 and ${MAX_WORKER_LOG_LIMIT}.`);
    }
    const filters: Array<{ key: string; operation: string; type: string; value: string }> = [
      { key: '$workers.scriptName', operation: 'eq', type: 'string', value: args.scriptName },
    ];
    if (args.level === 'error') {
      filters.push({ key: '$metadata.level', operation: 'eq', type: 'string', value: 'error' });
    }
    const result = await this.call<unknown>('/workers/observability/telemetry/query', {
      method: 'POST',
      body: JSON.stringify({
        queryId: 'cloudchef-worker-logs',
        dry: true,
        view: 'events',
        limit,
        timeframe: { from: now - args.sinceMs, to: now },
        parameters: {
          datasets: ['cloudflare-workers'],
          filters,
        },
      }),
    });
    const parsed = telemetryQueryResultSchema.safeParse(result);
    if (!parsed.success) {
      throw new CloudflareAccountApiError('Cloudflare returned an invalid Worker logs response.');
    }
    return (parsed.data.events?.events ?? []).map((event) => {
      const sourceMessage = z.string().safeParse(event.source?.message);
      const request = event.$workers?.event?.request;
      const fallbackMessage =
        request?.method && request?.url
          ? `${request.method} ${request.url}`
          : event.source?.message !== undefined
            ? JSON.stringify(event.source.message)
            : '';
      return {
        timestamp: event.timestamp ?? 0,
        level: event.$metadata?.level ?? event.source?.level ?? 'info',
        outcome: event.$workers?.outcome ?? null,
        statusCode: event.$metadata?.statusCode ?? event.$workers?.event?.response?.status ?? null,
        message: event.$metadata?.message ?? (sourceMessage.success ? sourceMessage.data : fallbackMessage),
        requestId: event.$metadata?.requestId ?? null,
      };
    });
  }

  /**
   * Deploy the thin per-account runtime Worker (`cloudchef-account-<hash>`): Artifacts + ProjectBuilder
   * container DO + singleton AccountCoordinator SQLite DO, with zero D1 databases or AI bindings.
   */
  async deployAccountRuntimeWorker(args: {
    workerName: string;
    source: string;
    controlPlaneSecret: string;
    runtimeVersion: string;
    connectionId: string;
    connectionGeneration: number;
  }): Promise<{ builderNamespaceId: string }> {
    requireWorkerName(args.workerName);
    if (!/^[a-f0-9]{64}$/.test(args.runtimeVersion) || args.controlPlaneSecret.length < 32) {
      throw new CloudflareAccountApiError('The account runtime identity is invalid.');
    }
    const metadata = {
      main_module: 'account-runtime.mjs',
      compatibility_date: '2026-07-27',
      compatibility_flags: ['nodejs_compat'],
      containers: [{ class_name: 'ProjectBuilder' }],
      bindings: [
        { type: 'durable_object_namespace', name: 'ACCOUNT_COORDINATOR', class_name: 'AccountCoordinator' },
        { type: 'durable_object_namespace', name: 'PROJECT_BUILDER', class_name: 'ProjectBuilder' },
        { type: 'artifacts', name: 'ARTIFACTS', namespace: 'cloudchef' },
        { type: 'secret_text', name: 'CONTROL_PLANE_SECRET', text: args.controlPlaneSecret },
        { type: 'plain_text', name: 'CLOUDFLARE_ACCOUNT_ID', text: this.accountId },
        { type: 'plain_text', name: 'CLOUDCHEF_CONNECTION_ID', text: args.connectionId },
        {
          type: 'plain_text',
          name: 'CLOUDCHEF_CONNECTION_GENERATION',
          text: String(args.connectionGeneration),
        },
        { type: 'plain_text', name: 'CLOUDCHEF_CONTROL_PLANE_ENDPOINT', text: CLOUDCHEF_CONTROL_PLANE_ENDPOINT },
        { type: 'plain_text', name: 'CLOUDCHEF_ACCOUNT_RUNTIME', text: '1' },
        { type: 'plain_text', name: 'CLOUDCHEF_RUNTIME_VERSION', text: args.runtimeVersion },
      ],
      exports: {
        AccountCoordinator: {
          type: 'durable-object',
          storage: 'sqlite',
        },
        ProjectBuilder: {
          type: 'durable-object',
          storage: 'sqlite',
        },
      },
      observability: { enabled: true, logs: { enabled: true, head_sampling_rate: 0.6 } },
      annotations: {
        'workers/message': `CloudChef account runtime ${args.runtimeVersion.slice(0, 12)}`,
        'workers/tag': args.runtimeVersion.slice(0, 64),
      },
    };
    const form = new FormData();
    form.set('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.set(
      'account-runtime.mjs',
      new Blob([args.source], { type: 'application/javascript+module' }),
      'account-runtime.mjs',
    );
    await this.uploadWorkerDirectly(args.workerName, form);
    const listedNamespaces = z
      .array(durableObjectNamespaceSchema)
      .safeParse(
        await this.listAllPages(
          '/workers/durable_objects/namespaces',
          'Cloudflare returned invalid Durable Object namespaces.',
        ),
      );
    if (!listedNamespaces.success) {
      throw new CloudflareAccountApiError('Cloudflare returned invalid Durable Object namespaces.');
    }
    const builderNamespaceId = listedNamespaces.data.find(
      (candidate) =>
        candidate.script === args.workerName &&
        candidate.class === 'ProjectBuilder' &&
        candidate.use_sqlite === true &&
        candidate.id,
    )?.id;
    if (!builderNamespaceId) {
      throw new CloudflareAccountApiError('Cloudflare did not provision the account runtime’s builder namespace.');
    }
    return { builderNamespaceId };
  }

  /** Upload and deploy in one request; the only path that creates a Worker or applies DO lifecycle. */
  private async uploadWorkerDirectly(workerName: string, form: FormData): Promise<string> {
    const uploaded = await parseCloudflareEnvelope<{ id?: string; etag?: string }>(
      await this.callRaw(
        `/workers/scripts/${encodeURIComponent(workerName)}?excludeScript=true&bindings_inherit=strict`,
        {
          method: 'PUT',
          body: form,
        },
      ),
    );
    if (
      uploaded.id !== workerName ||
      typeof uploaded.etag !== 'string' ||
      uploaded.etag.length < 1 ||
      uploaded.etag.length > 256
    ) {
      throw new CloudflareAccountApiError('Cloudflare did not read back the deployed Worker.');
    }
    const fullyRoutedVersions = fullyRoutedWorkerVersions(
      requireWorkerDeployments(
        await this.call<unknown>(`/workers/scripts/${encodeURIComponent(workerName)}/deployments`, { method: 'GET' }),
      ),
    );
    if (fullyRoutedVersions.length !== 1 || !UUID_PATTERN.test(fullyRoutedVersions[0]!.version_id)) {
      throw new CloudflareAccountApiError('Cloudflare returned an ambiguous Worker deployment.');
    }
    const workerVersionId = fullyRoutedVersions[0]!.version_id;
    // Prove the active deployment serves the bytes this request uploaded, not a concurrent write.
    const version = await this.call<{ id?: string; resources?: { script?: { etag?: string } } }>(
      `/workers/scripts/${encodeURIComponent(workerName)}/versions/${encodeURIComponent(workerVersionId)}`,
      { method: 'GET' },
    );
    if (version.id !== workerVersionId || version.resources?.script?.etag !== uploaded.etag) {
      throw new CloudflareAccountApiError('Cloudflare did not read back the deployed Worker.');
    }
    return workerVersionId;
  }

  /**
   * The container application of one of the runtime's Durable Object namespaces, on the `durable_object` scheduling
   * policy: the runtime's Durable Objects start their containers themselves, from Cloudflare's managed image and
   * the runtime's base snapshot, at the size they ask for, so the application names no image, instance type or
   * instance limit. Cloudflare fixes an application's policy when it creates it, so an application a release before
   * this one created on the platform-scheduled policy is deleted and created again for the same namespace. Deleting
   * it ends its running containers, which is why provisioning calls this only inside the runtime's upgrade window;
   * the Durable Objects, and every workspace's files in their storage, are not touched. An application of the same
   * name serving another namespace is never CloudChef's to replace.
   */
  async ensureWorkspaceRuntimeContainer(args: { applicationName: string; namespaceId: string }): Promise<void> {
    requireWorkerName(args.applicationName);
    if (!/^[0-9a-f-]{32,64}$/i.test(args.namespaceId)) {
      throw new CloudflareAccountApiError('The workspace container namespace is invalid.');
    }
    const existing = existingContainerApplication(
      await this.callContainer<unknown>('/applications', { method: 'GET' }),
      args.applicationName,
    );
    if (existing && existing.durable_objects.namespace_id !== args.namespaceId) {
      throw new CloudflareAccountApiError(
        'The workspace container name is already attached to a different Durable Object namespace.',
      );
    }
    if (existing?.scheduling_policy === ACCOUNT_RUNTIME_CONTAINER_SCHEDULING_POLICY) {
      return;
    }
    if (existing) {
      console.info({ event: 'workspace_container_application_replaced', from: existing.scheduling_policy ?? null });
      // A retry after a delete Cloudflare had not finished finds it again and deletes it again, or finds it gone.
      await this.deleteOptional(`/containers/applications/${encodeURIComponent(existing.id)}`);
    }
    const created = createdContainerApplicationSchema.safeParse(
      await this.callContainer<unknown>('/applications', {
        method: 'POST',
        body: JSON.stringify({
          name: args.applicationName,
          scheduling_policy: ACCOUNT_RUNTIME_CONTAINER_SCHEDULING_POLICY,
          durable_objects: { namespace_id: args.namespaceId },
          observability: { logs: { enabled: true } },
        }),
      }),
    );
    if (
      !created.success ||
      created.data.name !== args.applicationName ||
      created.data.durable_objects.namespace_id !== args.namespaceId
    ) {
      throw new CloudflareAccountApiError('Cloudflare returned an invalid workspace container application.');
    }
  }

  /** Serve the Worker's active version at its workers.dev address, and no earlier version anywhere. */
  /** Every Worker of the account, by tag and name (the scripts search, which pages by 100). */
  async listWorkerScripts(): Promise<WorkerScriptSummary[]> {
    const listed = z
      .array(workerScriptSchema)
      .safeParse(await this.listAllPages('/workers/scripts-search', 'Cloudflare returned invalid Workers.', 100));
    if (!listed.success) {
      throw new CloudflareAccountApiError('Cloudflare returned invalid Workers.');
    }
    return listed.data.map((script) => ({ tag: script.id, name: script.script_name }));
  }

  /** The account resources a Worker binds, or null when the account has no Worker by that name. */
  async workerBindings(workerName: string): Promise<WorkerBinding[] | null> {
    requireWorkerName(workerName);
    const settings = await this.callOptional<unknown>(`/workers/scripts/${encodeURIComponent(workerName)}/settings`, {
      method: 'GET',
    });
    if (settings === null) {
      return null;
    }
    const parsed = workerSettingsSchema.safeParse(settings);
    if (!parsed.success) {
      throw new CloudflareAccountApiError('Cloudflare returned invalid Worker settings.');
    }
    return (parsed.data.bindings ?? []).flatMap((binding): WorkerBinding[] => {
      if (binding.type === 'd1' && binding.id) {
        return [{ kind: 'd1', id: binding.id }];
      }
      if (binding.type === 'kv_namespace' && binding.namespace_id) {
        return [{ kind: 'kv', id: binding.namespace_id }];
      }
      if (binding.type === 'r2_bucket' && binding.bucket_name) {
        return [{ kind: 'r2', bucket: binding.bucket_name }];
      }
      if (binding.type === 'queue' && binding.queue_name) {
        return [{ kind: 'queue', name: binding.queue_name }];
      }
      if (binding.type === 'vectorize' && binding.index_name) {
        return [{ kind: 'vectorize', name: binding.index_name }];
      }
      if (binding.type === 'hyperdrive' && binding.id) {
        return [{ kind: 'hyperdrive', id: binding.id }];
      }
      const named = binding.queue_name ?? binding.index_name;
      return named ? [{ kind: 'other', type: binding.type, name: named }] : [];
    });
  }

  /** A D1 database's name by its id, or null when the account has none with that id. */
  async d1DatabaseName(databaseId: string): Promise<string | null> {
    requireProviderResourceId(databaseId);
    const database = await this.callOptional<unknown>(`/d1/database/${encodeURIComponent(databaseId)}`, {
      method: 'GET',
    });
    return z.looseObject({ name: z.string() }).safeParse(database).data?.name ?? null;
  }

  /** A KV namespace's title by its id, or null when the account has none with that id. */
  async kvNamespaceTitle(namespaceId: string): Promise<string | null> {
    requireProviderResourceId(namespaceId);
    const namespace = await this.callOptional<unknown>(`/storage/kv/namespaces/${encodeURIComponent(namespaceId)}`, {
      method: 'GET',
    });
    return kvNamespaceSchema.safeParse(namespace).data?.title ?? null;
  }

  /** The account's queues, each with the Workers that send to it or read from it. */
  async listQueues(): Promise<AccountQueue[]> {
    const listed = await this.listAllPages('/queues', 'Cloudflare returned invalid queues.', QUEUE_LIST_PAGE_SIZE);
    return listed.map((value) => {
      const queue = queueSchema.safeParse(value);
      if (!queue.success) {
        throw new CloudflareAccountApiError('Cloudflare returned invalid queues.');
      }
      const workers = [...(queue.data.producers ?? []), ...(queue.data.consumers ?? [])].flatMap((worker) => {
        const name = worker.script ?? worker.script_name;
        return name ? [name] : [];
      });
      return { id: queue.data.queue_id, name: queue.data.queue_name, workers: [...new Set(workers)] };
    });
  }

  /** Delete a queue, with the messages it holds. Already gone is done. */
  async deleteQueueById(queueId: string): Promise<void> {
    requireProviderResourceId(queueId);
    await this.deleteOptional(`/queues/${encodeURIComponent(queueId)}`);
  }

  /** Whether the account has a Vectorize index by this name. */
  async vectorizeIndexExists(indexName: string): Promise<boolean> {
    requireProviderResourceId(indexName);
    const index = await this.callOptional<unknown>(`/vectorize/v2/indexes/${encodeURIComponent(indexName)}`, {
      method: 'GET',
    });
    return index !== null;
  }

  /** Delete a Vectorize index, with the vectors it holds. Already gone is done. */
  async deleteVectorizeIndex(indexName: string): Promise<void> {
    requireProviderResourceId(indexName);
    await this.deleteOptional(`/vectorize/v2/indexes/${encodeURIComponent(indexName)}`);
  }

  /** A Hyperdrive config's name by its id, or null when the account has none with that id. */
  async hyperdriveConfigName(configId: string): Promise<string | null> {
    requireProviderResourceId(configId);
    const config = await this.callOptional<unknown>(`/hyperdrive/configs/${encodeURIComponent(configId)}`, {
      method: 'GET',
    });
    return z.looseObject({ name: z.string() }).safeParse(config).data?.name ?? null;
  }

  /** Delete a Hyperdrive config; the database it connects to is the owner's own, and stays. Already gone is done. */
  async deleteHyperdriveConfig(configId: string): Promise<void> {
    requireProviderResourceId(configId);
    await this.deleteOptional(`/hyperdrive/configs/${encodeURIComponent(configId)}`);
  }

  async enableWorkerSubdomain(workerName: string): Promise<void> {
    requireWorkerName(workerName);
    const path = `/workers/scripts/${encodeURIComponent(workerName)}/subdomain`;
    requireServedWorkerSubdomain(
      await this.call<WorkerSubdomainState>(path, {
        method: 'POST',
        body: JSON.stringify({ enabled: true, previews_enabled: WORKER_PREVIEW_URLS_ENABLED }),
      }),
    );
    requireServedWorkerSubdomain(await this.call<WorkerSubdomainState>(path, { method: 'GET' }));
  }

  /** Disables the Worker's `*.workers.dev` route (404 when the Worker is already gone counts as done). */
  async disableWorkerSubdomain(workerName: string): Promise<void> {
    requireWorkerName(workerName);
    await this.callOptional<unknown>(`/workers/scripts/${encodeURIComponent(workerName)}/subdomain`, {
      method: 'POST',
      body: JSON.stringify({ enabled: false, previews_enabled: false }),
    });
  }

  private async call<T>(path: string, init: RequestInit): Promise<T> {
    const result = await this.callOptional<T>(path, init);
    if (result === null) {
      throw new CloudflareAccountApiError('Cloudflare resource was not found.');
    }
    return result;
  }

  private async listR2ObjectKeys(bucketName: string): Promise<string[]> {
    const listed = await this.callOptional<unknown>(
      `/r2/buckets/${encodeURIComponent(bucketName)}/objects?per_page=${R2_CLEANUP_BATCH_SIZE}`,
      { method: 'GET' },
    );
    if (listed === null) {
      return [];
    }
    if (!Array.isArray(listed)) {
      throw new CloudflareAccountApiError('Cloudflare returned an invalid R2 object list.');
    }
    return listed.map((value) => {
      const parsed = r2ObjectSchema.safeParse(value);
      if (!parsed.success) {
        throw new CloudflareAccountApiError('Cloudflare returned an invalid R2 object list.');
      }
      return parsed.data.key;
    });
  }

  private async deleteOptional(path: string): Promise<void> {
    const response = await this.callRaw(path, { method: 'DELETE' });
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return;
    }
    const text = await readBoundedResponseText(response);
    if (!response.ok || text === null) {
      throw new CloudflareAccountApiError(`Cloudflare API request failed (${response.status}).`);
    }
    if (text.length === 0) {
      return;
    }
    try {
      const payload = JSON.parse(text) as CloudflareEnvelope<unknown>;
      if (payload.success === true) {
        return;
      }
      throw new CloudflareAccountApiError(
        payload.errors?.find((error) => error.message)?.message ||
          `Cloudflare API request failed (${response.status}).`,
      );
    } catch (error) {
      if (error instanceof CloudflareAccountApiError) {
        throw error;
      }
      throw new CloudflareAccountApiError('Cloudflare returned an invalid deletion response.');
    }
  }

  private async callOptional<T>(path: string, init: RequestInit): Promise<T | null> {
    const response = await this.callRaw(path, {
      ...init,
      headers: {
        'content-type': 'application/json',
        ...init.headers,
      },
    });
    const payload = await readBoundedJson<CloudflareEnvelope<T>>(response);
    if (response.status === 404) {
      return null;
    }
    return requireEnvelopeResult(payload, response).result;
  }

  /**
   * Read one listing page whole. `callOptional` returns only `result`, and pagination cannot be
   * followed without the counters and cursor that sit beside it.
   */
  private async callPage<T>(path: string): Promise<{ result: T; resultInfo: CloudflareResultInfo | undefined }> {
    const response = await this.callRaw(path, { method: 'GET', headers: { 'content-type': 'application/json' } });
    return requireEnvelopeResult(await readBoundedJson<CloudflareEnvelope<T>>(response), response);
  }

  private async callRootPage<T>(path: string): Promise<{ result: T; resultInfo: CloudflareResultInfo | undefined }> {
    const response = await this.callRootRaw(path, { method: 'GET', headers: { 'content-type': 'application/json' } });
    return requireEnvelopeResult(await readBoundedJson<CloudflareEnvelope<T>>(response), response);
  }

  private async callRaw(path: string, init: RequestInit): Promise<Response> {
    let response = await this.executeRaw(path, init, this.accessToken);
    if (response.status === 401 && this.refreshAccessToken) {
      await response.body?.cancel().catch(() => undefined);
      const refreshed = await this.refreshAccessToken();
      if (!refreshed || refreshed.length > 4_096) {
        throw new CloudflareAccountApiError('Cloudflare connection is unavailable.');
      }
      this.accessToken = refreshed;
      response = await this.executeRaw(path, init, refreshed);
    }
    return response;
  }

  private async callRootRaw(path: string, init: RequestInit): Promise<Response> {
    let response = await this.executeRootRaw(path, init, this.accessToken);
    if (response.status === 401 && this.refreshAccessToken) {
      await response.body?.cancel().catch(() => undefined);
      const refreshed = await this.refreshAccessToken();
      if (!refreshed || refreshed.length > 4_096) {
        throw new CloudflareAccountApiError('Cloudflare connection is unavailable.');
      }
      this.accessToken = refreshed;
      response = await this.executeRootRaw(path, init, refreshed);
    }
    return response;
  }

  private async executeRootRaw(path: string, init: RequestInit, bearer: string): Promise<Response> {
    if (!path.startsWith('/') || path.startsWith('//')) {
      throw new CloudflareAccountApiError('Cloudflare API path is invalid.');
    }
    const response = await fetch(`${API_ROOT}${path}`, {
      ...init,
      redirect: 'manual',
      signal: init.signal ?? AbortSignal.timeout(CLOUDFLARE_API_TIMEOUT_MS),
      headers: {
        ...init.headers,
        authorization: `Bearer ${bearer}`,
      },
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new CloudflareAccountApiError('Cloudflare API request redirected unexpectedly.');
    }
    return response;
  }

  private async executeRaw(path: string, init: RequestInit, bearer: string): Promise<Response> {
    if (!path.startsWith('/') || path.startsWith('//')) {
      throw new CloudflareAccountApiError('Cloudflare API path is invalid.');
    }
    const response = await fetch(`${API_ROOT}/accounts/${encodeURIComponent(this.accountId)}${path}`, {
      ...init,
      redirect: 'manual',
      signal: init.signal ?? AbortSignal.timeout(CLOUDFLARE_API_TIMEOUT_MS),
      headers: {
        ...init.headers,
        authorization: `Bearer ${bearer}`,
      },
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new CloudflareAccountApiError('Cloudflare API request redirected unexpectedly.');
    }
    return response;
  }

  private async callContainer<T>(path: string, init: RequestInit): Promise<T> {
    const response = await this.callRaw(`/containers${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...init.headers },
    });
    const payload = await readBoundedJson<CloudflareEnvelope<T> | T | { error?: string; message?: string }>(response);
    if (!response.ok || payload === null) {
      throw new CloudflareAccountApiError(
        cloudflareErrorMessage(payload) || `Cloudflare Containers request failed (${response.status}).`,
      );
    }
    if (typeof payload === 'object' && !Array.isArray(payload) && 'success' in payload) {
      const envelope = payload as CloudflareEnvelope<T>;
      if (envelope.success !== true || envelope.result === undefined) {
        throw new CloudflareAccountApiError(cloudflareErrorMessage(payload) || 'Cloudflare Containers request failed.');
      }
      return envelope.result;
    }
    return payload as T;
  }
}

export class CloudflareAccountApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudflareAccountApiError';
  }
}

/**
 * Cloudflare's own wording for an account whose plan excludes Containers. Matched rather than
 * status-coded because the Containers control plane answers 401 for a missing scope too, and only
 * the message separates "reauthorize" from "upgrade".
 */
function isWorkspacePlanRequiredMessage(message: string): boolean {
  return (
    /cloudflare\s+containers?/i.test(message) && /(workers\s+paid|paid\s+plan|upgrade\s+your\s+plan)/i.test(message)
  );
}

/** The upgrade destination Cloudflare names in its own refusal, so the product links where it points. */
function workersPlanUpgradeUrl(message: string): string | null {
  const match = /https:\/\/dash\.cloudflare\.com\/[^\s"'<>\\]*workers\/plans[^\s"'<>\\]*/i.exec(message);
  if (!match) {
    return null;
  }
  try {
    return new URL(match[0]).origin === 'https://dash.cloudflare.com' ? match[0] : null;
  } catch {
    return null;
  }
}

/**
 * The evidence an entitlement verdict CloudChef could not classify has to carry.
 *
 * Cloudflare answers a missing Containers scope and an ineligible plan on the same endpoint with
 * the same 401, and only the wording separates them, so `isWorkspacePlanRequiredMessage` is a
 * guess until a real Workers Free account refuses one of these checks. There is no such account
 * to test against here, so every unclassified answer records what it actually saw: the status,
 * Cloudflare's own numeric error codes, and its wording, so Workflow retries and logs preserve the
 * real answer instead of guessing at a second classification.
 */
function describeContainersAnswer(status: number, payload: CloudflareEnvelope<unknown> | null): string {
  const codes = cloudflareErrorCodes(payload);
  const wording = boundedProviderText(cloudflareErrorMessage(payload) ?? '');
  return [
    `status=${status}`,
    `codes=${codes.length > 0 ? codes.join(',') : 'none'}`,
    `wording=${wording ? JSON.stringify(wording) : 'none'}`,
  ].join(' ');
}

/** Cloudflare's own numeric error codes: the part of a refusal that carries no wording at all. */
function cloudflareErrorCodes(payload: CloudflareEnvelope<unknown> | null): number[] {
  if (!Array.isArray(payload?.errors)) {
    return [];
  }
  return payload.errors
    .map((error) => error?.code)
    .filter((code): code is number => typeof code === 'number' && Number.isInteger(code))
    .slice(0, 8);
}

/**
 * Provider text on its way into a log an operator reads: credential-shaped runs replaced, folded
 * onto one line, and hard-bounded. Redaction is by shape rather than by origin because the point
 * is to record wording nobody here has seen yet.
 */
function boundedProviderText(text: string): string {
  let redacted = text;
  for (const pattern of CREDENTIAL_REDACTION_PATTERNS) {
    redacted = redacted.replaceAll(pattern, '[redacted]');
  }
  return redacted.replaceAll(/\s+/g, ' ').trim().slice(0, PROVIDER_TEXT_LIMIT);
}

function describeUnknownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requireR2BucketName(name: string): void {
  if (!R2_BUCKET_NAME_PATTERN.test(name)) {
    throw new CloudflareAccountApiError('R2 bucket name is invalid.');
  }
}

/** A name Cloudflare accepts for a Worker, a D1 database or a KV namespace CloudChef manages. */
const CLOUDFLARE_RESOURCE_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function requireWorkerName(name: string): void {
  if (!CLOUDFLARE_RESOURCE_NAME_PATTERN.test(name)) {
    throw new CloudflareAccountApiError('Worker name is invalid.');
  }
}

function encodeR2ObjectKey(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/');
}

function isR2ObjectKeySafeForPathDeletion(key: string): boolean {
  return key.split('/').every((segment) => segment !== '.' && segment !== '..');
}

function cloudflareErrorMessage(value: unknown): string | undefined {
  const parsed = cloudflareErrorPayloadSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  if (parsed.data.message) {
    return parsed.data.message;
  }
  if (parsed.data.error) {
    return parsed.data.error;
  }
  return parsed.data.errors?.find((error) => error.message)?.message;
}

async function parseCloudflareEnvelope<T>(response: Response): Promise<T> {
  return requireEnvelopeResult(await readBoundedJson<CloudflareEnvelope<T>>(response), response).result;
}

/** Accept a successful envelope, or raise the provider's own message in preference to a status. */
function requireEnvelopeResult<T>(payload: CloudflareEnvelope<T> | null, response: Response): EnvelopeResult<T> {
  if (!response.ok || payload?.success !== true || payload.result === undefined) {
    throw new CloudflareAccountApiError(
      payload?.errors?.find((error) => error.message)?.message || `Cloudflare API request failed (${response.status}).`,
    );
  }
  return { result: payload.result, resultInfo: payload.result_info };
}

async function readBoundedJson<T>(response: Response): Promise<T | null> {
  const text = await readBoundedResponseText(response);
  if (text === null) {
    return null;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** A Cloudflare response's text, or null past the size CloudChef reads, whose rest is left unread. */
async function readBoundedResponseText(response: Response): Promise<string | null> {
  try {
    return new TextDecoder().decode(
      await readBodyBytesWithLimit(response, MAX_CLOUDFLARE_RESPONSE_BYTES, 'Cloudflare response'),
    );
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return null;
    }
    throw error;
  }
}

type WorkerSubdomainState = { enabled?: boolean; previews_enabled?: boolean };

/** The Worker serves at its workers.dev address, with preview URLs as CloudChef sets them. */
function requireServedWorkerSubdomain(state: WorkerSubdomainState): void {
  if (state.enabled !== true || state.previews_enabled !== WORKER_PREVIEW_URLS_ENABLED) {
    throw new CloudflareAccountApiError('Cloudflare returned invalid managed Worker subdomain state.');
  }
}

/** The versions of the newest deployment Cloudflare lists that route all production traffic. */
function fullyRoutedWorkerVersions(deployments: WorkerDeploymentRow[]) {
  const deployment = deployments.sort((left, right) => right.created_on.localeCompare(left.created_on))[0];
  return deployment?.versions.filter((version) => version.percentage === 100) ?? [];
}

function requireWorkerDeployments(value: unknown): WorkerDeploymentRow[] {
  const parsed = workerDeploymentsSchema.safeParse(value);
  if (!parsed.success) {
    throw new CloudflareAccountApiError('Cloudflare returned invalid Worker deployments.');
  }
  return parsed.data.deployments;
}

function existingContainerApplication(
  value: unknown,
  applicationName: string,
): z.infer<typeof containerApplicationSchema> | null {
  const applications = containerApplicationsSchema.safeParse(value);
  if (!applications.success) {
    throw new CloudflareAccountApiError('Cloudflare returned invalid workspace container applications.');
  }
  const matches = applications.data.filter((application) => application.name === applicationName);
  if (matches.length > 1) {
    throw new CloudflareAccountApiError('Cloudflare returned ambiguous workspace container applications.');
  }
  if (matches.length === 0) {
    return null;
  }
  const existing = containerApplicationSchema.safeParse(matches[0]);
  if (!existing.success) {
    throw new CloudflareAccountApiError('Cloudflare returned invalid workspace container application.');
  }
  return existing.data;
}

/** Provider ids are opaque, so only reject shapes that could not have been recorded. */
function requireProviderResourceId(value: string): void {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128 || /[^\w.-]/.test(value)) {
    throw new CloudflareAccountApiError('Cloudflare resource id is invalid.');
  }
}
