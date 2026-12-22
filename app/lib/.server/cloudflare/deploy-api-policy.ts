import * as z from 'zod/mini';

/**
 * What may go to Cloudflare's API, with the account's authorization, while CloudChef deploys a project it deploys
 * itself, with Wrangler or with `cf`: the two send the same requests, which the recorded sets in
 * `deploy-api-recorded-requests.json` are replayed against in the tests. It must hold even when the project's own
 * code sends the requests (the deploy runs the project's build output and its settings), so it allows what deploying
 * one Worker takes and nothing that reaches CloudChef's own
 * Workers and resources in the account or reads stored data: reading the account's Workers settings for that one
 * Worker, and its D1 databases, KV namespaces and R2 buckets by name; writing that one Worker, with bindings that
 * never reach CloudChef's own (`deployBindingsCheck`); making the D1, KV and R2 resources its config asks for; and
 * running SQL on D1 databases that aren't CloudChef's. Nothing is ever deleted, and no other Worker is written.
 */

type DeployApiRequest = { method: string; pathname: string };

/**
 * How a request is sent on: with the account's token; as it came (asset uploads carry their own); with the token
 * once the Worker upload's bindings pass `deployBindingsCheck`, or once the D1 database it runs SQL on, or the
 * resource it makes, isn't CloudChef's; or not at all.
 */
type DeployApiDecision =
  | 'with_token'
  | 'as_sent'
  | 'check_bindings'
  | 'check_database'
  | 'check_new_resource'
  | 'check_queue_consumer'
  | 'check_workflow'
  | 'refused';

const READ_METHODS = new Set(['GET', 'HEAD']);
const WRITE_METHODS = new Set(['PUT', 'POST', 'PATCH']);
const API_PREFIX = '/client/v4/';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** A resource name as Cloudflare allows them for buckets and Workers. */
const NAME = '[a-z0-9][a-z0-9-]{0,62}';
/** A resource name as Cloudflare allows them for D1 databases and Workflows. */
const RESOURCE_NAME = '[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}';
const KV_ID = '[0-9a-f]{32}';
const QUEUE_ID = '[0-9a-f]{32}';

/** CloudChef's own Workers, databases, buckets and Workflows in the account all start so. */
export function isCloudChefResourceName(name: string): boolean {
  return name.toLowerCase().startsWith('cloudchef');
}

/** The decision for one request of a deploy of `workerName` in `accountId`, by its raw (still encoded) path. */
export function deployApiDecision(
  request: DeployApiRequest,
  context: { accountId: string; workerName: string },
): DeployApiDecision {
  const method = request.method.toUpperCase();
  if (!request.pathname.startsWith(API_PREFIX) || /%|\/\/|\/\.\.?(\/|$)/.test(request.pathname)) {
    return 'refused';
  }
  const path = request.pathname.slice(API_PREFIX.length - 1).replace(/\/$/, '');
  const account = `/accounts/${context.accountId}`;
  if (!READ_METHODS.has(method) && !WRITE_METHODS.has(method)) {
    return 'refused';
  }
  // Wrangler reads who it is and the account it deploys to.
  if (READ_METHODS.has(method) && (path === '/user' || path === '/memberships' || path === account)) {
    return 'with_token';
  }
  if (!path.startsWith(`${account}/`)) {
    return 'refused';
  }
  const rest = path.slice(account.length);
  const self = `/workers/(scripts|services|workers)/${context.workerName}(/[^]*)?`;
  const workflowMatch = new RegExp(`^/workflows/(${RESOURCE_NAME})$`).exec(rest);
  if (workflowMatch && isCloudChefResourceName(workflowMatch[1] ?? '')) {
    return 'refused';
  }
  if (READ_METHODS.has(method)) {
    return new RegExp(
      `^(/workers/subdomain|${self}|/d1/database|/d1/database/${RESOURCE_NAME}|/storage/kv/namespaces|` +
        `/storage/kv/namespaces/${KV_ID}|/r2/buckets|/r2/buckets/${NAME}|/queues|/queues/${QUEUE_ID}|` +
        `/workflows/${RESOURCE_NAME})$`,
    ).test(rest)
      ? 'with_token'
      : 'refused';
  }
  // Static assets go up with the upload session's own JWT, which cf sends itself.
  if (method === 'POST' && rest === '/workers/assets/upload') {
    return 'as_sent';
  }
  // Custom domains and routes could claim any hostname of the account, a teammate's site's among them.
  if (/\/(domains|routes)(\/|$)/.test(rest)) {
    return 'refused';
  }
  // Cron triggers are a list of schedules, and nothing else.
  if (method === 'PUT' && rest === `/workers/scripts/${context.workerName}/schedules`) {
    return 'with_token';
  }
  if (new RegExp(`^${self}$`).test(rest)) {
    return 'check_bindings';
  }
  if (method === 'POST' && new RegExp(`^/d1/database/${UUID}/(query|raw)$`).test(rest)) {
    return 'check_database';
  }
  if (
    method === 'POST' &&
    (rest === '/d1/database' || rest === '/storage/kv/namespaces' || rest === '/r2/buckets' || rest === '/queues')
  ) {
    return 'check_new_resource';
  }
  if (
    (method === 'POST' && new RegExp(`^/queues/${QUEUE_ID}/consumers$`).test(rest)) ||
    (method === 'PUT' && new RegExp(`^/queues/${QUEUE_ID}/consumers/${UUID}$`).test(rest))
  ) {
    return 'check_queue_consumer';
  }
  if (method === 'PUT' && workflowMatch) {
    return 'check_workflow';
  }
  return 'refused';
}

