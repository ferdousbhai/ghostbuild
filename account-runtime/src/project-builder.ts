import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import * as z from 'zod/mini';
import { accountRuntimeConnectionIdentity } from '../../app/lib/.server/cloudflare/cloudflare-api-runtime-identity';
import {
  addedResources,
  boundDatabases,
  collaboratorRefusal,
  deployAddonsPolicyCheck,
  deployApiDecision,
  deployAssetsSizeCheck,
  deployBindingsCheck,
  deployTenantIsolationCheck,
  isCloudChefResourceName,
  isDatabaseAllowedForProject,
  isProjectScopedResourceName,
  managedWorkerName,
  STARTER_ADDONS_REFUSAL,
  workerSettingsSchema,
  type BindingLookups,
} from '../../app/lib/.server/cloudflare/deploy-api-policy';
import { GIT_PROXY_HOST, handleGitProxyRequest, workspaceRefsPrefix } from '../../app/lib/.server/cloudflare/git-proxy';
import {
  claimProjectDeployment,
  projectDeploymentCredential,
  reportProjectDeployment,
  retryProjectDeployment,
  type DeploymentReportOutcome,
} from '../../app/lib/.server/cloudflare/linked-project-client';
import {
  deployWorkerName,
  isCloudChefWorkerName,
  readBuildPlan,
  unpublishedPreviewRefusal,
  type BuildPlan,
} from '../../app/lib/.server/cloudflare/project-build-plan';
import {
  ProjectRepositories,
  type BlobReader,
  type OpenCommit,
} from '../../app/lib/.server/cloudflare/project-repository';
import {
  formatIncompleteScanReason,
  formatSecretBlockReason,
  scanCommit,
} from '../../app/lib/.server/cloudflare/secret-scanner';
import { formatSecretFindingsSummary } from '../../app/lib/safety';
import { BUILD_OUTPUT } from '../../tab-build/protocol';
import {
  ACCOUNT_COORDINATOR_SINGLETON_NAME,
  coordinatorSnapshotStore,
  type AccountCoordinator,
} from './account-coordinator';
import {
  asBuildUserCommand,
  BUILD_USER,
  BUILD_UID,
  BUILDER_TOOLS_MARKER,
  computeWarmDepsCacheKey,
  endBuildPhase,
  fetchCommand,
  restoreWarmDepsCommand,
  stashWarmDepsCommand,
  WORK_DIR,
} from './project-builder-scripts';
import {
  attachedDomainHostnames,
  CF,
  cfBuiltCommand,
  cfBuiltWorker,
  cfInstallLine,
  cfMigrationsArgs,
  cfPublishArgs,
  ensureManagedCustomDomain,
  missingOutputReason,
  namedWorkerConfig,
  ownUploadsAsCf,
  PUBLISH_DIR,
  PUBLISH_WORKER_CONFIG,
  publishedAddress,
  publishedAddressReads,
  publishFolderCommand,
  sealServerAppCommand,
  sealStaticAssetsCommand,
  usesAddons,
  writeWorkerConfigCommand,
  type SealedWorkerConfig,
} from './cf-deploy';
import { withOwnResources } from './own-resources';
import { parseJson } from './parse-json';
import { TAB_SITE_FOLDER, TabBuilds, type TabBuildRequest, type TabBuildResult } from './tab-build';
import { lookedUpField, sentPastRefusals } from './resource-lookup';
import { keptSite, publishSite, readSite, type Site } from './site-publish';
import { applyMigrations, readTabWorker, withWorkerConfig } from './worker-publish';
import { failedCommandLog, runTrackedSandboxCommand, type SandboxCommand } from './tracked-command';
import { shellQuote } from './shell-quote';
import { first } from './sql-rows';
import { ContainerProcesses } from './container-process';
import {
  BASE_PNPM_VERSION,
  BUILDER_CONTAINER_COMMAND_ENV,
  IDLE_ENTRYPOINT,
  startBaseContainer,
} from './base-container';
import { PROJECT_WORKSPACE_CONTAINER_INSTANCE_TYPE } from '../../app/lib/.server/cloudflare/project-workspace-container-policy';
import { type ScheduledCallbackPayload, ScheduledCallbacks } from './scheduled-callbacks';

/** Kept a while after a publish, so the project's next one finds its tools and package downloads in place. */
const BUILDER_CONTAINER_IDLE_TIMEOUT_MS = 5 * 60_000;

/**
 * Builds and deploys a CloudChef project, one commit at a time, in a container of its own: one ProjectBuilder per
 * project in the connected Cloudflare account's runtime. It runs the same steps every time:
 *
 *   1. read how the commit builds from its own files (`buildPlan`), in the Worker;
 *   2. fetch that commit through a read-only git proxy, install its packages and build it, as an unprivileged user
 *      that holds no credential;
 *   3. stop every process of that user, take the files from it, and move its Cloudflare Build Output into a publish
 *      folder of its own (`cf-deploy.ts`), so nothing of the project runs from then on;
 *   4. apply its D1 migrations and publish with CloudChef's own `cf` (`--provision=true` for owners/admins,
 *      `--provision=false` for collaborators), whose every request to Cloudflare this builder sends on itself, with
 *      the account's authorization, only while the control plane says this deploy is running and only if it is one a
 *      deploy of this one Worker may make (`deployApiDecision`): the token never leaves this object;
 *   5. report how it went, keeping the log here, in the account's own runtime.
 *
 * Two kinds of project skip the container, between the same reports: a plain static site has nothing to build, so its
 * files go from the repository to Cloudflare (`site-publish.ts`); and a site or server app that Vite builds is built by
 * a member's own open tab when there is one (`tab-build.ts`).
 *
 * Each step runs in a scheduled call of its own, so none outlasts the time one may run; between them the job's
 * step is kept here, and a job whose container was lost starts over, a few times at most. While a step runs, a
 * heartbeat renews the deploy's lease and stops the work as soon as a newer commit supersedes it; and the runtime
 * counts as busy, so an upgrade never cuts a deploy off.
 */

/** The deploy's own address for Cloudflare's API, which the deploy proxy answers. */
const DEPLOY_API_HOST = 'cloudflare-api.internal';
const CLOUDFLARE_API = 'https://api.cloudflare.com';

/** Each under the time one scheduled call may run, with room for the step around it. */
const INSTALL_TIMEOUT_MS = 12 * 60_000;
const BUILD_TIMEOUT_MS = 12 * 60_000;
const DEPLOY_TIMEOUT_MS = 10 * 60_000;
const SHORT_TIMEOUT_MS = 2 * 60_000;
const HEARTBEAT_MS = 45_000;
/** How long the pre-publish secret scan may take: nobody waits on this one as they do on a page's check. */
const SCAN_BUDGET_MS = 5 * 60_000;
/** How long a deploy waits for another of the project to finish, in rounds of `BUSY_WAIT_SECONDS`. */
const BUSY_WAIT_SECONDS = 20;
const MAX_BUSY_WAITS = 40;
/** How often a job whose container was lost starts over before it counts as failed. */
const MAX_RESTARTS = 2;
const UPGRADE_WAIT_SECONDS = 60;
/** How often a build that waits for a browser tab looks whether the tab is still there. */
const TAB_WAIT_SECONDS = 10;
/**
 * A step that starts this soon into a scheduled call runs in the same call; the longest step's timeout and this
 * stay within the time one call may run.
 */
const SAME_CALL_MS = 60_000;
/** Max time an inline static publish waits inside `enqueue()` before returning while finishing in the background. */
const INLINE_STATIC_PUBLISH_BUDGET_MS = 8_000;
/** The account's token is asked for again this often while a deploy runs, so a stopped one loses it soon. */
const TOKEN_REUSE_MS = 20_000;
const MAX_LOG_CHARACTERS = 64 * 1024;
/** What one logged step keeps of its output: its start and its end, which is where a failure says why. */
const LOGGED_OUTPUT_BYTES = 48 * 1024;
const KEPT_LOGS = 10;

type BuilderEnv = {
  PROJECT_BUILDER: DurableObjectNamespace<ProjectBuilder>;
  ACCOUNT_COORDINATOR: DurableObjectNamespace<AccountCoordinator>;
  ARTIFACTS: Artifacts;
  CONTROL_PLANE_SECRET: string;
  CLOUDCHEF_CONTROL_PLANE_ENDPOINT: string;
  CLOUDFLARE_ACCOUNT_ID: string;
  CLOUDCHEF_CONNECTION_ID: string;
  CLOUDCHEF_CONNECTION_GENERATION: string;
  CLOUDCHEF_ACCOUNT_RUNTIME: string;
};

type Step = 'prepare' | 'tab' | 'install' | 'build' | 'seal' | 'migrate' | 'deploy';
type DeployablePlan = Extract<BuildPlan, { deployable: true }>;
type WorkerSettings = z.infer<typeof workerSettingsSchema>;
type ReportFields = Omit<Parameters<typeof reportProjectDeployment>[2], 'orgProjectId' | 'deploymentId'>;

type Job = {
  deploymentId: string;
  orgProjectId: string;
  /** The acting member whose push or retry triggered this deploy. */
  userId: string;
  repo: string;
  branch: string;
  commit: string;
  kind: 'production' | 'preview';
  recordedWorker: string | null;
  step: Step;
  restarts: number;
  waits: number;
  plan: DeployablePlan | null;
  workerName: string | null;
  nameTaken: boolean;
  /** What the deploy step publishes: the sealed settings' path in the container, or all there is to it (`keptSite`). */
  deployConfig: string | null;
  /** How many of the plan's D1 databases have had their migrations applied. */
  migrated: number;
  /** The project's name in addresses, which a CloudChef app's Worker is named after. */
  slug: string | null;
  /**
   * A collaborator's publish (the control plane says so): it uses what the project's live Worker already uses in the
   * account, and adds nothing.
   */
  restricted: boolean;
  /** Enforces strict per-project multi-tenant isolation on shared managed hosting. */
  managedIsolation: boolean;
  /** Whether the project owner's hosting plan permits stateful add-ons (database, storage, KV, queues). */
  allowAddons: boolean;
  /** Optional published asset byte cap (e.g. 50 MB on the free trial tier). */
  maxAssetBytes: number | null;
  /** Optional custom wildcard base domain for managed hosted apps (e.g. `ghostbuild.dev`). */
  appBaseDomain: string | null;
  /** Whether the project is public (public projects block deploy on detected secrets; private projects warn). */
  isPublic: boolean;
  /** Deterministic lockfile/manifest hash for restoring `node_modules` inside a warm build container. */
  depsKey: string | null;
};

/** A job as the deploy gate and the token are asked about it. */
type JobRef = Pick<
  Job,
  'deploymentId' | 'orgProjectId' | 'userId' | 'restricted' | 'managedIsolation' | 'allowAddons' | 'maxAssetBytes'
>;

type JobRow = {
  deployment_id: string;
  org_project_id: string;
  user_id: string;
  repo: string;
  branch: string;
  commit_sha: string;
  kind: 'production' | 'preview';
  recorded_worker: string | null;
  status: 'pending' | 'running' | 'done';
  step: Step;
  restarts: number;
  waits: number;
  plan: string | null;
  worker_name: string | null;
  name_taken: number;
  deploy_config: string | null;
  migrated: number;
  project_slug: string | null;
  restricted: number;
  managed_isolation: number;
  allow_addons: number;
  max_asset_bytes: number | null;
  app_base_domain: string | null;
  is_public: number;
  deps_key: string | null;
};

const jobSchema = z.object({
  orgProjectId: z.uuid(),
  userId: z.string().check(z.minLength(1), z.maxLength(128)),
  branch: z.string().check(z.regex(/^[A-Za-z0-9._/-]{1,255}$/)),
  commit: z.string().check(z.regex(/^[0-9a-f]{40}$/)),
  headReadAt: z.optional(z.int().check(z.positive())),
  /** Whose push it is, when not the acting member themselves. */
  pushedBy: z.optional(z.string().check(z.minLength(1), z.maxLength(128))),
  /** A change someone offered: held to what the project already uses, whoever builds it. */
  asCollaborator: z.optional(z.literal(true)),
  /** Run immediately inline (bounded to 8s) for fast container-free static publishes initiated by MCP. */
  runInline: z.optional(z.boolean()),
});

