import * as z from 'zod/mini';
import { readJsonBodyWithLimit } from '~/lib/bounded-body';
import type { RuntimeConnectionIdentity } from './cloudflare-api-runtime-identity';
import { importedProjectRepo } from './project-repo-name';
import type { ProjectRepositories, RepositoryAuthor } from './project-repository';
import { postRuntimeRoute } from './account-runtime-client';

/**
 * A workspace runtime's side of working on a project the control plane keeps (a team's, or one imported
 * into a person's own account): the control plane says who may work on it and where its repository is, and
 * reports its builds and site. The repository itself is this account's Artifacts, which
 * the runtime reads and writes directly (`project-repository.ts`).
 */
const OPEN_TIMEOUT_MS = 60_000;
const STATUS_TIMEOUT_MS = 30_000;
const MAX_JSON_RESPONSE_BYTES = 64 * 1024;

type RuntimeEnv = {
  CLOUDCHEF_CONTROL_PLANE_ENDPOINT: string;
  CONTROL_PLANE_SECRET: string;
};
type Identity = Pick<RuntimeConnectionIdentity, 'userId' | 'connectionId' | 'connectionGeneration' | 'runtimeKind'>;

const importSourceSchema = z.object({
  url: z.url(),
  branch: z.string().check(z.minLength(1), z.maxLength(256)),
  /** An `Authorization` header value for git over HTTPS (read-only, short-lived); none for a public repository. */
  authorization: z.optional(z.nullable(z.string().check(z.minLength(1), z.maxLength(4096)))),
});

const memberSchema = z.object({
  name: z.string().check(z.minLength(1), z.maxLength(256)),
  email: z.string().check(z.minLength(3), z.maxLength(320)),
});

const openedProjectSchema = z.object({
  orgProjectId: z.string().check(z.minLength(1)),
  name: z.string().check(z.minLength(1), z.maxLength(256)),
  /** The project's Artifacts repository; null until its first open imports it. */
  repo: z.nullable(z.string().check(z.minLength(1), z.maxLength(256))),
  defaultBranch: z.string().check(z.minLength(1), z.maxLength(256)),
  role: z.enum(['view', 'edit']),
  importSource: z.optional(importSourceSchema),
  /** Who is asking, for the commits made in their name and their branch. */
  member: z.catch(z.optional(z.nullable(memberSchema)), null),
  /** What it was made from: 'chat' for an app made in a chat, which the chat names. */
  createdFrom: z.catch(z.optional(z.nullable(z.string())), null),
  /**
   * Set when the person was added to someone else's project (they neither made it nor run its account): whose it is.
   * What they publish is held to what the project already has there.
   */
  addedTo: z.catch(z.optional(z.nullable(z.string().check(z.maxLength(256)))), null),
});
type OpenedProject = z.infer<typeof openedProjectSchema>;

const registeredImportSchema = z.object({
  projectId: z.string().check(z.minLength(1)),
  importSource: importSourceSchema,
});

const refusalSchema = z.object({ error: z.string(), code: z.optional(z.string()) });

/**
 * Thrown when the control plane refuses what was asked, in words for the person: a 4xx, or an answer naming
 * why (an import GitHub refused). Trying again unchanged gets the same answer, unlike an outage.
 */
export class ProjectRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectRefusalError';
  }
}

/** Thrown when the control plane can't answer just now, with its words for the person: trying again may work. */
export class ProjectUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectUnavailableError';
  }
}

/** Thrown when the control plane refuses a project: no access (403), or no such project (404). */
export class ProjectAccessError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ProjectAccessError';
  }
}

/**
 * The project as this person may use it: its name, repository, and their role. While it isn't imported
 * yet, the source to import it from comes with it.
 */
export async function openProject(
  env: RuntimeEnv,
  identity: Identity,
  orgProjectId: string,
  options: { readOnly?: true } = {},
): Promise<OpenedProject> {
  const payload = options.readOnly ? { orgProjectId, readOnly: true as const } : { orgProjectId };
  const response = await postRuntimeRoute(env, identity, 'runtime-projects/open', payload, OPEN_TIMEOUT_MS);
  // 401: the person was removed from the team or paused, which stops their runtime's every call.
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    throw new ProjectAccessError(
      await failureMessage(response, 'You no longer have access to this project.'),
      response.status,
    );
  }
  return readAnswer(response, openedProjectSchema, 'CloudChef could not open the project.');
}

const deletableSchema = z.object({ repo: z.nullable(z.string()) });

/**
 * The repository of a project this runtime's person may delete (its owner, or one of its team's admins), for the
 * runtime to delete; null when it never had one. Throws `ProjectAccessError` when they may not.
 */