/**
 * The binding types a project's Worker may have; anything else is refused: Secrets Store (CloudChef keeps keys
 * there), Hyperdrive (another project's database credentials), dispatch namespaces, unsafe bindings.
 */
const BINDING_TYPES = new Set([
  'plain_text',
  'secret_text',
  'json',
  'inherit',
  'kv_namespace',
  'r2_bucket',
  'd1',
  'durable_object_namespace',
  'service',
  'queue',
  'workflow',
  'analytics_engine',
  'ai',
  'assets',
  'browser',
  'images',
  'media',
  'version_metadata',
  'vectorize',
  'send_email',
  'ratelimit',
  'pipelines',
  'wasm_module',
  'text_blob',
  'data_blob',
]);

/** The D1 databases and KV namespaces a Worker upload binds by id, to look up before it goes on. */
export type BindingLookups = { databases: string[]; namespaces: string[] };

const NAMED_FIELDS = ['script_name', 'service', 'bucket_name', 'workflow_name', 'queue_name'] as const;

const bindingSchema = z.looseObject({
  type: z.string(),
  name: z.optional(z.string()),
  script_name: z.optional(z.string()),
  service: z.optional(z.string()),
  bucket_name: z.optional(z.string()),
  workflow_name: z.optional(z.string()),
  queue_name: z.optional(z.string()),
  namespace_id: z.optional(z.string()),
  id: z.optional(z.string()),
  database_id: z.optional(z.string()),
  class_name: z.optional(z.string()),
  dataset: z.optional(z.string()),
  index_name: z.optional(z.string()),
  pipeline: z.optional(z.string()),
});

const consumersSchema = z.optional(z.array(z.looseObject({ service: z.optional(z.string()) })));
const transfersSchema = z.optional(z.array(z.looseObject({ from_script: z.optional(z.string()) })));
const migrationSchema = z.looseObject({ transferred_classes: transfersSchema });
/**
 * What a Worker declares of its own classes, which is how `cf` (and a Wrangler config with `exports`) makes its
 * Durable Objects and Workflows: a Workflow by its name in the account, a Durable Object that may be taken over from
 * another Worker.
 */
const exportsSchema = z.optional(
  z.record(
    z.string(),
    z.looseObject({
      name: z.optional(z.string()),
      state: z.optional(z.string()),
      transferFrom: z.optional(z.string()),
      transfer_from: z.optional(z.string()),
    }),
  ),
);

/** The parts of a Worker upload's `metadata` or `settings` that could reach beyond the Worker itself. */
export const workerSettingsSchema = z.looseObject({
  bindings: z.optional(z.array(bindingSchema)),
  tail_consumers: consumersSchema,
  streaming_tail_consumers: consumersSchema,
  migrations: z.optional(
    z.union([z.extend(migrationSchema, { steps: z.optional(z.array(migrationSchema)) }), z.array(migrationSchema)]),
  ),
  exports: exportsSchema,
});