const planSchema = z.looseObject({
  deployable: z.literal(true),
  mode: z.catch(z.optional(z.enum(['cloudflare', 'static-raw', 'static-build', 'server-build'])), 'cloudflare'),
  packageManager: z.enum(['npm', 'pnpm', 'yarn', 'bun']),
  install: z.nullable(z.string()),
  build: z.nullable(z.string()),
  outputDir: z.optional(z.nullable(z.string())),
  entry: z.optional(z.nullable(z.string())),
  spa: z.optional(z.boolean()),
  addons: z.optional(
    z.object({
      database: z.optional(z.boolean()),
      storage: z.optional(z.boolean()),
      kv: z.optional(z.boolean()),
    }),
  ),
  inTab: z.optional(z.boolean()),
  hasMigrations: z.optional(z.boolean()),
  workerName: z.string(),
  migrations: z.array(z.object({ binding: z.string(), databaseName: z.string(), databaseId: z.optional(z.string()) })),
});

/** What a step leads to: the next step, a wait before this one is tried again, or the end of the job. */
type StepOutcome = { next: Step } | { waitSeconds: number } | 'done';

/** A step that failed, with where it failed and what to tell the person. */
class StepFailure extends Error {
  constructor(
    readonly stage: 'config' | 'install' | 'build' | 'migrations' | 'deploy' | 'interrupted',
    message: string,
  ) {
    super(message);
    this.name = 'StepFailure';
  }
}

/** The work was superseded by a newer commit, or isn't this runtime's any more: stop quietly. */
class StepAbandoned extends Error {}

const LIVE_SETTINGS_UNREAD = 'CloudChef couldn’t read what the project’s Worker uses now. Publish again.';

const DEPLOY_REFUSED = (message: string) =>
  Response.json({ success: false, errors: [{ code: 10000, message }] }, { status: 403 });

export class ProjectBuilder extends DurableObject<BuilderEnv> {
  private readonly processes = new ContainerProcesses(
    async () => this.requireContainer(),
    () => null,
  );
  private readonly scheduledCallbacks: ScheduledCallbacks<'runNext'>;
  #deployToken: { deploymentId: string; token: string; at: number } | null = null;
  /** Why the running `cf` or Wrangler command of a collaborator's publish was refused a request, for its ending. */
  #collaboratorRefusal: string | null = null;
  /** When the last step ended, so one scheduled call runs only one step even if several calls fall due at once. */
  #lastStepEndedAt = 0;
  /** The deploy proxy's requests in the running `cf` or Wrangler command, summed up in the log when it ends. */
  #requests: RequestTally = emptyRequestTally();
  /** The builds members' open tabs do, and what they sent: only in memory, so a fresh instance starts them over. */
  readonly #tabs = new TabBuilds();
  /** When the scheduled call the next step runs in started, if a step just ended in it. */
  #callStartedAt: number | null = null;
  /** Terminal outcome recorded in-memory for recent inline static publishes so `enqueue()` can return `liveUrl`. */
  readonly #outcomes = new Map<string, { state: 'live' | 'failed' | 'not_deployable'; liveUrl: string | null }>();