export async function deletableProjectRepository(
  env: RuntimeEnv,
  identity: Identity,
  orgProjectId: string,
): Promise<string | null> {
  const response = await postRuntimeRoute(env, identity, 'runtime-projects/deletable', { orgProjectId });
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    throw new ProjectAccessError(
      await failureMessage(response, 'Only the project’s owner, or an admin of its Cloudflare account, can delete it.'),
      response.status,
    );
  }
  return (await readAnswer(response, deletableSchema, 'CloudChef could not check the project.')).repo;
}

const mainRewriteSchema = z.object({ repo: z.string().check(z.minLength(1)) });

/** Said when someone who doesn't run the project asks to replace its main. */
export const MAIN_REWRITE_OWNER_ONLY =
  'Only the project’s owner, or an admin of its Cloudflare account, can rewrite its main.';

/**
 * The repository of a project whose main this runtime's person may replace (its owner, or one of its team's admins),
 * and who publishes it. Throws `ProjectAccessError` when they may not.
 */
export async function mainRewriteTarget(
  env: RuntimeEnv,
  identity: Identity,
  orgProjectId: string,
): Promise<z.infer<typeof mainRewriteSchema>> {
  const response = await postRuntimeRoute(env, identity, 'runtime-projects/main-rewrite', { orgProjectId });
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    throw new ProjectAccessError(await failureMessage(response, MAIN_REWRITE_OWNER_ONLY), response.status);
  }
  return readAnswer(response, mainRewriteSchema, 'CloudChef could not check the project.');
}

/** Records that this runtime's person replaced the project's main with `branch`, from `oldCommit` to `newCommit`. */
export async function reportMainRewritten(
  env: RuntimeEnv,
  identity: Identity,
  body: { orgProjectId: string; branch: string; oldCommit: string; newCommit: string },
): Promise<void> {
  const response = await postRuntimeRoute(env, identity, 'runtime-projects/main-rewritten', body);
  if (!response.ok) {
    throw await failure(response, 'CloudChef could not record that main was rewritten.');
  }
  await response.body?.cancel().catch(() => undefined);
}

/**
 * Records that this runtime's person pushed the project's main from `oldCommit` (null for its first push) to
 * `newCommit`, so the team can see who published.
 */
export async function reportMainPushed(
  env: RuntimeEnv,
  identity: Identity,
  body: { orgProjectId: string; oldCommit: string | null; newCommit: string },
): Promise<void> {
  const response = await postRuntimeRoute(env, identity, 'runtime-projects/main-pushed', body);
  if (!response.ok) {
    throw await failure(response, 'CloudChef could not record who pushed main.');
  }
  await response.body?.cancel().catch(() => undefined);
}

const accessMemberSchema = z.object({ member: z.catch(z.optional(z.nullable(memberSchema)), null) });

/**
 * Who this runtime's person is, as their commits name them: what the control plane's access answer
 * says, or null when it says nothing (or can't be reached), which a commit then names by user id.
 */
async function readMemberIdentity(
  env: RuntimeEnv,
  identity: Identity,
): Promise<{ name: string; email: string } | null> {
  try {
    const response = await postRuntimeRoute(env, identity, 'runtime-projects/member');
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const parsed = accessMemberSchema.safeParse(
      await readJsonBodyWithLimit(response, MAX_JSON_RESPONSE_BYTES, 'Workspace access response'),
    );
    return parsed.success ? (parsed.data.member ?? null) : null;
  } catch {
    return null;
  }
}

/** Who commits made in a runtime are by for `identity`: the person as the control plane names them, else by user id. */
export async function commitAuthorFor(env: RuntimeEnv, identity: Identity): Promise<RepositoryAuthor> {
  const member = await readMemberIdentity(env, identity);
  return member ?? { name: 'CloudChef member', email: `${identity.userId}@users.noreply.cloudchef.build` };
}

/** Records that the project's repository now exists (idempotent); refused if another one is recorded. */
async function reportProjectImported(
  env: RuntimeEnv,
  identity: Identity,
  body: { orgProjectId: string; repo: string; commit: string },
): Promise<void> {
  const response = await postRuntimeRoute(env, identity, 'runtime-projects/imported', body, OPEN_TIMEOUT_MS);
  if (!response.ok) {
    throw await failure(response, 'CloudChef could not record the imported project.');
  }
  await response.body?.cancel().catch(() => undefined);
}