/**
 * Whether the settings a Worker upload carries (its bindings, Durable Object migrations and exports, tail consumers) stay clear
 * of CloudChef's own Workers and resources: a refusal to show, or the ids to look up.
 */
export function deployBindingsCheck(
  settings: z.infer<typeof workerSettingsSchema>,
  workerName: string,
): { refusal: string } | { lookups: BindingLookups } {
  const lookups: BindingLookups = { databases: [], namespaces: [] };
  const refuse = (what: string) => ({ refusal: `The project's Worker can't use ${what}.` });
  for (const binding of settings.bindings ?? []) {
    if (!BINDING_TYPES.has(binding.type)) {
      return refuse(`a binding of type ${binding.type}`);
    }
    if (NAMED_FIELDS.some((field) => isCloudChefResourceName(binding[field] ?? ''))) {
      return refuse('CloudChef’s own Workers or resources');
    }
    if (binding.type === 'durable_object_namespace' && binding.namespace_id !== undefined) {
      return refuse('a Durable Object namespace by its id');
    }
    if (binding.type === 'd1') {
      const id = binding.id ?? binding.database_id;
      if (id === undefined) {
        return refuse('a D1 database without its id');
      }
      lookups.databases.push(id);
    }
    if (binding.type === 'kv_namespace') {
      if (binding.namespace_id === undefined) {
        return refuse('a KV namespace without its id');
      }
      lookups.namespaces.push(binding.namespace_id);
    }
  }
  const consumers = [...(settings.tail_consumers ?? []), ...(settings.streaming_tail_consumers ?? [])];
  if (consumers.some((consumer) => isCloudChefResourceName(consumer.service ?? ''))) {
    return refuse('CloudChef’s own Workers');
  }
  const migrations = Array.isArray(settings.migrations)
    ? settings.migrations
    : settings.migrations
      ? [settings.migrations, ...(settings.migrations.steps ?? [])]
      : [];
  const transfers = migrations.flatMap((migration) => migration.transferred_classes ?? []);
  if (transfers.some((transfer) => transfer.from_script !== undefined && transfer.from_script !== workerName)) {
    return refuse('Durable Objects moved from another Worker');
  }
  for (const declared of Object.values(settings.exports ?? {})) {
    if (isCloudChefResourceName(declared.name ?? '')) {
      return refuse('CloudChef’s own Workers or resources');
    }
    const from = declared.transferFrom ?? declared.transfer_from;
    if (from !== undefined && from !== workerName) {
      return refuse('Durable Objects moved from another Worker');
    }
  }
  return { lookups };
}

/** Bindings that are the Worker's own code and settings: they reach nothing else in the account. */
const OWN_BINDING_TYPES = new Set([
  'plain_text',
  'secret_text',
  'json',
  'inherit',
  'assets',
  'version_metadata',
  'wasm_module',
  'text_blob',
  'data_blob',
  'ratelimit',
]);

/** Refusal shown when a plan without managed add-ons (Free Trial or Starter) tries to bind databases, storage, KV, or queues. */
export const STARTER_ADDONS_REFUSAL =
  'Databases, storage, and KV add-ons require the Pro ($20/mo) plan or an invited account. Upgrade in Settings.';

/** Refusal shown when a Free Trial app's published static assets exceed the 50 MB trial storage limit. */
export const TRIAL_STORAGE_REFUSAL =
  'This app exceeds the 50 MB free trial storage limit. Upgrade to Starter ($5/mo, 1 GB) in Settings.';

const assetsUploadManifestSchema = z.looseObject({
  manifest: z.optional(z.record(z.string(), z.looseObject({ size: z.optional(z.number()) }))),
});

/** Rejects an `/assets-upload-session` manifest when its total byte size exceeds `maxBytes`. */
export function deployAssetsSizeCheck(
  payload: z.infer<typeof workerSettingsSchema>,
  maxBytes: number,
): { refusal: string } | null {
  const parsed = assetsUploadManifestSchema.safeParse(payload);
  if (!parsed.success || !parsed.data.manifest) {
    return null;
  }
  let totalBytes = 0;
  for (const entry of Object.values(parsed.data.manifest)) {
    const size = Number(entry.size ?? 0);
    if (Number.isFinite(size) && size > 0) {
      totalBytes += size;
    }
  }
  return totalBytes > maxBytes ? { refusal: TRIAL_STORAGE_REFUSAL } : null;
}