  constructor(ctx: DurableObjectState<{}>, env: BuilderEnv) {
    super(ctx, env);
    this.scheduledCallbacks = new ScheduledCallbacks(ctx.storage, 'builder_scheduled_callbacks');
    this.scheduledCallbacks.initialize();
    // The idle window does not survive a restart of this object, while its container can.
    if (ctx.container?.running) {
      void ctx.blockConcurrencyWhile(() =>
        ctx.container!.setInactivityTimeout(BUILDER_CONTAINER_IDLE_TIMEOUT_MS).catch(() => undefined),
      );
    }
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS builder_jobs (
      deployment_id TEXT PRIMARY KEY,
      org_project_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      repo TEXT NOT NULL,
      branch TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      kind TEXT NOT NULL,
      recorded_worker TEXT,
      status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'done')),
      step TEXT NOT NULL DEFAULT 'prepare',
      restarts INTEGER NOT NULL DEFAULT 0,
      waits INTEGER NOT NULL DEFAULT 0,
      plan TEXT,
      worker_name TEXT,
      name_taken INTEGER NOT NULL DEFAULT 0,
      deploy_config TEXT,
      migrated INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      project_slug TEXT,
      restricted INTEGER NOT NULL DEFAULT 0,
      managed_isolation INTEGER NOT NULL DEFAULT 1,
      allow_addons INTEGER NOT NULL DEFAULT 1,
      app_base_domain TEXT,
      is_public INTEGER NOT NULL DEFAULT 0,
      deps_key TEXT
    )`);
    try {
      ctx.storage.sql.exec('ALTER TABLE builder_jobs ADD COLUMN deps_key TEXT');
    } catch {
      // Column already exists on fresh or upgraded objects.
    }
    try {
      ctx.storage.sql.exec('ALTER TABLE builder_jobs ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0');
    } catch {
      // Column already exists on fresh or upgraded objects.
    }
    try {
      ctx.storage.sql.exec('ALTER TABLE builder_jobs ADD COLUMN managed_isolation INTEGER NOT NULL DEFAULT 1');
    } catch {
      // Column already exists on fresh or upgraded objects.
    }
    try {
      ctx.storage.sql.exec('ALTER TABLE builder_jobs ADD COLUMN allow_addons INTEGER NOT NULL DEFAULT 1');
    } catch {
      // Column already exists on fresh or upgraded objects.
    }
    try {
      ctx.storage.sql.exec('ALTER TABLE builder_jobs ADD COLUMN max_asset_bytes INTEGER');
    } catch {
      // Column already exists on fresh or upgraded objects.
    }
    try {
      ctx.storage.sql.exec('ALTER TABLE builder_jobs ADD COLUMN app_base_domain TEXT');
    } catch {
      // Column already exists on fresh or upgraded objects.
    }
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS builder_logs (
      deployment_id TEXT PRIMARY KEY,
      log TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
    // Which deploy, of which Worker, may send requests to Cloudflare now: none, outside a deploy step.
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS builder_gate (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      deployment_id TEXT NOT NULL,
      org_project_id TEXT NOT NULL,
      worker_name TEXT NOT NULL
    )`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS builder_proxy_key (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      key TEXT NOT NULL
    )`);
    // A fresh instance runs no step yet, so a gate the last one left open is closed.
    ctx.storage.sql.exec('DELETE FROM builder_gate');
  }

  /**
   * Runs `runNext` later, on this object's alarm, replacing any earlier schedule for it. An alarm a runtime from
   * before Sandbox 1.0 armed finds no row here: then any unfinished job is picked up again.
   */
  private async schedule(delaySeconds: number, callback: 'runNext', payload: ScheduledCallbackPayload): Promise<void> {
    await this.scheduledCallbacks.schedule(delaySeconds, callback, payload);
  }

  override async alarm(): Promise<void> {
    let ran = false;
    await this.scheduledCallbacks.runDue(async (callback) => {
      if (callback === 'runNext') {
        ran = true;
        await this.runNext();
      }
    });
    if (!ran && !this.scheduledCallbacks.has('runNext')) {
      const unfinished = first(
        this.ctx.storage.sql.exec<{ found: number }>(
          "SELECT 1 AS found FROM builder_jobs WHERE status IN ('pending', 'running') LIMIT 1",
        ),
      );
      if (unfinished) {
        await this.runNext();
      }
    }
  }

  private requireContainer(): Container {
    const container = this.ctx.container;
    if (!container) {
      throw new Error('The project builder has no container configured.');
    }
    return container;
  }

  /**
   * A fresh container on the runtime's base (its snapshot, or the managed image set up, base-container.ts), idle
   * until a step runs: a build has no use for computerd. It reaches the internet for package downloads; Cloudflare's
   * API only through the deploy proxy.
   */
  private coordinator(): DurableObjectStub<AccountCoordinator> {
    return this.env.ACCOUNT_COORDINATOR.get(
      this.env.ACCOUNT_COORDINATOR.idFromName(ACCOUNT_COORDINATOR_SINGLETON_NAME),
    );
  }

  private async start(): Promise<void> {
    const container = this.requireContainer();
    const started = await startBaseContainer({
      container,
      store: coordinatorSnapshotStore(this.coordinator()),
      holder: `builder:${this.ctx.id.toString()}:${crypto.randomUUID()}`,
      options: {
        entrypoint: IDLE_ENTRYPOINT,
        env: {},
        enableInternet: true,
        instance: PROJECT_WORKSPACE_CONTAINER_INSTANCE_TYPE,
      },
    });
    console.info({ event: 'builder_container_started', source: started.source, snapshotTaken: started.snapshotTaken });
    await this.keepContainerWarm();
  }

  /** Refreshes the sliding 5-minute keep-warm window so follow-up MCP/mobile edits skip cold container boots. */
  private async keepContainerWarm(): Promise<void> {
    if (this.ctx.container?.running) {
      await this.ctx.container.setInactivityTimeout(BUILDER_CONTAINER_IDLE_TIMEOUT_MS).catch(() => undefined);
    }
  }

  /** Stops the container, and with it whatever still runs there. */
  private async destroy(): Promise<void> {
    if (this.ctx.container?.running) {
      await this.ctx.container.destroy();
    }
  }

  /**
   * Builds and deploys `commit` of `branch` once the control plane hands it to this runtime: the first time it is
   * asked for that commit, or when the runtime that had it stopped. A later ask for a commit claimed does nothing.
   */
  async enqueue(value: {
    orgProjectId: string;
    userId: string;
    branch: string;
    commit: string;
    headReadAt?: number;
    pushedBy?: string;
    asCollaborator?: true;
    runInline?: boolean;
  }): Promise<{
    queued: boolean;
    deploymentId?: string;
    state?: 'live' | 'failed' | 'not_deployable' | 'building' | 'deploying';
    liveUrl?: string | null;
  }> {
    const request = jobSchema.parse(value);
    const claimed = await claimProjectDeployment(this.env, this.identityFor(request.userId), {
      orgProjectId: request.orgProjectId,
      branch: request.branch,
      commit: request.commit,
      headReadAt: request.headReadAt,
      pushedBy: request.pushedBy,
      asCollaborator: request.asCollaborator,
    });
    if (!claimed.claimed) {
      return { queued: false };
    }
    const jobRecord = {
      deploymentId: claimed.deploymentId,
      orgProjectId: request.orgProjectId,
      userId: request.userId,
      repo: claimed.repo,
      branch: request.branch,
      commit: request.commit,
      kind: claimed.kind,
      recordedWorker: claimed.workerName,
      slug: claimed.slug,
      restricted: claimed.restricted === true,
      managedIsolation: claimed.managedIsolation !== false,
      allowAddons: claimed.allowAddons !== false,
      maxAssetBytes: claimed.maxAssetBytes ?? null,
      appBaseDomain: claimed.appBaseDomain ?? null,
      isPublic: claimed.isPublic === true,
    };
    const earlierPending = request.runInline
      ? first(
          this.ctx.storage.sql.exec<{ found: number }>(
            "SELECT 1 AS found FROM builder_jobs WHERE status IN ('pending', 'running') AND deployment_id != ? LIMIT 1",
            claimed.deploymentId,
          ),
        )
      : null;
    if (request.runInline && !earlierPending) {
      this.#outcomes.delete(claimed.deploymentId);
      await this.addJob(jobRecord, { scheduleAlarm: false });
      const inlineWork = this.runNext({ immediate: true });
      this.ctx.waitUntil(inlineWork.catch(() => undefined));
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          inlineWork,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, INLINE_STATIC_PUBLISH_BUDGET_MS);
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
      const outcome = this.#outcomes.get(claimed.deploymentId);
      if (outcome) {
        return {
          queued: true,
          deploymentId: claimed.deploymentId,
          state: outcome.state,
          liveUrl: outcome.liveUrl,
        };
      }
      return { queued: true, deploymentId: claimed.deploymentId, state: 'deploying', liveUrl: null };
    }
    await this.addJob(jobRecord);
    return { queued: true, deploymentId: claimed.deploymentId };
  }

  /** Starts a failed deploy again, or one that went to a derived name again to its config's Worker, as a new attempt. */
  async retry(value: {
    orgProjectId: string;
    userId: string;
    deploymentId: string;
    toWantedWorker?: true;
  }): Promise<{ deploymentId: string }> {
    const identity = this.identityFor(value.userId);
    const retried = await retryProjectDeployment(this.env, identity, {
      orgProjectId: value.orgProjectId,
      deploymentId: value.deploymentId,
      toWantedWorker: value.toWantedWorker,
    });
    const claimed = await claimProjectDeployment(this.env, identity, {
      orgProjectId: value.orgProjectId,
      branch: retried.branch,
      commit: retried.commit,
    });
    await this.addJob({
      deploymentId: retried.deploymentId,
      orgProjectId: value.orgProjectId,
      userId: value.userId,
      repo: claimed.repo,
      branch: retried.branch,
      commit: retried.commit,
      kind: retried.kind,
      recordedWorker: claimed.workerName,
      slug: claimed.slug,
      restricted: claimed.restricted === true,
      managedIsolation: claimed.managedIsolation !== false,
      allowAddons: claimed.allowAddons !== false,
      maxAssetBytes: claimed.maxAssetBytes ?? null,
      appBaseDomain: claimed.appBaseDomain ?? null,
      isPublic: claimed.isPublic === true,
    });
    return { deploymentId: retried.deploymentId };
  }

  /** The build a member's open tab should do now, if any. */
  tabBuild(tab: string): TabBuildRequest | null {
    return this.#tabs.ask(tab);
  }

  /** Takes a tab's build, or that it failed, and carries on with the deploy; false when it is no longer wanted. */
  async finishTabBuild(result: TabBuildResult): Promise<boolean> {
    const taken = await this.#tabs.finish(result);
    if (taken) {
      await this.schedule(0, 'runNext', {});
    }
    return taken;
  }

  /** The end of a deploy's log, as this runtime kept it; none for one another runtime ran. */
  log(deploymentId: string): string | null {
    return (
      first(
        this.ctx.storage.sql.exec<{ log: string }>(
          'SELECT log FROM builder_logs WHERE deployment_id = ?',
          deploymentId,
        ),
      )?.log ?? null
    );
  }

  /** A job from its first step, replacing any earlier run of the same deployment. */
  private async addJob(
    job: Pick<
      Job,
      | 'deploymentId'
      | 'orgProjectId'
      | 'userId'
      | 'repo'
      | 'branch'
      | 'commit'
      | 'kind'
      | 'recordedWorker'
      | 'slug'
      | 'restricted'
      | 'managedIsolation'
      | 'allowAddons'
      | 'maxAssetBytes'
      | 'appBaseDomain'
      | 'isPublic'
    >,
    options: { scheduleAlarm?: boolean } = {},
  ): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO builder_jobs (deployment_id, org_project_id, user_id, repo, branch, commit_sha, kind, recorded_worker, status,
         created_at, project_slug, restricted, managed_isolation, allow_addons, max_asset_bytes, app_base_domain, is_public)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(deployment_id) DO UPDATE SET user_id = excluded.user_id, repo = excluded.repo,
         recorded_worker = excluded.recorded_worker,
         status = 'pending', step = 'prepare', restarts = 0, waits = 0, plan = NULL, worker_name = NULL,
         name_taken = 0, deploy_config = NULL, migrated = 0, deps_key = NULL, created_at = excluded.created_at,
         project_slug = excluded.project_slug, restricted = excluded.restricted,
         managed_isolation = excluded.managed_isolation, allow_addons = excluded.allow_addons,
         max_asset_bytes = excluded.max_asset_bytes, app_base_domain = excluded.app_base_domain,
         is_public = excluded.is_public`,
      job.deploymentId,
      job.orgProjectId,
      job.userId,
      job.repo,
      job.branch,
      job.commit,
      job.kind,
      job.recordedWorker,
      Date.now(),
      job.slug,
      job.restricted ? 1 : 0,
      job.managedIsolation ? 1 : 0,
      job.allowAddons ? 1 : 0,
      job.maxAssetBytes,
      job.appBaseDomain,
      job.isPublic ? 1 : 0,
    );
    if (options.scheduleAlarm !== false) {
      await this.schedule(0, 'runNext', {});
    }
  }

  /** Runs one step of the oldest unfinished job, then the next: in the same call while it is young, else scheduled. */
  async runNext(options?: { immediate?: boolean }): Promise<void> {
    const chained = this.#callStartedAt;
    const callStartedAt = chained ?? Date.now();
    this.#callStartedAt = null;
    this.closeGate();
    if (!options?.immediate && chained === null && Date.now() - this.#lastStepEndedAt < 900) {
      // Another call already ran a step in this scheduled run; the next goes in a run of its own.
      await this.schedule(1, 'runNext', {});
      return;
    }
    const row = first(
      this.ctx.storage.sql.exec<JobRow>(
        `SELECT * FROM builder_jobs WHERE status IN ('pending', 'running') ORDER BY created_at LIMIT 1`,
      ),
    );
    if (!row) {
      await this.markBusy(false);
      return;
    }
    if (!(await this.mayStart())) {
      // The container is kept from going idle meanwhile, so the job carries on where it was.
      if (row.status === 'pending' && row.step !== 'prepare') {
        await this.stillHasJob(toJob(row));
      }
      await this.schedule(UPGRADE_WAIT_SECONDS, 'runNext', {});
      return;
    }
    const job = toJob(row);
    if (row.status === 'running') {
      // The last step stopped partway (its container or this object went away): the job starts over.
      job.restarts += 1;
      job.step = 'prepare';
    }
    this.ctx.storage.sql.exec(
      "UPDATE builder_jobs SET status = 'running', step = ?, restarts = ? WHERE deployment_id = ?",
      job.step,
      job.restarts,
      job.deploymentId,
    );
    let outcome: StepOutcome;
    try {
      if (job.restarts > MAX_RESTARTS) {
        throw new StepFailure('interrupted', 'Publishing kept stopping partway.');
      }
      const started = Date.now();
      outcome = await this.runStep(job);
      if (outcome === 'done' || 'next' in outcome) {
        this.appendLog(job, `[${job.step}: ${seconds(Date.now() - started)}]\n`);
      }
    } catch (error) {
      await this.endJob(
        job,
        error instanceof StepAbandoned || error instanceof StepFailure
          ? error
          : new StepFailure('interrupted', 'Publishing stopped partway.'),
      );
      outcome = 'done';
    } finally {
      this.closeGate();
      this.#lastStepEndedAt = Date.now();
    }
    if (outcome === 'done') {
      this.#tabs.forget(job.deploymentId);
      this.ctx.storage.sql.exec("UPDATE builder_jobs SET status = 'done' WHERE deployment_id = ?", job.deploymentId);
      this.ctx.storage.sql.exec(
        `DELETE FROM builder_logs WHERE deployment_id NOT IN (
           SELECT deployment_id FROM builder_logs ORDER BY updated_at DESC LIMIT ?)`,
        KEPT_LOGS,
      );
      this.ctx.storage.sql.exec(
        "DELETE FROM builder_jobs WHERE status = 'done' AND deployment_id != ?",
        job.deploymentId,
      );
      const morePending = first(
        this.ctx.storage.sql.exec<{ found: number }>(
          "SELECT 1 AS found FROM builder_jobs WHERE status IN ('pending', 'running') LIMIT 1",
        ),
      );
      if (morePending) {
        await this.schedule(1, 'runNext', {});
      } else {
        await this.keepContainerWarm();
        await this.markBusy(false);
      }
      return;
    }
    if ('waitSeconds' in outcome) {
      this.ctx.storage.sql.exec(
        "UPDATE builder_jobs SET status = 'pending', waits = waits + 1 WHERE deployment_id = ?",
        job.deploymentId,
      );
      await this.schedule(outcome.waitSeconds, 'runNext', {});
      return;
    }
    this.ctx.storage.sql.exec(
      "UPDATE builder_jobs SET status = 'pending', step = ?, waits = 0 WHERE deployment_id = ?",
      outcome.next,
      job.deploymentId,
    );
    if (Date.now() - callStartedAt < SAME_CALL_MS) {
      this.#callStartedAt = callStartedAt;
      await this.runNext();
      return;
    }
    await this.schedule(1, 'runNext', {});
  }

  private async runStep(job: Job): Promise<StepOutcome> {
    if (job.step === 'prepare') {
      return this.prepare(job);
    }
    const plan = job.plan;
    if (!plan || !(await this.stillHasJob(job))) {
      // The container went away between steps: start over from a fresh one.
      this.ctx.storage.sql.exec(
        'UPDATE builder_jobs SET restarts = restarts + 1 WHERE deployment_id = ?',
        job.deploymentId,
      );
      return { next: 'prepare' };
    }
    switch (job.step) {
      case 'tab':
        return this.awaitTab(job, plan);
      case 'install':
        if (plan.install) {
          let restoredFromWarmCache = false;
          if (job.depsKey) {
            const restored = await this.command(restoreWarmDepsCommand(job.depsKey), SHORT_TIMEOUT_MS).catch(
              () => null,
            );
            restoredFromWarmCache = restored?.stdout.trim() === 'hit';
          }
          if (restoredFromWarmCache) {
            this.appendLog(job, '[dependencies restored from warm build machine]\n');
          } else {
            await this.expectRecorded(this.report(job, { state: 'building', step: 'installing' }));
            await this.whileReporting(job, 'building', () =>
              this.asBuildUser(job, 'install', plan.install!, INSTALL_TIMEOUT_MS),
            );
          }
        }
        return { next: plan.build ? 'build' : 'seal' };
      case 'build':
        if (plan.build) {
          await this.expectRecorded(this.report(job, { state: 'building', step: 'building' }));
          await this.whileReporting(job, 'building', () =>
            this.asBuildUser(job, 'build', plan.build!, BUILD_TIMEOUT_MS),
          );
        }
        return { next: 'seal' };
      case 'seal':
        await this.whileReporting(job, 'building', () => this.seal(job, plan));
        return { next: 'migrate' };
      case 'migrate':
        return this.migrate(job, plan);
      case 'deploy':
        return this.deployStep(job, plan);
    }
  }

  /**
   * Reads the commit in the Worker: how it builds, the safety scan, and whether it is a static site this publishes
   * itself. Anything else gets a fresh container with the commit fetched into it.
   */
  private async prepare(job: Job): Promise<StepOutcome> {
    const plan = await new ProjectRepositories(this.env.ARTIFACTS).withCommit(job.repo, job.commit, (opened) =>
      this.readCommit(job, opened),
    );
    if ('outcome' in plan) {
      return plan.outcome;
    }
    await this.whileReporting(job, 'building', async () => {
      const started = Date.now();
      await this.prepareContainer();
      this.appendLog(job, `[build machine set up: ${seconds(Date.now() - started)}]\n`);
      await this.asBuildUser(job, 'install', fetchCommand(job), SHORT_TIMEOUT_MS);
      await this.command(`touch ${jobMarker(job)}`, SHORT_TIMEOUT_MS);
    });
    return { next: plan.install ? 'install' : plan.build ? 'build' : 'seal' };
  }

  /** What the commit's own files decide: the plan to build it by, or how this step ends with no container. */
  private async readCommit(job: Job, opened: OpenCommit): Promise<DeployablePlan | { outcome: StepOutcome }> {
    const started = Date.now();
    const plan = await readBuildPlan(opened.files, opened.read);
    if (!plan.deployable) {
      await this.report(job, { state: 'not_deployable', reason: plan.reason });
      this.#recordOutcome(job.deploymentId, { state: 'not_deployable', liveUrl: null });
      return { outcome: 'done' };
    }
    if (!job.allowAddons && (plan.addons?.database || plan.addons?.storage || plan.addons?.kv)) {
      throw new StepFailure('config', STARTER_ADDONS_REFUSAL);
    }
    const scan = await scanCommit(opened, { budgetMs: SCAN_BUDGET_MS });
    if (scan.findings.length > 0 || !scan.complete) {
      if (job.isPublic) {
        const reason = formatSecretBlockReason(scan.findings, scan.skippedFiles);
        this.appendLog(job, `[safety check] ${reason}\n`);
        throw new StepFailure('config', reason);
      }
      const warning =
        scan.findings.length > 0
          ? formatSecretFindingsSummary(scan.findings)
          : formatIncompleteScanReason(scan.skippedFiles);
      this.appendLog(job, `[safety warning] ${warning}\n`);
    }
    this.appendLog(job, `[${opened.files.length} files checked: ${seconds(Date.now() - started)}]\n`);
    await this.expectRecorded(this.report(job, { state: 'building', step: 'preparing' }));
    let depsKey: string | null = null;
    if (plan.mode !== 'static-raw' && plan.install) {
      const pkgEntry = opened.files.find((file) => file.path === 'package.json');
      const packageJsonText = pkgEntry
        ? await opened
            .read(pkgEntry.oid)
            .then((bytes) => new TextDecoder('utf-8', { fatal: false }).decode(bytes))
            .catch(() => null)
        : null;
      depsKey = await computeWarmDepsCacheKey({
        files: opened.files,
        packageManager: plan.packageManager,
        install: plan.install,
        packageJsonText,
      });
    }
    this.ctx.storage.sql.exec(
      `UPDATE builder_jobs SET plan = ?, worker_name = NULL, name_taken = 0, deploy_config = NULL, migrated = 0, deps_key = ?
       WHERE deployment_id = ?`,
      JSON.stringify(plan),
      depsKey,
      job.deploymentId,
    );
    if (plan.mode === 'static-raw') {
      const site = await readSite({
        files: opened.files,
        outputDir: plan.outputDir ?? '.',
        spa: plan.spa ?? false,
        read: opened.read,
      });
      if (site && 'refusal' in site) {
        throw new StepFailure('config', site.refusal);
      }
      if (site) {
        this.settle(job, { ...plan, workerName: defaultWorkerName(job), migrations: [] }, JSON.stringify(site));
        return { outcome: { next: 'migrate' } };
      }
    }
    // A server app's settings become a project's own only under managed isolation.
    if (plan.inTab && this.#tabs.available() && (plan.mode === 'static-build' || job.managedIsolation)) {
      this.#tabs.wait({
        deploymentId: job.deploymentId,
        commit: job.commit,
        outputDir: plan.mode === 'cloudflare' ? BUILD_OUTPUT : (plan.outputDir ?? null),
      });
      this.settle(job, plan, null);
      return { outcome: { next: 'tab' } };
    }
    return plan;
  }

  /** Waits for a member's open tab to build the project; the build machine does it when the tab doesn't. */
  private async awaitTab(job: Job, plan: DeployablePlan): Promise<StepOutcome> {
    const outcome = this.#tabs.outcome(job.deploymentId);
    if (outcome === 'waiting') {
      await this.expectRecorded(this.report(job, { state: 'building', step: 'building' }));
      return { waitSeconds: TAB_WAIT_SECONDS };
    }
    this.appendLog(job, `\n${outcome.log.trim()}\n`);
    const read = this.#tabs.reader(job.deploymentId);
    const built = outcome.files && read && (await this.readTabBuild(job, plan, outcome.files, read));
    if (!built) {
      this.#tabs.giveUp(job.deploymentId);
      this.appendLog(job, '[not built in a browser tab: using a build machine]\n');
      return { next: 'prepare' };
    }
    this.appendLog(job, '[built in a browser tab]\n');
    this.settle(job, built.plan, JSON.stringify({ ...built.site, fromTab: true }));
    return { next: 'migrate' };
  }

  /** What the files a tab sent come to; null when the build machine has to build the project after all. */
  private async readTabBuild(
    job: Job,
    plan: DeployablePlan,
    paths: string[],
    read: BlobReader,
  ): Promise<{ plan: DeployablePlan; site: Site } | null> {
    const readFolder = async (outputDir: string) => {
      const files = paths.map((path) => ({ path, mode: '100644', oid: path }));
      const site = await readSite({ files, outputDir, spa: plan.spa ?? false, read });
      return site && 'refusal' in site ? null : site;
    };
    if (plan.mode !== 'cloudflare') {
      const site = await readFolder(TAB_SITE_FOLDER);
      return site && { plan: { ...plan, workerName: defaultWorkerName(job), migrations: [] }, site };
    }
    const built = await readTabWorker({
      files: paths,
      folder: TAB_SITE_FOLDER,
      hasMigrations: plan.hasMigrations ?? false,
      read,
    });
    if (!built) {
      return null;
    }
    this.refuseAddons(job, built.worker.config);
    const { assetsDir, migrations, worker, workerName } = built;
    const site = assetsDir ? await readFolder(assetsDir) : { files: [], spa: false };
    for (const note of built.notes) {
      this.appendLog(job, `\n${note}\n`);
    }
    return site && { plan: { ...plan, workerName, migrations }, site: { ...site, worker } };
  }

  private refuseAddons(job: Job, config: SealedWorkerConfig): void {
    if (!job.allowAddons && usesAddons(config)) {
      throw new StepFailure('config', STARTER_ADDONS_REFUSAL);
    }
  }

  /**
   * Ends the build: every process of the build user is stopped, the files are taken from it, and the history and
   * local secrets are removed. Depending on `plan.mode`, moves Build Output, packages auto-detected static assets,
   * or bundles a `cloudchef.json` server entrypoint into Build Output `v1`.
   */
  private async seal(job: Job, plan: DeployablePlan): Promise<void> {
    await this.root(job, 'build', endBuildPhase(), SHORT_TIMEOUT_MS);
    const defaultWorker = defaultWorkerName(job);
    const mode = plan.mode ?? 'cloudflare';

    if (mode === 'cloudflare' || mode === 'static-build') {
      const cfRead = await this.command(cfBuiltCommand(), SHORT_TIMEOUT_MS).catch((error: Error) => {
        if (mode === 'cloudflare') {
          this.appendLog(job, failedCommandLog(error));
          throw new StepFailure('config', 'GhostBuild couldn’t read the built output for this project.');
        }
        return null;
      });
      const firstLine = cfRead?.stdout.trim().split('\n')[0];
      if (cfRead && (mode === 'cloudflare' || firstLine !== 'no-worker')) {
        const built = cfBuiltWorker(cfRead.stdout);
        if ('reason' in built) {
          throw new StepFailure(built.stage, built.reason);
        }
        this.refuseAddons(job, built.config);
        await this.command(publishFolderCommand(built.version, built.config), SHORT_TIMEOUT_MS);
        for (const note of built.notes) {
          this.appendLog(job, `\n${note}\n`);
        }
        this.settle(
          job,
          { ...plan, workerName: built.workerName, migrations: built.migrations },
          PUBLISH_WORKER_CONFIG,
        );
        await this.stashWarmDepsBestEffort(job);
        return;
      }
    }

    if (mode === 'server-build' && plan.entry) {
      const server = sealServerAppCommand({
        entry: plan.entry,
        outputDir: plan.outputDir ?? null,
        workerName: defaultWorker,
        projectId: job.orgProjectId,
        spa: plan.spa ?? false,
        addons: plan.addons,
      });
      const sealed = await this.command(server.command, BUILD_TIMEOUT_MS).catch((error: Error) => {
        this.appendLog(job, failedCommandLog(error));
        throw new StepFailure('build', `GhostBuild couldn’t bundle ${plan.entry}.`);
      });
      if (sealed.stdout.trim() === 'missing-entry') {
        throw new StepFailure('config', `Entry file "${plan.entry}" from ghostbuild.json was not found.`);
      }
      const hasMigrations = sealed.stdout.includes('migrations=yes');
      this.settle(
        job,
        { ...plan, workerName: defaultWorker, migrations: hasMigrations ? server.migrations : [] },
        PUBLISH_WORKER_CONFIG,
      );
      await this.stashWarmDepsBestEffort(job);
      return;
    }

    const staticResult = await this.command(
      sealStaticAssetsCommand({
        outputDir: plan.outputDir ?? null,
        workerName: defaultWorker,
        spa: plan.spa ?? false,
        allowRootFallback: mode === 'static-raw',
      }),
      SHORT_TIMEOUT_MS,
    ).catch((error: Error) => {
      this.appendLog(job, failedCommandLog(error));
      throw new StepFailure('build', 'GhostBuild couldn’t prepare the static files for publishing.');
    });
    if (staticResult.stdout.trim() === 'no-output') {
      throw new StepFailure('config', missingOutputReason(plan.outputDir));
    }
    this.appendLog(job, `[sealed static site: ${staticResult.stdout.trim()}]\n`);
    this.settle(job, { ...plan, workerName: defaultWorker, migrations: [] }, PUBLISH_WORKER_CONFIG);
    await this.stashWarmDepsBestEffort(job);
  }

  /** Preserves sealed `node_modules` inside the warm container for fast follow-up rebuilds. */
  private async stashWarmDepsBestEffort(job: Job): Promise<void> {
    if (!job.depsKey) {
      return;
    }
    await this.command(stashWarmDepsCommand(job.depsKey), SHORT_TIMEOUT_MS).catch(() => undefined);
  }

  /** Keeps the plan, and what the deploy steps publish once the project's part is over. */
  private settle(job: Job, plan: DeployablePlan, deployConfig: string | null): void {
    this.ctx.storage.sql.exec(
      'UPDATE builder_jobs SET plan = ?, deploy_config = ? WHERE deployment_id = ?',
      JSON.stringify(plan),
      deployConfig,
      job.deploymentId,
    );
  }

  /**
   * Moves the deployment to deploying (waiting while another deploy of the project runs) and holds its Worker; then,
   * one database per call, applies D1 migrations before the new code goes live when the database id is known (either
   * in `cloudflare.config.ts` or already bound on the live Worker). Auto-provisioned D1 databases whose id does not
   * exist yet are migrated right after `cf deploy --prebuilt --provision=true` creates them in `deployStep`.
   */
  private async migrate(job: Job, plan: DeployablePlan): Promise<StepOutcome> {
    const deployConfig = job.deployConfig;
    if (!deployConfig) {
      throw new StepFailure('interrupted', 'Publishing lost its place.');
    }
    if (!job.workerName) {
      const started = await this.reportWithWorker(job, { state: 'deploying' });
      if (started.outcome === 'busy') {
        if (job.waits >= MAX_BUSY_WAITS) {
          throw new StepFailure('deploy', 'Another publish of this project took too long to finish.');
        }
        // Its lease is renewed while it waits, as building.
        await this.expectRecorded(this.report(job, { state: 'building' }));
        return { waitSeconds: BUSY_WAIT_SECONDS };
      }
      await this.expectRecorded(Promise.resolve(started.outcome));
      const worker = await this.chooseWorker(job, plan, started.workerName ?? job.recordedWorker);
      await this.refuseUnpublishedPreview(job, worker.name);
      const held = await this.reportWithWorker(job, { state: 'deploying', workerName: worker.name });
      if (held.outcome === 'worker_taken') {
        this.appendLog(job, `\nAnother project publishes to the Worker named ${worker.name}.\n`);
        return 'done';
      }
      await this.expectRecorded(Promise.resolve(held.outcome));
      this.ctx.storage.sql.exec(
        'UPDATE builder_jobs SET worker_name = ?, name_taken = ? WHERE deployment_id = ?',
        worker.name,
        worker.nameTaken ? 1 : 0,
        job.deploymentId,
      );
      return { next: 'migrate' };
    }
    const database = job.kind === 'production' ? plan.migrations[job.migrated] : undefined;
    if (!database) {
      return { next: 'deploy' };
    }
    let databaseId = database.databaseId;
    if (!databaseId) {
      const live = await this.liveSettings(job, job.workerName);
      databaseId = boundDatabaseIdForBinding(live ?? null, database.binding);
      if (!databaseId) {
        // First deploy of an auto-provisioned D1 database: let `cf deploy --provision=true` create it first,
        // then apply its migrations immediately after in `deployStep`.
        return { next: 'deploy' };
      }
    }
    await this.expectRecorded(this.report(job, { state: 'deploying', workerName: job.workerName, step: 'migrating' }));
    this.openGate(job, job.workerName);
    await this.whileReporting(job, 'deploying', () => this.applyMigrations(job, databaseId));
    this.ctx.storage.sql.exec(
      'UPDATE builder_jobs SET migrated = migrated + 1 WHERE deployment_id = ?',
      job.deploymentId,
    );
    return { next: 'migrate' };
  }

  /** Deploys (main) or uploads a preview (another branch), applies any post-provision migrations, then reports. */
  private async deployStep(job: Job, plan: DeployablePlan): Promise<StepOutcome> {
    const workerName = job.workerName;
    if (!workerName || !job.deployConfig) {
      throw new StepFailure('interrupted', 'Publishing lost its place.');
    }
    await this.expectRecorded(this.report(job, { state: 'deploying', workerName, step: 'publishing' }));
    this.openGate(job, workerName);
    const alias = previewAlias(job.branch);
    const site = keptSite(job.deployConfig);
    const url = await this.whileReporting(job, 'deploying', async () => {
      if (site) {
        await this.publishWithoutContainer(job, site, workerName, alias);
      } else {
        await this.nameSealedWorker(job, workerName);
        const args = cfPublishArgs(job.kind, alias, !job.restricted);
        this.appendLog(job, `\n$ cf ${args}\n`);
        await this.runCf(job, 'deploy', args);
      }
      if (job.kind === 'production' && job.migrated < plan.migrations.length) {
        const live = await this.liveSettings(job, workerName);
        for (const pending of plan.migrations.slice(job.migrated)) {
          const databaseId = pending.databaseId ?? boundDatabaseIdForBinding(live ?? null, pending.binding);
          if (!databaseId) {
            this.appendLog(
              job,
              `\nSkipped migrations for ${pending.binding}: couldn’t find its provisioned D1 database id.\n`,
            );
            continue;
          }
          await this.expectRecorded(this.report(job, { state: 'deploying', workerName, step: 'migrating' }));
          await this.applyMigrations(job, databaseId);
        }
      }
      return this.readPublishedAddress(job, workerName, alias);
    });
    const succeeded: Parameters<typeof reportProjectDeployment>[2] = {
      orgProjectId: job.orgProjectId,
      deploymentId: job.deploymentId,
      state: 'succeeded',
      workerName,
    };
    if (url) {
      succeeded.url = url;
    }
    if (job.nameTaken && isCloudChefWorkerName(plan.workerName)) {
      succeeded.reason = `${plan.workerName} is a name CloudChef uses itself, so this went to ${workerName}.`;
    } else if (job.nameTaken) {
      succeeded.reason = `A Worker named ${plan.workerName} was already in the account, so this went to ${workerName}.`;
      succeeded.wantedWorkerName = plan.workerName;
    }
    await reportProjectDeployment(this.env, this.identityFor(job.userId), succeeded);
    this.#recordOutcome(job.deploymentId, { state: 'live', liveUrl: url ?? null });
    return 'done';
  }

  /** Publishes a site or a tab's build with no container, unless a newer commit took its place meanwhile. */
  private async publishWithoutContainer(job: Job, site: Site, workerName: string, alias: string): Promise<void> {
    const publish = async (read: BlobReader) => {
      const worker =
        site.worker &&
        withWorkerConfig(site.worker, await this.projectConfig(job, JSON.stringify(site.worker.config), workerName));
      return publishSite({
        site: { ...site, worker },
        workerName,
        kind: job.kind,
        alias,
        read,
        // A site's upload names nothing of the account's; a Worker's goes through the same gate as `cf`'s.
        send: (path, init) => (worker ? this.gated(path, init) : this.cloudflare(job, path, init)),
        beforeLive: () => this.expectRecorded(this.report(job, { state: 'deploying', workerName })),
      });
    };
    const fromTab = site.fromTab ? this.#tabs.reader(job.deploymentId) : null;
    const fresh = await this.withoutContainer(job, 'deploy', () =>
      fromTab
        ? publish(fromTab)
        : new ProjectRepositories(this.env.ARTIFACTS).withCommit(job.repo, job.commit, ({ read }) => publish(read)),
    );
    this.appendLog(job, `\n[published ${site.files.length} files, ${fresh} of them new]\n`);
  }

  /** Applies the project's D1 migrations: with `cf` where its files are in the container, else from the repository. */
  private async applyMigrations(job: Job, databaseId: string): Promise<void> {
    if (!keptSite(job.deployConfig)) {
      this.appendLog(job, `\n$ cf d1 migrations apply ${databaseId} --dir migrations\n`);
      await this.runCf(job, 'migrations', cfMigrationsArgs(databaseId));
      return;
    }
    const applied = await this.withoutContainer(job, 'migrations', () =>
      new ProjectRepositories(this.env.ARTIFACTS).withCommit(job.repo, job.commit, async (opened) => {
        const files = new Map<string, string>();
        for (const { oid, path } of opened.files) {
          const name = /^migrations\/([^/]+\.sql)$/.exec(path)?.[1];
          if (name) {
            files.set(name, new TextDecoder().decode(await opened.read(oid)));
          }
        }
        return applyMigrations({
          files,
          query: (sql) =>
            this.gated(`/d1/database/${databaseId}/query`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sql }),
            }),
        });
      }),
    );
    this.appendLog(job, `\n[migrations applied: ${applied.join(', ') || 'none were new'}]\n`);
  }

  /** A part of a deploy this builder does itself, failing as one `cf` does would. */
  private async withoutContainer<T>(job: Job, stage: 'deploy' | 'migrations', work: () => Promise<T>): Promise<T> {
    this.#collaboratorRefusal = null;
    try {
      return await work();
    } catch (error) {
      if (error instanceof StepAbandoned || error instanceof StepFailure) {
        throw error;
      }
      this.appendLog(job, `\n${error instanceof Error ? error.message : String(error)}\n`);
      throw new StepFailure(stage, this.#collaboratorRefusal ?? failureSentence(stage));
    }
  }

  /** Writes the settings `cf` publishes the sealed Worker with, as this project's own. */
  private async nameSealedWorker(job: Job, workerName: string): Promise<void> {
    const sealed = await this.command(`cat ${shellQuote(PUBLISH_WORKER_CONFIG)}`, SHORT_TIMEOUT_MS);
    const config = await this.withoutContainer(job, 'deploy', () => this.projectConfig(job, sealed.stdout, workerName));
    await this.command(writeWorkerConfigCommand(config), SHORT_TIMEOUT_MS);
  }

  /** A built Worker's settings as this project's: under the Worker it publishes to, with resources of its own. */
  private async projectConfig(job: Job, built: string, workerName: string): Promise<SealedWorkerConfig> {
    const config = namedWorkerConfig(built, workerName);
    if (!config) {
      throw new StepFailure('config', 'CloudChef couldn’t read the settings the build left for this project.');
    }
    if (!job.managedIsolation) {
      return config;
    }
    const live = await this.liveSettings(job, workerName);
    if (live === undefined) {
      throw new StepFailure('deploy', LIVE_SETTINGS_UNREAD);
    }
    return withOwnResources({
      config,
      projectId: job.orgProjectId,
      live,
      send: (path, init) => this.gated(path, init),
    });
  }

  /** Where a publish `cf` made is served, attaching `<worker>.<appBaseDomain>` for managed production deploys. */
  private async readPublishedAddress(job: Job, workerName: string, alias: string): Promise<string | null> {
    const reads = publishedAddressReads(job.kind, workerName);
    const read = async (path: string | undefined) =>
      path === undefined
        ? undefined
        : this.cloudflare(job, path)
            .then((response) => response.json())
            .catch(() => undefined);
    const [subdomain, workerSubdomain, domains, versions] = await Promise.all([
      read(reads.subdomain),
      read(reads.workerSubdomain),
      read(reads.domains),
      read(reads.versions),
    ]);
    let attachedHostname: string | null = null;
    if (job.kind === 'production' && job.managedIsolation && job.appBaseDomain) {
      const existingDomains = attachedDomainHostnames({ domains, workerName });
      try {
        const token = await this.deployToken(job);
        const attached = await ensureManagedCustomDomain({
          accountId: this.env.CLOUDFLARE_ACCOUNT_ID,
          workerName,
          appBaseDomain: job.appBaseDomain,
          token,
          existingDomains,
        });
        if ('hostname' in attached) {
          attachedHostname = attached.hostname;
          this.appendLog(job, `[app domain: https://${attached.hostname}]\n`);
          if (attached.newlyAttached) {
            await waitForManagedDomainReady(attached.hostname);
          }
        } else {
          this.appendLog(job, `[app domain warning: ${attached.error}]\n`);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unable to attach managed app domain.';
        this.appendLog(job, `[app domain warning: ${message}]\n`);
      }
    }
    return publishedAddress({
      kind: job.kind,
      workerName,
      alias,
      appBaseDomain: job.appBaseDomain,
      attachedHostname,
      answers: { subdomain, workerSubdomain, domains, versions },
    });
  }

  /** Records how a job ended that didn't succeed: quietly when it was superseded, else with its stage and reason. */
  private async endJob(job: Job, error: StepAbandoned | StepFailure): Promise<void> {
    if (error instanceof StepAbandoned) {
      // A superseded deploy that stopped lets the newer one go ahead at once.
      await this.report(job, { state: 'failed', failureStage: 'interrupted' }).catch(() => undefined);
      return;
    }
    this.appendLog(job, `\n${error.message}\n`);
    this.#recordOutcome(job.deploymentId, { state: 'failed', liveUrl: null });
    await this.report(job, { state: 'failed', failureStage: error.stage, reason: error.message }).catch(
      () => undefined,
    );
  }

  #recordOutcome(
    deploymentId: string,
    outcome: { state: 'live' | 'failed' | 'not_deployable'; liveUrl: string | null },
  ): void {
    if (this.#outcomes.size >= 20) {
      const oldest = this.#outcomes.keys().next().value;
      if (oldest !== undefined) {
        this.#outcomes.delete(oldest);
      }
    }
    this.#outcomes.set(deploymentId, outcome);
  }

  private async report(job: Job, fields: ReportFields): Promise<DeploymentReportOutcome> {
    return (await this.reportWithWorker(job, fields)).outcome;
  }

  /** A report, and the Worker the project deploys as now. */
  private reportWithWorker(job: Job, fields: ReportFields) {
    return reportProjectDeployment(this.env, this.identityFor(job.userId), {
      orgProjectId: job.orgProjectId,
      deploymentId: job.deploymentId,
      ...fields,
    });
  }

  /** A report that says to stop (superseded, or not this runtime's) ends the job quietly. */
  private async expectRecorded(outcome: Promise<DeploymentReportOutcome>): Promise<void> {
    if ((await outcome) !== 'recorded') {
      throw new StepAbandoned();
    }
  }

  /**
   * Runs `work` while renewing the deploy's lease and the runtime's busy mark; a heartbeat that finds the deploy
   * superseded (or no longer this runtime's) stops the container, so the work ends at once, abandoned.
   */
  private async whileReporting<T>(job: Job, state: 'building' | 'deploying', work: () => Promise<T>): Promise<T> {
    let stopped = false;
    const timer = setInterval(() => {
      void this.markBusy(true).catch(() => undefined);
      void this.report(job, { state })
        .then((outcome) => {
          if (outcome === 'superseded' || outcome === 'refused') {
            stopped = true;
            this.closeGate();
            void this.destroy().catch(() => undefined);
          }
        })
        .catch(() => undefined);
    }, HEARTBEAT_MS);
    try {
      const result = await work();
      if (stopped) {
        throw new StepAbandoned();
      }
      return result;
    } catch (error) {
      throw stopped ? new StepAbandoned() : error;
    } finally {
      clearInterval(timer);
    }
  }

  /** Whether a step may start: never while an upgrade holds the runtime's window; the runtime is busy from then on. */
  private async mayStart(): Promise<boolean> {
    const coordinator = this.coordinator();
    if (await coordinator.readUpgradeWindow(Date.now())) {
      return false;
    }
    await this.markBusy(true);
    // An upgrade that claimed the window just before this was marked busy goes first.
    if (await coordinator.readUpgradeWindow(Date.now())) {
      await this.markBusy(false);
      return false;
    }
    return true;
  }

  private markBusy(busy: boolean): Promise<void> {
    return this.coordinator().recordActivity(`project-builder:${this.ctx.id.toString()}`, busy, Date.now());
  }

  /**
   * The container with the build user, CloudChef's `cf`, and the two proxies it reaches the world through: the one
   * the project's last publish left, if it is still running, else a fresh one. Only what tools and package managers
   * downloaded carries over; nothing of the last publish's own is left running or in the work folder. Anyone who can
   * publish a branch of the project can publish its main too, so this lets no one do anything new.
   */
  private async prepareContainer(): Promise<void> {
    if (!this.ctx.container?.running) {
      await this.destroy().catch(() => undefined);
      await this.start();
    } else {
      await this.keepContainerWarm();
    }
    const exports = builderExports(this.ctx.exports);
    // Only the proxies made for this container hold the key; anything else that reaches this builder (a Worker
    // binding it, say) can neither read the source nor send through the deploy proxy.
    const proxyKey = crypto.randomUUID();
    this.ctx.storage.sql.exec(
      `INSERT INTO builder_proxy_key (singleton, key) VALUES (1, ?)
       ON CONFLICT(singleton) DO UPDATE SET key = excluded.key`,
      proxyKey,
    );
    const props = { props: { builderId: this.ctx.id.toString(), proxyKey } };
    await this.ctx.container!.interceptOutboundHttp(GIT_PROXY_HOST, exports.BuilderSourceProxy(props));
    await this.ctx.container!.interceptOutboundHttp(DEPLOY_API_HOST, exports.DeployApiProxy(props));
    await this.command(
      [
        'set -eu',
        `if [ ! -f ${BUILDER_TOOLS_MARKER} ]; then`,
        `  id -u ${BUILD_USER} >/dev/null 2>&1 || useradd --uid ${BUILD_UID} --create-home ${BUILD_USER}`,
        `  ${cfInstallLine()}`,
        `  command -v pnpm >/dev/null 2>&1 || npm install --global pnpm@${BASE_PNPM_VERSION} --ignore-scripts --no-audit --no-fund --loglevel=error`,
        '  corepack enable >/dev/null 2>&1 || true',
        `  mkdir -p /opt/cloudchef && touch ${BUILDER_TOOLS_MARKER}`,
        'fi',
        `pkill -KILL -u ${BUILD_USER} || true`,
        `rm -rf ${WORK_DIR} ${PUBLISH_DIR} /opt/cloudchef/job-*`,
        `mkdir -p ${WORK_DIR} && chown ${BUILD_USER}:${BUILD_USER} ${WORK_DIR}`,
      ].join('\n'),
      SHORT_TIMEOUT_MS * 2,
    );
  }

  /** Whether what the job's earlier steps made is still there: in this object, or in the container they ran in. */
  private async stillHasJob(job: Job): Promise<boolean> {
    if (job.step === 'tab') {
      return true;
    }
    const site = keptSite(job.deployConfig);
    if (site) {
      return !site.fromTab || this.#tabs.reader(job.deploymentId) !== null;
    }
    try {
      await this.command(`test -f ${jobMarker(job)}`, SHORT_TIMEOUT_MS);
      return true;
    } catch {
      return false;
    }
  }

  private async asBuildUser(job: Job, stage: 'install' | 'build', command: string, timeout: number): Promise<void> {
    const wrapped = asBuildUserCommand(command);
    this.appendLog(job, `\n$ ${command}\n`);
    await this.logged(job, stage, wrapped, timeout);
  }

  private async root(job: Job, stage: 'build', command: string, timeout: number): Promise<void> {
    await this.logged(job, stage, command, timeout);
  }

  private async logged(job: Job, stage: 'install' | 'build', command: string, timeout: number): Promise<void> {
    try {
      const output = await this.command(command, timeout, undefined, LOGGED_OUTPUT_BYTES);
      this.appendLog(job, `${output.stdout}${output.stderr}`);
    } catch (error) {
      this.appendLog(job, failedCommandLog(error instanceof Error ? error : new Error(String(error))));
      throw new StepFailure(stage, failureSentence(stage));
    }
  }

  private command(command: string, timeout: number, env?: Record<string, string>, maxOutputBytes?: number) {
    const argv: SandboxCommand = ['/bin/bash', '-lc', command];
    return runTrackedSandboxCommand({
      command: argv,
      timeout,
      maxOutputBytes,
      exec: (commandArgv, options) =>
        this.processes.exec(commandArgv, { ...options, env: { ...BUILDER_CONTAINER_COMMAND_ENV, ...env } }),
    });
  }

  /**
   * The Worker this deploy goes to: the one the project already deploys as, else its config's name if the account
   * has no Worker of that name, else a free one derived from it. Only Cloudflare's "not found" counts as free.
   */
  private async chooseWorker(
    job: Job,
    plan: DeployablePlan,
    held: string | null,
  ): Promise<{ name: string; nameTaken: boolean }> {
    if (job.managedIsolation) {
      return {
        name: held ?? managedWorkerName(job.slug, job.orgProjectId),
        nameTaken: false,
      };
    }
    if (held) {
      return { name: held, nameTaken: held !== plan.workerName };
    }
    const response = await this.cloudflare(job, `/workers/services/${plan.workerName}`);
    await response.body?.cancel().catch(() => undefined);
    if (response.status !== 200 && response.status !== 404) {
      throw new StepFailure('deploy', `CloudChef couldn’t check whether a deployment named ${plan.workerName} exists.`);
    }
    return deployWorkerName({
      recorded: null,
      configName: plan.workerName,
      projectId: job.orgProjectId,
      configNameTaken: response.status === 200,
    });
  }

  /**
   * Ends a preview of a project whose Worker isn't there yet with the reason, before anything is made for it. A
   * read that fails otherwise decides nothing: the upload then says what Cloudflare does.
   */
  private async refuseUnpublishedPreview(job: Job, workerName: string): Promise<void> {
    if (job.kind !== 'preview') {
      return;
    }
    const status = await this.cloudflare(job, `/workers/services/${workerName}`)
      .then(async (response) => {
        await response.body?.cancel().catch(() => undefined);
        return response.status;
      })
      .catch(() => 0);
    const refusal = unpublishedPreviewRefusal(job.kind, status);
    if (refusal) {
      throw new StepFailure('deploy', refusal);
    }
  }

  /**
   * Runs CloudChef's `cf` from the publish folder, where nothing of the project is but its built Worker, with the
   * deploy proxy as Cloudflare's API: `cf` holds no token.
   */
  private async runCf(job: Job, stage: 'deploy' | 'migrations', args: string): Promise<void> {
    const env = {
      CLOUDFLARE_API_BASE_URL: `http://${DEPLOY_API_HOST}/client/v4`,
      // cf needs a token to run unattended; this builder puts the real one in place of this.
      CLOUDFLARE_API_TOKEN: 'cloudchef-deploy-proxy',
      // With the account named, cf never lists the accounts the token reaches.
      CLOUDFLARE_ACCOUNT_ID: this.env.CLOUDFLARE_ACCOUNT_ID,
      CF_SEND_TELEMETRY: 'false',
      WRANGLER_SEND_METRICS: 'false',
      DO_NOT_TRACK: '1',
      GIT_DIR: '/nonexistent',
      GIT_CEILING_DIRECTORIES: '/',
      CI: '1',
    };
    this.#requests = emptyRequestTally();
    this.#collaboratorRefusal = null;
    try {
      const output = await this.command(
        `cd ${PUBLISH_DIR} && ${CF} ${args}`,
        DEPLOY_TIMEOUT_MS,
        env,
        LOGGED_OUTPUT_BYTES,
      );
      this.appendLog(job, `${output.stdout}${output.stderr}`);
      this.appendLog(job, requestTallyLine(this.#requests));
    } catch (error) {
      this.appendLog(job, requestTallyLine(this.#requests));
      this.appendLog(job, failedCommandLog(error instanceof Error ? error : new Error(String(error))));
      throw new StepFailure(stage, this.#collaboratorRefusal ?? failureSentence(stage));
    }
  }

  private appendLog(job: Pick<Job, 'deploymentId'>, text: string): void {
    const before = this.log(job.deploymentId) ?? '';
    this.ctx.storage.sql.exec(
      `INSERT INTO builder_logs (deployment_id, log, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(deployment_id) DO UPDATE SET log = excluded.log, updated_at = excluded.updated_at`,
      job.deploymentId,
      `${before}${text}`.slice(-MAX_LOG_CHARACTERS),
      Date.now(),
    );
  }

  private openGate(job: Job, workerName: string): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO builder_gate (singleton, deployment_id, org_project_id, worker_name) VALUES (1, ?, ?, ?)
       ON CONFLICT(singleton) DO UPDATE SET deployment_id = excluded.deployment_id,
         org_project_id = excluded.org_project_id, worker_name = excluded.worker_name`,
      job.deploymentId,
      job.orgProjectId,
      workerName,
    );
  }

  private closeGate(): void {
    this.ctx.storage.sql.exec('DELETE FROM builder_gate');
    this.#deployToken = null;
  }

  private gate(): (JobRef & { workerName: string }) | null {
    const gate = first(
      this.ctx.storage.sql.exec<{
        deployment_id: string;
        org_project_id: string;
        worker_name: string;
        user_id: string | null;
        restricted: number | null;
        managed_isolation: number | null;
        allow_addons: number | null;
        max_asset_bytes: number | null;
      }>(
        `SELECT deployment_id, org_project_id, worker_name,
           (SELECT user_id FROM builder_jobs WHERE builder_jobs.deployment_id = builder_gate.deployment_id) AS user_id,
           (SELECT restricted FROM builder_jobs WHERE builder_jobs.deployment_id = builder_gate.deployment_id) AS restricted,
           (SELECT managed_isolation FROM builder_jobs WHERE builder_jobs.deployment_id = builder_gate.deployment_id) AS managed_isolation,
           (SELECT allow_addons FROM builder_jobs WHERE builder_jobs.deployment_id = builder_gate.deployment_id) AS allow_addons,
           (SELECT max_asset_bytes FROM builder_jobs WHERE builder_jobs.deployment_id = builder_gate.deployment_id) AS max_asset_bytes
         FROM builder_gate WHERE singleton = 1`,
      ),
    );
    return gate && gate.user_id
      ? {
          deploymentId: gate.deployment_id,
          orgProjectId: gate.org_project_id,
          userId: gate.user_id,
          workerName: gate.worker_name,
          // A gate whose job is gone is held to the stricter rule.
          restricted: gate.restricted !== 0,
          managedIsolation: gate.managed_isolation !== 0,
          allowAddons: gate.allow_addons !== 0,
          maxAssetBytes: gate.max_asset_bytes ?? null,
        }
      : null;
  }

  /**
   * One request of the deploy step's `cf` or Wrangler, sent on to Cloudflare with the account's token if it is one a
   * deploy of the gate's Worker may make; outside a deploy step, nothing. The token stays here.
   */
  async forwardDeployApi(request: Request, proxyKey: string): Promise<Response> {
    const started = Date.now();
    const response = this.isProxyKey(proxyKey)
      ? await this.decideDeployApi(request)
      : DEPLOY_REFUSED('No deploy is running.');
    const ms = Date.now() - started;
    const tally = this.#requests;
    tally.count += 1;
    tally.ms += ms;
    if (!tally.slowest || ms > tally.slowest.ms) {
      tally.slowest = { line: `${request.method} ${new URL(request.url).pathname} → ${response.status}`, ms };
    }
    return response;
  }

  /** A request of this builder's own, by its path below the account, held to what a deploy of the Worker may send. */
  private gated(path: string, init?: RequestInit): Promise<Response> {
    return this.decideDeployApi(
      new Request(`${CLOUDFLARE_API}/client/v4/accounts/${this.env.CLOUDFLARE_ACCOUNT_ID}${path}`, init),
    );
  }

  private async decideDeployApi(request: Request): Promise<Response> {
    const gate = this.gate();
    if (!gate) {
      return DEPLOY_REFUSED('No deploy is running.');
    }
    const url = new URL(request.url);
    const decision = deployApiDecision(
      { method: request.method, pathname: url.pathname },
      { accountId: this.env.CLOUDFLARE_ACCOUNT_ID, workerName: gate.workerName },
    );
    const job: JobRef = {
      deploymentId: gate.deploymentId,
      orgProjectId: gate.orgProjectId,
      userId: gate.userId,
      restricted: gate.restricted,
      managedIsolation: gate.managedIsolation,
      allowAddons: gate.allowAddons,
      maxAssetBytes: gate.maxAssetBytes,
    };
    const headers = new Headers(request.headers);
    for (const name of ['host', 'content-length', 'cf-connecting-ip', 'x-forwarded-for']) {
      headers.delete(name);
    }
    const upstream = `${CLOUDFLARE_API}${url.pathname}${url.search}`;
    switch (decision) {
      case 'refused':
        return DEPLOY_REFUSED('CloudChef does not let a deploy make this request.');
      // Bodies go on whole, with their length: Cloudflare's asset upload answers a streamed one with a 500.
      case 'as_sent':
        return fetch(
          upstream,
          withBody({ method: request.method, headers, redirect: 'manual' }, await wholeBody(request)),
        );
      case 'with_token': {
        const answer = await this.sendWithToken(job, upstream, request.method, headers, await wholeBody(request));
        if (!url.pathname.endsWith(`/workers/services/${gate.workerName}`)) {
          return answer;
        }
        return new Response(ownUploadsAsCf(await answer.text()), {
          status: answer.status,
          headers: { 'content-type': 'application/json' },
        });
      }
      case 'check_database': {
        const databaseId = url.pathname.split('/').at(-2) ?? '';
        const lookedUp = await this.lookupResources(job, { databases: [databaseId], namespaces: [] });
        if ('refusal' in lookedUp) {
          return DEPLOY_REFUSED(lookedUp.refusal);
        }
        if (job.managedIsolation || job.restricted) {
          const live = await this.liveSettings(job, gate.workerName);
          if (live === undefined) {
            return DEPLOY_REFUSED(LIVE_SETTINGS_UNREAD);
          }
          if (
            job.managedIsolation &&
            !isDatabaseAllowedForProject({
              databaseId,
              databaseName: lookedUp.databaseNames.get(databaseId) ?? null,
              projectId: gate.orgProjectId,
              liveSettings: live,
            })
          ) {
            return this.refuseCollaborator(
              job,
              'Managed hosting isolation refused this database operation: databases must belong to this project.',
            );
          }
          if (job.restricted && !boundDatabases(live).has(databaseId)) {
            return this.refuseCollaborator(
              job,
              `This version changes the database ${databaseId}, which the project doesn’t use yet. Its owner publishes a version that adds it.`,
            );
          }
        }
        const body = await request.arrayBuffer();
        return sentPastRefusals(
          () => this.sendWithToken(job, upstream, request.method, headers, body),
          (line) => this.appendLog(job, `[sending ${url.pathname}: ${line}]\n`),
        );
      }
      case 'check_new_resource': {
        if (!job.allowAddons) {
          return this.refuseCollaborator(job, STARTER_ADDONS_REFUSAL);
        }
        const text = await request.text();
        const named = parseJson(
          text,
          z.looseObject({
            name: z.optional(z.string()),
            title: z.optional(z.string()),
            queue_name: z.optional(z.string()),
          }),
        );
        const resourceName = named?.name ?? named?.title ?? named?.queue_name ?? '';
        if (!named || isCloudChefResourceName(resourceName)) {
          return DEPLOY_REFUSED('A project can’t make resources with CloudChef’s names.');
        }
        if (job.managedIsolation && !isProjectScopedResourceName(resourceName, gate.orgProjectId)) {
          return this.refuseCollaborator(
            job,
            'Managed hosting isolation refused creating an unscoped resource. Declare resources through ghostbuild.json or project-scoped names.',
          );
        }
        if (job.restricted) {
          const kind = url.pathname.endsWith('/d1/database')
            ? 'database'
            : url.pathname.endsWith('/r2/buckets')
              ? 'storage bucket'
              : url.pathname.endsWith('/queues')
                ? 'queue'
                : 'KV store';
          return this.refuseCollaborator(job, collaboratorRefusal([`a new ${kind}, ${resourceName || 'unnamed'},`]));
        }
        return this.sendWithToken(job, upstream, request.method, headers, text);
      }
      case 'check_queue_consumer': {
        if (!job.allowAddons) {
          return this.refuseCollaborator(job, STARTER_ADDONS_REFUSAL);
        }
        const text = await request.text();
        const consumer = parseJson(
          text,
          z.looseObject({ script: z.optional(z.string()), service: z.optional(z.string()) }),
        );
        const targetWorker = consumer?.script ?? consumer?.service;
        if (!consumer || targetWorker !== gate.workerName) {
          return DEPLOY_REFUSED('A project can only attach queue consumers to its own deployment.');
        }
        if (job.restricted) {
          return this.refuseCollaborator(job, collaboratorRefusal(['a queue consumer']));
        }
        const segments = url.pathname.split('/');
        const queueIndex = segments.indexOf('queues');
        const queueId = queueIndex >= 0 ? segments[queueIndex + 1] : undefined;
        if (!queueId) {
          return DEPLOY_REFUSED('CloudChef couldn’t identify the queue for this consumer.');
        }
        const queueName = await lookedUpField(
          'queue_name',
          () => this.cloudflare(job, `/queues/${queueId}`),
          (line) => this.appendLog(job, `[looking up /queues/${queueId}: ${line}]\n`),
        );
        if (queueName === undefined) {
          return DEPLOY_REFUSED('CloudChef couldn’t look up a queue the project consumes.');
        }
        if (isCloudChefResourceName(queueName)) {
          return DEPLOY_REFUSED('The project can’t consume CloudChef’s own queues.');
        }
        if (job.managedIsolation && !isProjectScopedResourceName(queueName, gate.orgProjectId)) {
          const live = await this.liveSettings(job, gate.workerName);
          const hasQueue = (live?.bindings ?? []).some(
            (binding) => binding.type === 'queue' && binding.queue_name?.toLowerCase() === queueName.toLowerCase(),
          );
          if (!hasQueue) {
            return this.refuseCollaborator(
              job,
              'Managed hosting isolation refused attaching a consumer to a queue not owned by this project.',
            );
          }
        }
        return this.sendWithToken(job, upstream, request.method, headers, text);
      }
      case 'check_workflow': {
        if (!job.allowAddons) {
          return this.refuseCollaborator(job, STARTER_ADDONS_REFUSAL);
        }
        const text = await request.text();
        const workflow = parseJson(text, z.looseObject({ script_name: z.optional(z.string()) }));
        if (!workflow || workflow.script_name !== gate.workerName) {
          return DEPLOY_REFUSED('A project can only register Workflows for its own deployment.');
        }
        const workflowName = url.pathname.split('/').at(-1) ?? '';
        if (job.managedIsolation || job.restricted) {
          const live = await this.liveSettings(job, gate.workerName);
          if (live === undefined) {
            return DEPLOY_REFUSED(LIVE_SETTINGS_UNREAD);
          }
          const hasWorkflow = (live?.bindings ?? []).some(
            (binding) =>
              binding.type === 'workflow' &&
              binding.workflow_name === workflowName &&
              (binding.script_name === undefined || binding.script_name === gate.workerName),
          );
          if (job.managedIsolation && !hasWorkflow && !isProjectScopedResourceName(workflowName, gate.orgProjectId)) {
            return this.refuseCollaborator(job, 'Managed hosting isolation refused registering an unscoped workflow.');
          }
          if (job.restricted && !hasWorkflow) {
            return this.refuseCollaborator(job, collaboratorRefusal([`the Workflow ${workflowName}`]));
          }
        }
        return this.sendWithToken(job, upstream, request.method, headers, text);
      }
      case 'check_bindings': {
        const checked = await this.checkedWorkerUpload(job, request, gate.workerName);
        if ('refusal' in checked) {
          return this.refuseCollaborator(job, checked.refusal);
        }
        if (job.maxAssetBytes !== null && url.pathname.endsWith('/assets-upload-session')) {
          for (const value of checked.settings) {
            const sizeRefusal = deployAssetsSizeCheck(value, job.maxAssetBytes);
            if (sizeRefusal) {
              return this.refuseCollaborator(job, sizeRefusal.refusal);
            }
          }
        }
        if (!job.allowAddons) {
          for (const value of checked.settings) {
            const addonRefusal = deployAddonsPolicyCheck(value);
            if (addonRefusal) {
              return this.refuseCollaborator(job, addonRefusal.refusal);
            }
          }
        }
        if (job.managedIsolation || job.restricted) {
          const live = await this.liveSettings(job, gate.workerName);
          if (live === undefined) {
            return DEPLOY_REFUSED(LIVE_SETTINGS_UNREAD);
          }
          if (job.managedIsolation) {
            for (const value of checked.settings) {
              const isolated = deployTenantIsolationCheck({
                settings: value,
                workerName: gate.workerName,
                projectId: gate.orgProjectId,
                liveSettings: live,
                databaseNames: checked.databaseNames,
                namespaceTitles: checked.namespaceTitles,
              });
              if (isolated) {
                return this.refuseCollaborator(job, isolated.refusal);
              }
            }
          }
          if (job.restricted) {
            const added = new Set(checked.settings.flatMap((value) => addedResources(value, live, gate.workerName)));
            if (added.size > 0) {
              return this.refuseCollaborator(job, collaboratorRefusal([...added]));
            }
          }
        }
        if (checked.body instanceof FormData) {
          // Sent again as form data, with a boundary of its own.
          headers.delete('content-type');
        }
        return this.sendWithToken(job, upstream, request.method, headers, checked.body);
      }
    }
  }

  /** A Worker upload's settings, checked against `deployBindingsCheck` and the resources it binds by id. */
  private async checkedWorkerUpload(
    job: JobRef,
    request: Request,
    workerName: string,
  ): Promise<
    | { refusal: string }
    | {
        body: BodyInit | null;
        settings: WorkerSettings[];
        databaseNames: Map<string, string>;
        namespaceTitles: Map<string, string>;
      }
  > {
    const unreadable = { refusal: 'CloudChef couldn’t read the deployment settings.' };
    const type = (request.headers.get('content-type') ?? '').toLowerCase();
    const settings: WorkerSettings[] = [];
    // What goes on is what was checked: the settings as parsed here, written out again.
    let body: BodyInit | null;
    if (type.startsWith('multipart/form-data')) {
      const form = await request.formData();
      for (const part of ['metadata', 'settings']) {
        const values = form.getAll(part);
        if (values.length > 1) {
          return unreadable;
        }
        const value = values[0];
        if (value !== undefined) {
          const parsed = parseJson(value instanceof File ? await value.text() : value, workerSettingsSchema);
          if (parsed === undefined) {
            return unreadable;
          }
          settings.push(parsed);
          // In the same form it came: a plain field, or a file part with its name and type.
          if (value instanceof File) {
            form.set(part, new File([JSON.stringify(parsed)], value.name, { type: value.type }));
          } else {
            form.set(part, JSON.stringify(parsed));
          }
        }
      }
      body = form;
    } else if (type.startsWith('application/json')) {
      const parsed = parseJson(await request.text(), workerSettingsSchema);
      if (parsed === undefined) {
        return unreadable;
      }
      settings.push(parsed);
      body = JSON.stringify(parsed);
    } else {
      // Anything else could carry settings this doesn't read: only an empty body goes on.
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength > 0) {
        return unreadable;
      }
      body = null;
    }
    const lookups: BindingLookups = { databases: [], namespaces: [] };
    for (const value of settings) {
      const checked = deployBindingsCheck(value, workerName);
      if ('refusal' in checked) {
        return checked;
      }
      lookups.databases.push(...checked.lookups.databases);
      lookups.namespaces.push(...checked.lookups.namespaces);
    }
    const lookedUp = await this.lookupResources(job, lookups);
    return 'refusal' in lookedUp
      ? lookedUp
      : { body, settings, databaseNames: lookedUp.databaseNames, namespaceTitles: lookedUp.namespaceTitles };
  }

  /** Looks up bound D1 database names and KV namespace titles by id, refusing CloudChef's own resources. */
  private async lookupResources(
    job: JobRef,
    lookups: BindingLookups,
  ): Promise<{ refusal: string } | { databaseNames: Map<string, string>; namespaceTitles: Map<string, string> }> {
    const databaseNames = new Map<string, string>();
    const namespaceTitles = new Map<string, string>();
    const checks = [
      ...lookups.databases.map((id) => ({
        id,
        kind: 'database' as const,
        path: `/d1/database/${id}`,
        field: 'name' as const,
      })),
      ...lookups.namespaces.map((id) => ({
        id,
        kind: 'namespace' as const,
        path: `/storage/kv/namespaces/${id}`,
        field: 'title' as const,
      })),
    ];
    for (const check of checks) {
      if (!/^\/[a-z0-9/-]+$/i.test(check.path)) {
        return { refusal: 'CloudChef couldn’t look up a resource the project uses.' };
      }
      const name = await lookedUpField(
        check.field,
        () => this.cloudflare(job, check.path),
        (line) => this.appendLog(job, `[looking up ${check.path}: ${line}]\n`),
      );
      if (name === undefined) {
        return { refusal: 'CloudChef couldn’t look up a resource the project uses.' };
      }
      if (isCloudChefResourceName(name)) {
        return { refusal: 'This project can’t use CloudChef’s own databases or storage.' };
      }
      if (check.kind === 'database') {
        databaseNames.set(check.id, name);
      } else {
        namespaceTitles.set(check.id, name);
      }
    }
    return { databaseNames, namespaceTitles };
  }

  /**
   * What the project's Worker uses now, as Cloudflare has its settings: what a collaborator's publish may use. Null
   * for a Worker that isn't there yet (a project never published), undefined when it couldn't be read.
   */
  private async liveSettings(job: JobRef, workerName: string): Promise<WorkerSettings | null | undefined> {
    try {
      const response = await this.cloudflare(job, `/workers/scripts/${workerName}/settings`);
      if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      const parsed = z.object({ result: workerSettingsSchema }).safeParse(await response.json().catch(() => null));
      return response.ok && parsed.success ? parsed.data.result : undefined;
    } catch {
      return undefined;
    }
  }

  /** Refuses a request of a collaborator's publish that would add something, and keeps why for how the publish ended. */
  private refuseCollaborator(job: JobRef, message: string): Response {
    this.#collaboratorRefusal = message;
    this.appendLog(job, `\n${message}\n`);
    return DEPLOY_REFUSED(message);
  }

  /**
   * A request of this builder's own to the account's API, by its path below the account: a read unless `init` says
   * otherwise, with the deploy's token unless it carries another.
   */
  private async cloudflare(job: JobRef, path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (!headers.has('authorization')) {
      headers.set('authorization', `Bearer ${await this.deployToken(job)}`);
    }
    return fetch(`${CLOUDFLARE_API}/client/v4/accounts/${this.env.CLOUDFLARE_ACCOUNT_ID}${path}`, {
      ...init,
      headers,
    });
  }

  private async sendWithToken(
    job: JobRef,
    upstream: string,
    method: string,
    headers: Headers,
    body: BodyInit | null,
  ): Promise<Response> {
    let token: string;
    try {
      token = await this.deployToken(job);
    } catch {
      return DEPLOY_REFUSED('This deploy may not publish any more.');
    }
    headers.set('authorization', `Bearer ${token}`);
    return fetch(upstream, withBody({ method, headers, redirect: 'manual' }, body));
  }

  /** The account's token for the running deploy step, which the control plane gives only while it runs. */
  private async deployToken(job: JobRef): Promise<string> {
    const cached = this.#deployToken;
    if (cached?.deploymentId === job.deploymentId && Date.now() - cached.at < TOKEN_REUSE_MS) {
      return cached.token;
    }
    const asked: Parameters<typeof projectDeploymentCredential>[2] = {
      orgProjectId: job.orgProjectId,
      deploymentId: job.deploymentId,
    };
    if (job.restricted) {
      // Saying so is what the control plane gives a collaborator's publish the token for.
      asked.restricted = true;
    }
    const token = await projectDeploymentCredential(this.env, this.identityFor(job.userId), asked);
    this.#deployToken = { deploymentId: job.deploymentId, token, at: Date.now() };
    return token;
  }

  /** The repository the running job's source proxy reads. */
  sourceRepository(proxyKey: string): { repo: string } | null {
    if (!this.isProxyKey(proxyKey)) {
      return null;
    }
    const row = first(
      this.ctx.storage.sql.exec<{ repo: string }>(
        "SELECT repo FROM builder_jobs WHERE status = 'running' AND step = 'prepare' LIMIT 1",
      ),
    );
    return row ?? null;
  }

  private isProxyKey(proxyKey: string): boolean {
    const stored = first(
      this.ctx.storage.sql.exec<{ key: string }>('SELECT key FROM builder_proxy_key WHERE singleton = 1'),
    );
    return stored?.key === proxyKey;
  }

  private identityFor(userId: string) {
    const identity = accountRuntimeConnectionIdentity(this.env, userId);
    if (!identity) {
      throw new Error('This account runtime is not connected to CloudChef.');
    }
    return identity;
  }
}

/** The Worker a managed project publishes to: the one it has, or the one named after it. */
function defaultWorkerName(job: Job): string {
  return job.recordedWorker ?? managedWorkerName(job.slug, job.orgProjectId);
}

function toJob(row: JobRow): Job {
  const plan = row.plan ? parseJson(row.plan, planSchema) : undefined;
  return {
    deploymentId: row.deployment_id,
    orgProjectId: row.org_project_id,
    userId: row.user_id,
    repo: row.repo,
    branch: row.branch,
    commit: row.commit_sha,
    kind: row.kind,
    recordedWorker: row.recorded_worker,
    step: row.step,
    restarts: row.restarts,
    waits: row.waits,
    plan: plan ? { ...plan, mode: plan.mode ?? 'cloudflare' } : null,
    workerName: row.worker_name,
    nameTaken: row.name_taken === 1,
    deployConfig: row.deploy_config,
    migrated: row.migrated,
    slug: row.project_slug,
    restricted: row.restricted === 1,
    managedIsolation: row.managed_isolation !== 0,
    allowAddons: row.allow_addons !== 0,
    maxAssetBytes: row.max_asset_bytes ?? null,
    appBaseDomain: row.app_base_domain ?? null,
    isPublic: row.is_public === 1,
    depsKey: row.deps_key ?? null,
  };
}

/** Polls a freshly attached custom domain briefly so edge DNS + TLS is live before reporting succeeded. */
async function waitForManagedDomainReady(hostname: string): Promise<void> {
  const url = `https://${hostname}/`;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: 'HEAD',
        redirect: 'manual',
        signal: AbortSignal.timeout(4_000),
      });
      await response.body?.cancel().catch(() => undefined);
      if (response.status < 500) {
        return;
      }
    } catch {
      // Edge TLS cert or DNS still propagating; retry shortly.
    }
    if (attempt < 5) {
      await new Promise((resolve) => setTimeout(resolve, 2_500));
    }
  }
}

/** Reads the D1 database id bound under `bindingName` in a live Worker's settings, if present. */
function boundDatabaseIdForBinding(settings: WorkerSettings | null, bindingName: string): string | undefined {
  for (const binding of settings?.bindings ?? []) {
    if (binding.type === 'd1' && binding.name === bindingName) {
      return binding.id ?? binding.database_id;
    }
  }
  return undefined;
}

type RequestTally = { count: number; ms: number; slowest: { line: string; ms: number } | null };

function emptyRequestTally(): RequestTally {
  return { count: 0, ms: 0, slowest: null };
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** How many requests `cf` or Wrangler sent Cloudflare through the deploy proxy, how long they took, the slowest. */
function requestTallyLine(tally: RequestTally): string {
  const slowest = tally.slowest ? `, slowest ${tally.slowest.line} in ${seconds(tally.slowest.ms)}` : '';
  return `\n[${tally.count} hosting requests, ${seconds(tally.ms)} in all${slowest}]\n`;
}

/** A request's body read in full, or null for none. */
async function wholeBody(request: Request): Promise<ArrayBuffer | null> {
  return request.body ? request.arrayBuffer() : null;
}

function withBody(init: RequestInit, body: BodyInit | null): RequestInit {
  if (body !== null) {
    init.body = body;
  }
  return init;
}

/** A file only the job's own container has, marking that its earlier steps ran there. */
function jobMarker(job: Job): string {
  return `/opt/cloudchef/job-${job.deploymentId}`;
}

/** A preview alias Cloudflare accepts: the branch's words, lowercase, short enough for a hostname. */
function previewAlias(branch: string): string {
  return (
    branch
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'preview'
  );
}

type BuilderProxyProps = { builderId: string; proxyKey: string };
type BuilderProxy = (options: { props: BuilderProxyProps }) => Fetcher;

type BuilderExports = { BuilderSourceProxy: BuilderProxy; DeployApiProxy: BuilderProxy };

function builderExports(exports: Cloudflare.Exports): BuilderExports {
  if (!('BuilderSourceProxy' in exports) || !('DeployApiProxy' in exports)) {
    throw new Error('The workspace runtime is missing its BuilderSourceProxy or DeployApiProxy export.');
  }
  // SAFETY: the platform types loopback exports as `unknown`; these are the BuilderSourceProxy and DeployApiProxy
  // WorkerEntrypoint bindings, callable as `Proxy({ props })` to mint a Fetcher.
  return {
    BuilderSourceProxy: exports.BuilderSourceProxy as BuilderProxy,
    DeployApiProxy: exports.DeployApiProxy as BuilderProxy,
  };
}

function failureSentence(stage: string): string {
  switch (stage) {
    case 'install':
      return "Installing the project's packages failed.";
    case 'build':
      return "The project's build failed.";
    case 'migrations':
      return "Applying the project's database migrations failed, so the new version isn't live.";
    default:
      return 'Publishing failed.';
  }
}

/** Git for the build container: read-only, the running job's repository only, with a token the container never sees. */
export class BuilderSourceProxy extends WorkerEntrypoint<BuilderEnv, BuilderProxyProps> {
  override fetch(request: Request): Promise<Response> {
    const namespace = this.env.PROJECT_BUILDER;
    const builder = namespace.get(namespace.idFromString(this.ctx.props.builderId));
    const repositories = new ProjectRepositories(this.env.ARTIFACTS);
    return handleGitProxyRequest(request, {
      repository: async () => {
        const source = await builder.sourceRepository(this.ctx.props.proxyKey);
        return source ? { repo: source.repo, orgProjectId: null, base: { branch: 'main', commit: null } } : null;
      },
      author: async () => ({ name: 'CloudChef', email: 'builds@cloudchef.build' }),
      refusal: async (_target, write) => (write ? 'Building reads the project; it never changes it.' : null),
      access: (repo, scope) => repositories.gitAccess(repo, scope),
      revoke: (repo, tokenId) => repositories.revokeToken(repo, tokenId),
      // Never asked: a push is refused above.
      isAncestor: async () => false,
      secretFilesPushed: async () => [],
      mainHead: async () => null,
      // A namespace no workspace has: the build sees branches and tags only.
      workspaceRefs: workspaceRefsPrefix(this.ctx.props.builderId),
      recordPush: async () => undefined,
      recordBase: async () => undefined,
      recordMainFetched: async () => undefined,
      fetch: (input, init) => fetch(input, init),
      waitUntil: (promise) => this.ctx.waitUntil(promise),
    });
  }
}

/** Cloudflare's API for the build container's deploy step: every request goes to the builder, which decides. */
export class DeployApiProxy extends WorkerEntrypoint<BuilderEnv, BuilderProxyProps> {
  override fetch(request: Request): Promise<Response> {
    const namespace = this.env.PROJECT_BUILDER;
    return namespace
      .get(namespace.idFromString(this.ctx.props.builderId))
      .forwardDeployApi(request, this.ctx.props.proxyKey);
  }
}