/** Takes back an import this person just registered whose code can never be copied; best effort. */
export async function abandonProjectImport(
  env: RuntimeEnv,
  identity: Identity,
  orgProjectId: string,
): Promise<boolean> {
  try {
    const response = await postRuntimeRoute(env, identity, 'runtime-projects/abandon-import', { orgProjectId });
    const parsed = z
      .object({ removed: z.boolean() })
      .safeParse(await readJsonBodyWithLimit(response, MAX_JSON_RESPONSE_BYTES, 'Import abandonment response'));
    return response.ok && parsed.success && parsed.data.removed;
  } catch {
    return false;
  }
}

/** Asks the control plane to keep a repository from elsewhere as one of this person's projects. */
export async function registerProjectImport(
  env: RuntimeEnv,
  identity: Identity,
  body: { url: string; name: string },
): Promise<z.infer<typeof registeredImportSchema>> {
  const response = await postRuntimeRoute(env, identity, 'runtime-projects/register-import', body, OPEN_TIMEOUT_MS);
  return readAnswer(response, registeredImportSchema, 'CloudChef could not import that repository.');
}

/**
 * Asks the control plane to keep an uploaded project, whose code this runtime has already written to
 * `repo` (`t-<orgProjectId>`), as one of this person's projects (or their team's).
 */
export async function registerUploadedProject(
  env: RuntimeEnv,
  identity: Identity,
  body: { orgProjectId: string; name: string; repo: string; copiedFrom?: string; pushed?: true },
): Promise<void> {
  const response = await postRuntimeRoute(env, identity, 'runtime-projects/register-upload', body, OPEN_TIMEOUT_MS);
  await readAnswer(response, z.object({ projectId: z.string() }), 'CloudChef could not add the project.');
}

/**
 * The project's repository, imported first when the control plane says it has none yet: its source's
 * branch becomes main of `t-<project id>`, which the control plane then records. Another member's import
 * meanwhile is reused (the import is idempotent, and so is the record).
 */
export async function ensureProjectRepository(
  env: RuntimeEnv,
  identity: Identity,
  repositories: Pick<ProjectRepositories, 'importFromUrl'>,
  project: Pick<OpenedProject, 'orgProjectId' | 'repo' | 'importSource'>,
): Promise<string> {
  if (project.repo) {
    return project.repo;
  }
  if (!project.importSource) {
    throw new ProjectRefusalError(
      "This project's code isn't in CloudChef yet, and there is nothing to import it from.",
    );
  }
  const repo = importedProjectRepo(project.orgProjectId);
  const { commit } = await repositories.importFromUrl({
    url: project.importSource.url,
    authorization: project.importSource.authorization ?? null,
    branch: project.importSource.branch,
    repo,
  });
  await reportProjectImported(env, identity, { orgProjectId: project.orgProjectId, repo, commit });
  return repo;
}

async function readAnswer<T>(response: Response, schema: z.ZodMiniType<T>, fallback: string): Promise<T> {
  if (!response.ok) {
    throw await failure(response, fallback);
  }
  return schema.parse(await readJsonBodyWithLimit(response, MAX_JSON_RESPONSE_BYTES, 'Project response'));
}

async function failureMessage(response: Response, fallback: string): Promise<string> {
  const parsed = refusalSchema.safeParse(await response.json().catch(() => null));
  return parsed.success ? parsed.data.error : fallback;
}

/**
 * A refused answer as a refusal; a server error that says what passed (GitHub unreachable) as unavailable, with its
 * words; one with nothing to say as a plain outage, worth retrying.
 */
async function failure(response: Response, fallback: string): Promise<Error> {
  const parsed = refusalSchema.safeParse(await response.json().catch(() => null));
  // The control plane crashing (`internal`) is an outage like no answer at all, however it is worded.
  if (!parsed.success || parsed.data.code === 'internal') {
    return new Error(fallback);
  }
  if (response.status < 500 || parsed.data.code !== undefined) {
    return new ProjectRefusalError(parsed.data.error);
  }
  // Words of its own (GitHub can't be reached) are said to the person.
  return new ProjectUnavailableError(parsed.data.error);
}