/** Rejects managed add-on bindings (D1, R2, KV, Queues, Durable Objects, Workflows, etc.) when `allowAddons` is false. */
export function deployAddonsPolicyCheck(settings: z.infer<typeof workerSettingsSchema>): { refusal: string } | null {
  for (const binding of settings.bindings ?? []) {
    if (!OWN_BINDING_TYPES.has(binding.type)) {
      return { refusal: STARTER_ADDONS_REFUSAL };
    }
  }
  if (Object.keys(settings.exports ?? {}).length > 0) {
    return { refusal: STARTER_ADDONS_REFUSAL };
  }
  return null;
}

/**
 * What a binding uses in the account beyond the Worker itself, in words a person reads: a resource by its name or
 * id, or a product by its name (Workers AI, sending email), which is the same thing however its variable is called.
 * Null for a binding that uses nothing else: its own settings, and its own Durable Objects and Workflows.
 */
function bindingResource(binding: z.infer<typeof bindingSchema>, workerName: string): string | null {
  if (OWN_BINDING_TYPES.has(binding.type)) {
    return null;
  }
  const another = binding.script_name !== undefined && binding.script_name !== workerName;
  switch (binding.type) {
    case 'd1':
      return `the D1 database ${binding.id ?? binding.database_id ?? 'without an id'}`;
    case 'kv_namespace':
      return `the KV namespace ${binding.namespace_id ?? 'without an id'}`;
    case 'r2_bucket':
      return `the R2 bucket ${binding.bucket_name ?? 'without a name'}`;
    case 'service':
      return binding.service === workerName ? null : `the Worker ${binding.service ?? 'without a name'}`;
    case 'queue':
      return `the queue ${binding.queue_name ?? 'without a name'}`;
    case 'durable_object_namespace':
      return another ? `the Durable Object ${binding.class_name ?? ''} of the Worker ${binding.script_name}` : null;
    case 'workflow':
      return another ? `the Workflow ${binding.workflow_name ?? ''} of the Worker ${binding.script_name}` : null;
    case 'analytics_engine':
      return `the Analytics Engine dataset ${binding.dataset ?? 'without a name'}`;
    case 'vectorize':
      return `the Vectorize index ${binding.index_name ?? 'without a name'}`;
    case 'pipelines':
      return `the pipeline ${binding.pipeline ?? 'without a name'}`;
    case 'ai':
      return 'Workers AI';
    case 'browser':
      return 'Browser Rendering';
    case 'images':
      return 'Cloudflare Images';
    case 'media':
      return 'Cloudflare Media';
    case 'send_email':
      return 'sending email';
    default:
      return `a binding of type ${binding.type}`;
  }
}

/** Everything a Worker's settings use in the account beyond the Worker itself, tail Workers among them. */
function settingsResources(settings: z.infer<typeof workerSettingsSchema>, workerName: string): Set<string> {
  const resources = new Set<string>();
  for (const binding of settings.bindings ?? []) {
    const resource = bindingResource(binding, workerName);
    if (resource) {
      resources.add(resource);
    }
  }
  for (const consumer of [...(settings.tail_consumers ?? []), ...(settings.streaming_tail_consumers ?? [])]) {
    if (consumer.service && consumer.service !== workerName) {
      resources.add(`the tail Worker ${consumer.service}`);
    }
  }
  return resources;
}

/**
 * For a collaborator's publish: what the Worker being uploaded would use that the project's live Worker doesn't use
 * already (`live`, its settings as Cloudflare has them; none for a project never published). Empty when it adds
 * nothing.
 */
export function addedResources(
  upload: z.infer<typeof workerSettingsSchema>,
  live: z.infer<typeof workerSettingsSchema> | null,
  workerName: string,
): string[] {
  const has = live ? settingsResources(live, workerName) : new Set<string>();
  return [...settingsResources(upload, workerName)].filter((resource) => !has.has(resource));
}