/** A build and deploy of one commit, as the control plane hands it to this runtime. */
const claimedDeploymentSchema = z.object({
  deploymentId: z.uuid(),
  claimed: z.boolean(),
  kind: z.enum(['production', 'preview']),
  state: z.string(),
  attempt: z.int().check(z.positive()),
  /** A collaborator's publish: it may use what the project's Worker already uses, and add nothing. */
  restricted: z.optional(z.boolean()),
  /** Enforce strict per-project multi-tenant isolation on shared platform hosting. */
  managedIsolation: z.optional(z.boolean()),
  /** Whether the project owner's hosting plan permits stateful add-ons (database, storage, KV). */
  allowAddons: z.optional(z.boolean()),
  /** Optional published asset byte cap (e.g. 50 MB on the free trial tier). */
  maxAssetBytes: z.optional(z.nullable(z.int().check(z.positive()))),
  /** Optional custom wildcard base domain configured for live hosted apps. */
  appBaseDomain: z.optional(z.nullable(z.string())),
  /** Public projects fail closed if the pre-deploy safety scan detects committed secrets or `.env` files. */
  isPublic: z.optional(z.boolean()),
  repo: z.string().check(z.minLength(1)),
  workerName: z.nullable(z.string()),
  /** The project's name in addresses, which a CloudChef app's Worker is named after. */
  slug: z.nullable(z.string()),
});
type ClaimedDeployment = z.infer<typeof claimedDeploymentSchema>;

/** Claims building and deploying `commit` of `branch` of a project CloudChef deploys: once per commit. */
export async function claimProjectDeployment(
  env: RuntimeEnv,
  identity: Identity,
  body: {
    orgProjectId: string;
    branch: string;
    commit: string;
    headReadAt?: number;
    pushedBy?: string;
    asCollaborator?: true;
  },
): Promise<ClaimedDeployment> {
  const response = await postRuntimeRoute(env, identity, 'runtime-projects/deployments/claim', body, STATUS_TIMEOUT_MS);
  return readAnswer(response, claimedDeploymentSchema, 'CloudChef could not start the deploy.');
}

const retriedDeploymentSchema = z.object({
  deploymentId: z.uuid(),
  kind: z.enum(['production', 'preview']),
  branch: z.string().check(z.minLength(1)),
  commit: z.string().check(z.regex(/^[0-9a-f]{40}$/)),
  attempt: z.int().check(z.positive()),
});

/** Starts a failed deploy again, as a new attempt of the same commit. */
export async function retryProjectDeployment(
  env: RuntimeEnv,
  identity: Identity,
  body: { orgProjectId: string; deploymentId: string; toWantedWorker?: true },
): Promise<z.infer<typeof retriedDeploymentSchema>> {
  const response = await postRuntimeRoute(env, identity, 'runtime-projects/deployments/retry', body, STATUS_TIMEOUT_MS);
  return readAnswer(response, retriedDeploymentSchema, 'CloudChef could not start the deploy again.');
}

/**
 * What a report did: recorded; superseded by a newer commit (stop); refused (not this runtime's); busy (another
 * deploy of the project still runs: try the move to deploying again shortly); or worker_taken (another project
 * publishes to that Worker, and the deploy was recorded as failed).
 */
export type DeploymentReportOutcome = 'recorded' | 'superseded' | 'refused' | 'busy' | 'worker_taken';

export async function reportProjectDeployment(
  env: RuntimeEnv,
  identity: Identity,
  body: {
    orgProjectId: string;
    deploymentId: string;
    state: 'building' | 'deploying' | 'succeeded' | 'failed' | 'not_deployable';
    failureStage?: 'config' | 'install' | 'build' | 'migrations' | 'deploy' | 'interrupted';
    reason?: string;
    url?: string;
    workerName?: string;
    wantedWorkerName?: string;
    step?: 'preparing' | 'installing' | 'building' | 'migrating' | 'publishing';
  },
): Promise<DeploymentReport> {
  const response = await postRuntimeRoute(
    env,
    identity,
    'runtime-projects/deployments/report',
    body,
    STATUS_TIMEOUT_MS,
  );
  return readAnswer(response, deploymentReportSchema, 'CloudChef could not record the deploy.');
}

const deploymentReportSchema = z.object({
  outcome: z.enum(['recorded', 'superseded', 'refused', 'busy', 'worker_taken']),
  /** The Worker the project deploys as now, once one is held. */
  workerName: z.nullable(z.string()),
});

/** What a report did, and the Worker the project deploys as now. */
type DeploymentReport = z.infer<typeof deploymentReportSchema>;

/** The account's authorization, for the deploy step of a deployment this runtime is deploying, and only then. */
export async function projectDeploymentCredential(
  env: RuntimeEnv,
  identity: Identity,
  body: { orgProjectId: string; deploymentId: string; forceRefresh?: boolean; restricted?: true },
): Promise<string> {
  const response = await postRuntimeRoute(
    env,
    identity,
    'runtime-projects/deployments/credential',
    body,
    STATUS_TIMEOUT_MS,
  );
  return (
    await readAnswer(
      response,
      z.object({ accessToken: z.string().check(z.minLength(1)) }),
      'CloudChef could not authorize the deploy.',
    )
  ).accessToken;
}