/** The D1 databases a Worker's settings bind, by id: the ones a collaborator's publish may run SQL on. */
export function boundDatabases(settings: z.infer<typeof workerSettingsSchema> | null): Set<string> {
  return new Set(
    (settings?.bindings ?? []).flatMap((binding) => {
      const id = binding.type === 'd1' ? (binding.id ?? binding.database_id) : undefined;
      return id === undefined ? [] : [id];
    }),
  );
}

/** Said when a collaborator's publish would add something to the account. */
export function collaboratorRefusal(added: readonly string[]): string {
  return `This version adds ${added.join(', ')} to the project. Someone added to a project works with what it already has: its creator, or an admin of its space, publishes a version that adds something.`;
}

/**
 * Deterministic per-project prefix for managed-hosting resources (D1, KV, R2, Queues, Workflows).
 * Twelve hex chars from the project UUID make cross-project resource collisions practically impossible.
 */
export function projectResourcePrefix(projectId: string): string {
  const hex = projectId.replace(/-/g, '').toLowerCase().slice(0, 12);
  return `p-${hex}-`;
}

/** Whether a resource name belongs strictly to `projectId` under managed multi-tenant isolation. */
export function isProjectScopedResourceName(name: string, projectId: string): boolean {
  const lower = name.toLowerCase();
  return !isCloudChefResourceName(lower) && lower.startsWith(projectResourcePrefix(projectId));
}

/**
 * Deterministic, collision-free Worker/service name for a project on managed hosting.
 * Never starts with `cloudchef` and always ends with an 8-hex project suffix so no two projects can collide.
 */
export function managedWorkerName(slug: string | null | undefined, projectId: string): string {
  const suffix = projectId.replace(/-/g, '').toLowerCase().slice(0, 8) || '00000000';
  const cleaned = (slug ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  const base = cleaned && !isCloudChefResourceName(cleaned) ? cleaned.slice(0, 32).replace(/-+$/, '') : 'app';
  return `cc-${base || 'app'}-${suffix}`;
}

/** Binding types a new tenant app on shared managed hosting may declare (subject to per-project resource scoping). */
const MANAGED_TENANT_BINDING_TYPES = new Set([
  ...OWN_BINDING_TYPES,
  'durable_object_namespace',
  'd1',
  'kv_namespace',
  'r2_bucket',
  'queue',
  'workflow',
]);

type BoundProjectResources = {
  databases: Set<string>;
  namespaces: Set<string>;
  buckets: Set<string>;
  queues: Set<string>;
  workflows: Set<string>;
  extraBindingTypes: Set<string>;
};

function boundProjectResources(settings: z.infer<typeof workerSettingsSchema> | null): BoundProjectResources {
  const result: BoundProjectResources = {
    databases: new Set(),
    namespaces: new Set(),
    buckets: new Set(),
    queues: new Set(),
    workflows: new Set(),
    extraBindingTypes: new Set(),
  };
  for (const binding of settings?.bindings ?? []) {
    if (!MANAGED_TENANT_BINDING_TYPES.has(binding.type)) {
      result.extraBindingTypes.add(binding.type);
    }
    if (binding.type === 'd1') {
      const id = binding.id ?? binding.database_id;
      if (id) {
        result.databases.add(id);
      }
    } else if (binding.type === 'kv_namespace' && binding.namespace_id) {
      result.namespaces.add(binding.namespace_id);
    } else if (binding.type === 'r2_bucket' && binding.bucket_name) {
      result.buckets.add(binding.bucket_name.toLowerCase());
    } else if (binding.type === 'queue' && binding.queue_name) {
      result.queues.add(binding.queue_name.toLowerCase());
    } else if (binding.type === 'workflow' && binding.workflow_name) {
      result.workflows.add(binding.workflow_name.toLowerCase());
    }
  }
  for (const declared of Object.values(settings?.exports ?? {})) {
    if (declared.name) {
      result.workflows.add(declared.name.toLowerCase());
    }
  }
  return result;
}

/**
 * Enforces hard per-project multi-tenant isolation on managed hosting:
 * - No project may bind another project's Worker, Durable Object, D1 database, KV namespace, R2 bucket, Queue, or Workflow.
 * - Any newly referenced D1/KV/R2/Queue/Workflow must carry this project's unique `p-<id12>-` prefix.
 * - Resources already bound on this project's existing live Worker remain grandfathered exclusively for this project.
 */
export function deployTenantIsolationCheck(args: {
  settings: z.infer<typeof workerSettingsSchema>;
  workerName: string;
  projectId: string;
  liveSettings: z.infer<typeof workerSettingsSchema> | null;
  databaseNames: ReadonlyMap<string, string>;
  namespaceTitles: ReadonlyMap<string, string>;
}): { refusal: string } | null {
  const live = boundProjectResources(args.liveSettings);
  const refuse = (reason: string) => ({ refusal: `Managed hosting isolation refused this deploy: ${reason}` });

  for (const binding of args.settings.bindings ?? []) {
    if (!MANAGED_TENANT_BINDING_TYPES.has(binding.type)) {
      if (binding.type === 'service') {
        if (binding.service !== args.workerName) {
          return refuse('binding another service is not allowed.');
        }
        continue;
      }
      if (!live.extraBindingTypes.has(binding.type)) {
        return refuse(`binding type "${binding.type}" is not enabled on managed hosting.`);
      }
      continue;
    }

    if (binding.type === 'durable_object_namespace') {
      if (binding.script_name !== undefined && binding.script_name !== args.workerName) {
        return refuse('binding another project’s Durable Object is not allowed.');
      }
      continue;
    }

    if (binding.type === 'd1') {
      const id = binding.id ?? binding.database_id;
      if (!id) {
        return refuse('a database binding is missing its identifier.');
      }
      if (!live.databases.has(id)) {
        const name = args.databaseNames.get(id);
        if (!name || !isProjectScopedResourceName(name, args.projectId)) {
          return refuse('databases must be owned by this project.');
        }
      }
      continue;
    }

    if (binding.type === 'kv_namespace') {
      const id = binding.namespace_id;
      if (!id) {
        return refuse('a KV binding is missing its identifier.');
      }
      if (!live.namespaces.has(id)) {
        const title = args.namespaceTitles.get(id);
        if (!title || !isProjectScopedResourceName(title, args.projectId)) {
          return refuse('KV namespaces must be owned by this project.');
        }
      }
      continue;
    }

    if (binding.type === 'r2_bucket') {
      const bucket = binding.bucket_name ?? '';
      if (
        !bucket ||
        (!live.buckets.has(bucket.toLowerCase()) && !isProjectScopedResourceName(bucket, args.projectId))
      ) {
        return refuse('storage buckets must be owned by this project.');
      }
      continue;
    }

    if (binding.type === 'queue') {
      const queue = binding.queue_name ?? '';
      if (!queue || (!live.queues.has(queue.toLowerCase()) && !isProjectScopedResourceName(queue, args.projectId))) {
        return refuse('queues must be owned by this project.');
      }
      continue;
    }

    if (binding.type === 'workflow') {
      const workflow = binding.workflow_name ?? '';
      if (
        !workflow ||
        (binding.script_name !== undefined && binding.script_name !== args.workerName) ||
        (!live.workflows.has(workflow.toLowerCase()) && !isProjectScopedResourceName(workflow, args.projectId))
      ) {
        return refuse('workflows must be owned by this project.');
      }
    }
  }

  for (const consumer of [...(args.settings.tail_consumers ?? []), ...(args.settings.streaming_tail_consumers ?? [])]) {
    if (consumer.service && consumer.service !== args.workerName) {
      return refuse('tailing to another service is not allowed.');
    }
  }

  for (const declared of Object.values(args.settings.exports ?? {})) {
    if (
      declared.name &&
      !live.workflows.has(declared.name.toLowerCase()) &&
      !isProjectScopedResourceName(declared.name, args.projectId)
    ) {
      return refuse('exported workflow names must be owned by this project.');
    }
  }

  return null;
}

/** Whether a D1 database id may receive SQL/migrations from `projectId` under managed hosting isolation. */
export function isDatabaseAllowedForProject(args: {
  databaseId: string;
  databaseName: string | null;
  projectId: string;
  liveSettings: z.infer<typeof workerSettingsSchema> | null;
}): boolean {
  if (args.databaseName && isCloudChefResourceName(args.databaseName)) {
    return false;
  }
  if (boundDatabases(args.liveSettings).has(args.databaseId)) {
    return true;
  }
  return args.databaseName !== null && isProjectScopedResourceName(args.databaseName, args.projectId);
}
