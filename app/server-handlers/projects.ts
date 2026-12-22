import * as z from 'zod/mini';
import { GITHUB_UNREACHABLE, IMPORT_DIALOG_ACCESS_FIX } from '~/lib/github-return-messages';
import type { GitHubApp } from '~/lib/.server/github/github-app';
import { gitHubRepositoryFromUrl, publicRepositoryDefaultBranch } from '~/lib/.server/github/public-repository';
import { foldPublishes, type PublishOutcome, type PublishState } from '~/lib/.server/cloudflare/publish-states';
import { publicOrigin } from '~/lib/.server/public-origin';
import { readJsonRequest } from '~/lib/.server/request-guards';
import { getAuthSession } from '~/lib/.server/auth';
import {
  assertCanCreateProject,
  ensureFreeTrialStarted,
  ensureManagedUserSpace,
  fetchAccountRuntime,
  findDefaultPlatformBackend,
} from '~/lib/.server/hosting';
import { captureProjectCover, coverUrlFor, uploadProjectCover } from '~/lib/.server/showcase/cover-media';
import {
  findAccessibleProject,
  findReadableProject,
  importProject,
  latestMainChanges,
  listAccessibleProjects,
  listMainChanges,
  requireManagedProject,
  setProjectDescription,
  setProjectPinned,
  type Project,
  type ProjectScope,
} from '~/lib/cloudflare/data/org-projects.server';
import { captionProblem } from '~/lib/cloudflare/data/posts.server';
import { openThreadsOfProjects } from '~/lib/cloudflare/data/post-threads.server';
import { DESCRIPTION_MAX } from '~/lib/showcase';
import { listProjectPeople } from '~/lib/cloudflare/data/project-shares.server';
import { installedRepositories } from './github-projects';
import { accountRuntimeFor, readerRuntime } from './command-line';
import { signedIn } from './signed-in';
import { latestDeployments, latestProductionDeployments } from '~/lib/cloudflare/data/project-deployments.server';

const NO_STORE = { 'Cache-Control': 'private, no-store' } as const;

/**
 * Projects kept in Cloudflare Artifacts: a person's own and those shared with them. GitHub is only where one may be
 * imported from: a public repository by its address, a private one through CloudChef's GitHub App.
 */
/** The projects this person may view or edit in the account they are working in now, with their role. */
export function listMyProjectsAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const projects = session.context
      ? await listAccessibleProjects(env.DB, session.context.connectionId, session.user.id)
      : [];
    const projectIds = projects.map((project) => project.id);
    // What the home list says of each project: latest main ship, last change, people on it, and open comment threads.
    const [deployments, changes, people, openThreads] = await Promise.all([
      latestProductionDeployments(env.DB, projectIds),
      latestMainChanges(env.DB, projectIds),
      listProjectPeople(env.DB, projectIds),
      openThreadsOfProjects(env.DB, projectIds),
    ]);
    return Response.json(
      {
        projects: projects.map(
          ({
            id,
            name,
            description,
            repo,
            role,
            importSource,
            siteUrl,
            siteFrameable,
            coverKey,
            pinned,
            likeCount,
            createdAt,
            ...rest
          }) => {
            const deployment = deployments.get(id);
            const change = changes.get(id);
            return {
              id,
              name,
              description,
              repo,
              role,
              fullName: rest.fullName,
              visibility: rest.visibility,
              // Whoever runs the space may change who can see it.
              canManage: session.context?.role === 'admin',
              people: people.get(id) ?? [],
              importRepoFullName: importSource?.fullName ?? null,
              // When it was added, as a person's own project is dated by when it was made.
              createdAt: new Date(createdAt).toISOString(),
              siteUrl,
              siteFrameable,
              coverUrl: coverUrlFor(coverKey),
              pinned,
              likeCount,
              openThreadCount: openThreads[id] ?? 0,
              lastChange: change ? { by: change.by, at: new Date(change.at).toISOString() } : null,
              deployment: deployment
                ? {
                    id: deployment.id,
                    state: deployment.state,
                    failureStage: deployment.failureStage,
                    reason: deployment.reason,
                    workerName: deployment.workerName,
                    wantedWorkerName: deployment.wantedWorkerName,
                    step: deployment.step,
                    stepStartedAt: deployment.stepStartedAt,
                    updatedAt: deployment.updatedAt,
                  }
                : null,
            };
          },
        ),
      },
      { headers: NO_STORE },
    );
  });
}

/** What an import names: a repository by its address, and optionally the project's name. */
type GitHubImportRequest = { url: string; name?: string };

/**
 * Registers a GitHub repository as a project of `scope`, by its address: a public one, or failing that one
 * CloudChef's GitHub App reaches. It becomes a project at once; its code comes into Artifacts when the runtime
 * asking imports it.
 */
export async function registerGitHubImport(
  env: Env,
  args: {
    scope: ProjectScope;
    actorId: string;
    request: GitHubImportRequest;
    app: GitHubApp | null;
    /** How github.com is asked whether a repository is public. */
    gitRequest?: typeof fetch;
  },
): Promise<{ projectId: string } | Response> {
  const { scope, request } = args;
  const fullName = gitHubRepositoryFromUrl(request.url);
  if (!fullName) {
    return Response.json({ error: 'Paste the address of a repository on github.com.' }, { status: 400 });
  }
  let branch: string | null;
  try {
    branch = await publicRepositoryDefaultBranch(fullName, args.gitRequest ?? fetch);
  } catch {
    // github.com not answering says nothing about whether the repository is public: try again later.
    return Response.json({ error: GITHUB_UNREACHABLE }, { status: 503 });
  }
  let source: NonNullable<Project['importSource']>;
  if (branch) {
    source = { repoId: null, fullName, branch };
  } else {
    // A private repository by its address: one the App reaches, whatever case GitHub's name is given in.
    const installed = args.app ? await installedRepositories(env.DB, scope, args.app) : null;
    // GitHub failing to list them (an outage, a rate limit) is said as such; only "not connected" (409) isn't.
    if (installed instanceof Response && installed.status !== 409) {
      return installed;
    }
    const listed = installed instanceof Response ? null : installed;
    const repository = listed?.repositories.find(
      (candidate) => candidate.full_name.toLowerCase() === fullName.toLowerCase(),
    );
    if (!repository) {
      // The account that owns it couldn't be listed just now: it may be there, so this is no answer yet.
      const owner = fullName.split('/')[0].toLowerCase();
      if (listed?.unreachable.some((login) => login.toLowerCase() === owner)) {
        return Response.json({ error: GITHUB_UNREACHABLE }, { status: 503 });
      }
      return Response.json(
        {
          code: 'not_public',
          error: `${fullName} isn't a public repository with code in it. For a private one, ${IMPORT_DIALOG_ACCESS_FIX} first.`,
        },
        { status: 404 },
      );
    }
    source = { repoId: repository.id, fullName: repository.full_name, branch: repository.default_branch };
  }
  const name = request.name || source.fullName.split('/')[1];
  const projectId = await importProject(env.DB, { scope, actorId: args.actorId, name, source });
  return { projectId };
}

const PROJECT_PATH = /^\/api\/projects\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/.+)$/;

/** The route pattern of a path naming one project (`/api/projects/<id>/…`), or null for any other path. */
export function projectRoute(pathname: string): string | null {
  const match = PROJECT_PATH.exec(pathname);
  return match ? `/api/projects/:projectId${match[2]}` : null;
}

/** The project a path naming one (`/api/projects/<id>/…`) names, or null for any other path. */
export function projectIdOfPath(pathname: string): string | null {
  return PROJECT_PATH.exec(pathname)?.[1] ?? null;
}

/** The route of a project's record of who changed its main. */
export const PROJECT_MAIN_CHANGES_ROUTE = '/api/projects/:projectId/main-changes';
export const PROJECT_COMMITS_ROUTE = '/api/projects/:projectId/commits';
export const PROJECT_TREE_ROUTE = '/api/projects/:projectId/tree';
export const PROJECT_BLOB_ROUTE = '/api/projects/:projectId/blob';
export const PROJECT_BRANCHES_ROUTE = '/api/projects/:projectId/branches';
export const PROJECT_BRANCH_DELETE_ROUTE = '/api/projects/:projectId/branches/delete';
export const PROJECT_COMMIT_DIFF_ROUTE = '/api/projects/:projectId/commit-diff';
export const PROJECT_DESCRIPTION_ROUTE = '/api/projects/:projectId/description';
export const PROJECT_COVER_ROUTE = '/api/projects/:projectId/cover';
export const PROJECT_PIN_ROUTE = '/api/projects/:projectId/pin';
export const PROJECT_ARCHIVE_ROUTE = '/api/projects/:projectId/archive';
export const PROJECT_DEPLOYMENTS_ROUTE = '/api/projects/:projectId/deployments';
export const PROJECT_DEPLOY_LOG_ROUTE = '/api/projects/:projectId/deploy-log';
export const PROJECT_DEPLOY_RETRY_ROUTE = '/api/projects/:projectId/deploy-retry';
export const PROJECT_TAB_BUILD_ROUTE = '/api/projects/:projectId/tab-build';
export const PROJECT_RESTORE_ROUTE = '/api/projects/:projectId/restore';

/**
 * `GET /api/projects/<id>/main-changes[?before=<ms>&limit=<n>]`: who pushed or rewrote the project's main, from and
 * to which commit, and when, newest first (`listMainChanges`), for anyone who may read the project. The first page
 * also says what became of main's recent commits where that is known (`publishes`, by commit): which one is live,
 * which were before it, and which are publishing or didn't go live.
 */
export async function listProjectMainChangesAction({
  request,
  env,
}: {
  request: Request;
  env: Env;
}): Promise<Response> {
  const url = new URL(request.url);
  const projectId = projectIdOfPath(url.pathname) ?? '';
  const session = await getAuthSession(env, request);
  const project = await findReadableProject(env.DB, { id: projectId }, session?.user.id ?? '');
  if (!project) {
    return Response.json({ error: 'Not found.' }, { status: 404, headers: NO_STORE });
  }
  const before = Number(url.searchParams.get('before'));
  const limit = Number(url.searchParams.get('limit'));
  const firstPage = !(Number.isInteger(before) && before > 0);
  const [changes, publishes] = await Promise.all([
    listMainChanges(env.DB, project.id, {
      limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 50,
      before: firstPage ? null : before,
    }),
    firstPage ? mainPublishStates(env, project) : new Map<string, PublishState>(),
  ]);
  return Response.json({ changes, publishes: Object.fromEntries(publishes) }, { headers: NO_STORE });
}

/** `GET /api/projects/<id>/commits?ref=main&limit=30&offset=0`: commit history from the project's account runtime. */
export async function projectCommitsAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return forwardReadableProjectGet(request, env, '/v1/projects/commits', ['ref', 'limit', 'offset']);
}

/** `GET /api/projects/<id>/tree[?ref=main]`: file tree at a ref from the project's account runtime. */
export async function projectTreeAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return forwardReadableProjectGet(request, env, '/v1/projects/tree', ['ref']);
}

/** `GET /api/projects/<id>/blob?path=...[&ref=main]`: read-only file content from the project's account runtime. */
export async function projectBlobAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return forwardReadableProjectGet(request, env, '/v1/projects/blob', ['ref', 'path']);
}

/** `GET /api/projects/<id>/branches`: branch list from the project's account runtime. */
export async function projectBranchesAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return forwardReadableProjectGet(request, env, '/v1/projects/branches', []);
}

/** `GET /api/projects/<id>/commit-diff?commit=<sha>`: changed files and bounded text snapshots for one saved version. */
export async function projectCommitDiffAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return forwardReadableProjectGet(request, env, '/v1/projects/commit-diff', ['commit']);
}

const deleteBranchBodySchema = z.strictObject({
  branch: z.string().check(z.trim(), z.minLength(1), z.maxLength(255)),
});

/** `POST /api/projects/<id>/branches/delete`: removes a non-main branch for a project editor. */
export function projectDeleteBranchAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const projectId = projectIdOfPath(new URL(request.url).pathname) ?? '';
    const body = await readJsonRequest(request, deleteBranchBodySchema, 'Name a branch to delete.');
    if ('response' in body) {
      return body.response;
    }
    const project = await findAccessibleProject(env.DB, projectId, session.user.id);
    if (!project) {
      return Response.json({ error: 'Not found.' }, { status: 404, headers: NO_STORE });
    }
    if (project.role !== 'edit') {
      return Response.json(
        { error: 'You can view this project but not change it.' },
        { status: 403, headers: NO_STORE },
      );
    }
    const runtime = await accountRuntimeFor(request, env, session.user.id, project.connectionId);
    if ('refusal' in runtime) {
      return Response.json({ error: runtime.refusal }, { status: runtime.status, headers: NO_STORE });
    }
    const answer = await fetchAccountRuntime(runtime, new URL('/v1/projects/branches/delete', runtime.endpoint), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${runtime.token}`,
        origin: publicOrigin(request),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ orgProjectId: project.id, branch: body.data.branch }),
    });
    return new Response(answer.body, {
      status: answer.status,
      headers: { 'Content-Type': answer.headers.get('content-type') ?? 'application/json', ...NO_STORE },
    });
  });
}

const descriptionBodySchema = z.strictObject({
  description: z.string().check(z.maxLength(DESCRIPTION_MAX)),
});

/** `POST /api/projects/<id>/description`: sets or clears a project's short description (owner/admin only). */
export function setProjectDescriptionAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const projectId = projectIdOfPath(new URL(request.url).pathname) ?? '';
    const body = await readJsonRequest(request, descriptionBodySchema, 'Write up to 300 characters.');
    if ('response' in body) {
      return body.response;
    }
    const project = await requireManagedProject(env.DB, session.user.id, projectId);
    const trimmed = body.data.description.trim();
    const problem = trimmed ? captionProblem(trimmed) : null;
    if (problem) {
      return Response.json({ error: problem }, { status: 400, headers: NO_STORE });
    }
    await setProjectDescription(env.DB, project.id, trimmed || null);
    return Response.json({ description: trimmed || null }, { headers: NO_STORE });
  });
}

const createProjectBodySchema = z.strictObject({
  name: z.string().check(z.trim(), z.minLength(1), z.maxLength(80)),
  description: z.optional(z.string().check(z.maxLength(DESCRIPTION_MAX))),
});

async function enforceManagedProjectCreation(env: Env, userId: string): Promise<Response | null> {
  if (!(await findDefaultPlatformBackend(env.DB, env))) {
    return null;
  }
  await ensureFreeTrialStarted(env.DB, env, userId).catch(() => undefined);
  const gate = await assertCanCreateProject(env.DB, env, userId);
  if (!gate.allowed) {
    return Response.json({ error: gate.error, code: gate.code }, { status: gate.status, headers: NO_STORE });
  }
  return null;
}

/** `POST /api/projects/create`: creates an empty project directly from the browser in the user's managed space. */
export function createProjectAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const blocked = await enforceManagedProjectCreation(env, session.user.id);
    if (blocked) {
      return blocked;
    }
    let connectionId = session.context?.role === 'admin' ? session.context.connectionId : null;
    if (!connectionId) {
      const ensured = await ensureManagedUserSpace(env.DB, env, session.user.id);
      connectionId = ensured?.connectionId ?? null;
    }
    if (!connectionId) {
      return Response.json(
        { error: 'GhostBuild hosting is warming up. Try again in a moment.' },
        { status: 503, headers: NO_STORE },
      );
    }
    const body = await readJsonRequest(request, createProjectBodySchema, 'Give the project a name.');
    if ('response' in body) {
      return body.response;
    }
    const trimmedDescription = body.data.description?.trim() ?? '';
    const problem = trimmedDescription ? captionProblem(trimmedDescription) : null;
    if (problem) {
      return Response.json({ error: problem }, { status: 400, headers: NO_STORE });
    }
    const runtime = await accountRuntimeFor(request, env, session.user.id, connectionId);
    if ('refusal' in runtime) {
      return Response.json({ error: runtime.refusal }, { status: runtime.status, headers: NO_STORE });
    }
    const target = new URL('/v1/projects/create-empty', runtime.endpoint);
    target.searchParams.set('name', body.data.name);
    const answer = await fetchAccountRuntime(runtime, target, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${runtime.token}`,
        origin: publicOrigin(request),
      },
    });
    const response = await createdProjectResponse(answer, env.DB, session.user.id);
    if (response.ok && trimmedDescription) {
      const payload = z.object({ projectId: z.uuid() }).safeParse(
        await response
          .clone()
          .json()
          .catch(() => null),
      );
      if (payload.success) {
        await setProjectDescription(env.DB, payload.data.projectId, trimmedDescription);
      }
    }
    return response;
  });
}

/** `GET /api/projects/<id>/archive[?ref=main]`: ZIP archive streamed from the project's account runtime. */
export async function projectArchiveAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const url = new URL(request.url);
  const projectId = projectIdOfPath(url.pathname) ?? '';
  const session = await getAuthSession(env, request);
  const userId = session?.user.id ?? 'anonymous';
  const project = await findReadableProject(env.DB, { id: projectId }, session?.user.id ?? '');
  if (!project) {
    return Response.json({ error: 'Not found.' }, { status: 404, headers: NO_STORE });
  }
  const runtime = await readerRuntime(request, env, userId, {
    id: project.id,
    connectionId: project.connectionId,
    readsAsPublic: project.role === 'public',
  });
  if ('refusal' in runtime) {
    return Response.json({ error: runtime.refusal }, { status: runtime.status, headers: NO_STORE });
  }
  const target = new URL('/v1/projects/archive', runtime.endpoint);
  target.searchParams.set('project', project.id);
  const ref = url.searchParams.get('ref');
  if (ref) {
    target.searchParams.set('ref', ref);
  }
  const answer = await fetchAccountRuntime(runtime, target, {
    headers: { authorization: `Bearer ${runtime.token}`, origin: publicOrigin(request) },
  });
  const headers = new Headers(NO_STORE);
  const contentType = answer.headers.get('content-type');
  if (contentType) {
    headers.set('Content-Type', contentType);
  }
  const disposition = answer.headers.get('content-disposition');
  if (disposition) {
    headers.set('Content-Disposition', disposition);
  }
  return new Response(answer.body, { status: answer.status, headers });
}

/** `GET /api/projects/<id>/deployments`: recent production and branch preview deploys of the project. */
export async function projectDeploymentsAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const url = new URL(request.url);
  const projectId = projectIdOfPath(url.pathname) ?? '';
  const session = await getAuthSession(env, request);
  const project = await findReadableProject(env.DB, { id: projectId }, session?.user.id ?? '');
  if (!project) {
    return Response.json({ error: 'Not found.' }, { status: 404, headers: NO_STORE });
  }
  const deployments = (await latestDeployments(env.DB, project.id, 30)).map((run) => ({
    id: run.id,
    kind: run.kind,
    branch: run.branch,
    commit: run.commit,
    state: run.state,
    step: run.step,
    stepStartedAt: run.stepStartedAt,
    failureStage: run.failureStage,
    reason: run.reason,
    url: run.url,
    workerName: run.workerName,
    wantedWorkerName: run.wantedWorkerName,
    createdAt: new Date(run.createdAt).toISOString(),
    updatedAt: new Date(run.updatedAt).toISOString(),
  }));
  return Response.json(
    {
      deployments,
      canRetry: project.role === 'edit',
      canViewLogs: project.role === 'view' || project.role === 'edit',
    },
    { headers: NO_STORE },
  );
}

/** `GET /api/projects/<id>/deploy-log?deployment=<id>`: plain-text build log from the project's account runtime. */
export function projectDeployLogAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const url = new URL(request.url);
    const projectId = projectIdOfPath(url.pathname) ?? '';
    const deploymentId = url.searchParams.get('deployment') ?? '';
    const project = await findAccessibleProject(env.DB, projectId, session.user.id);
    if (!project || !z.uuid().safeParse(deploymentId).success) {
      return Response.json({ error: 'Not found.' }, { status: 404, headers: NO_STORE });
    }
    const runtime = await accountRuntimeFor(request, env, session.user.id, project.connectionId);
    if ('refusal' in runtime) {
      return Response.json({ error: runtime.refusal }, { status: runtime.status, headers: NO_STORE });
    }
    const target = new URL('/v1/projects/deploy-log', runtime.endpoint);
    target.search = new URLSearchParams({ project: project.id, deployment: deploymentId }).toString();
    const answer = await fetchAccountRuntime(runtime, target, {
      headers: { authorization: `Bearer ${runtime.token}`, origin: publicOrigin(request) },
    });
    return new Response(answer.body, {
      status: answer.status,
      headers: {
        'Content-Type': answer.headers.get('content-type') ?? 'text/plain; charset=utf-8',
        ...NO_STORE,
      },
    });
  });
}

const deployRetrySchema = z.strictObject({
  deploymentId: z.uuid(),
  toWantedWorker: z.optional(z.literal(true)),
});

/** `POST /api/projects/<id>/deploy-retry`: starts a failed publish again through the project's account runtime. */
export function projectDeployRetryAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const url = new URL(request.url);
    const projectId = projectIdOfPath(url.pathname) ?? '';
    const body = await readJsonRequest(request, deployRetrySchema, 'Name the publish to try again.');
    if ('response' in body) {
      return body.response;
    }
    const project = await findAccessibleProject(env.DB, projectId, session.user.id);
    if (!project) {
      return Response.json({ error: 'Not found.' }, { status: 404, headers: NO_STORE });
    }
    if (project.role !== 'edit') {
      return Response.json(
        { error: 'You can view this project but not publish it.' },
        { status: 403, headers: NO_STORE },
      );
    }
    const runtime = await accountRuntimeFor(request, env, session.user.id, project.connectionId);
    if ('refusal' in runtime) {
      return Response.json({ error: runtime.refusal }, { status: runtime.status, headers: NO_STORE });
    }
    const retryBody = body.data.toWantedWorker
      ? { orgProjectId: project.id, deploymentId: body.data.deploymentId, toWantedWorker: true as const }
      : { orgProjectId: project.id, deploymentId: body.data.deploymentId };
    const answer = await fetchAccountRuntime(runtime, new URL('/v1/projects/deploy', runtime.endpoint), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${runtime.token}`,
        origin: publicOrigin(request),
        'content-type': 'application/json',
      },
      body: JSON.stringify(retryBody),
    });
    return new Response(answer.body, {
      status: answer.status,
      headers: { 'Content-Type': answer.headers.get('content-type') ?? 'application/json', ...NO_STORE },
    });
  });
}

/**
 * `POST /api/projects/<id>/tab-build?tab=<id>[&deployment=<id>]`: an open tab of someone who may publish the project
 * asks for a build to do, or sends what it made of one (account-runtime/src/tab-build.ts).
 */
export function projectTabBuildAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const url = new URL(request.url);
    const project = await findAccessibleProject(env.DB, projectIdOfPath(url.pathname) ?? '', session.user.id);
    if (project?.role !== 'edit') {
      return Response.json({ error: 'Not found.' }, { status: 404, headers: NO_STORE });
    }
    if (env.BUILD_MACHINE_PROJECT_IDS.split(',').includes(project.id)) {
      // Its runtime never hears of a tab, so no build waits for one.
      return Response.json({ build: null }, { headers: NO_STORE });
    }
    const runtime = await accountRuntimeFor(request, env, session.user.id, project.connectionId);
    if ('refusal' in runtime) {
      return Response.json({ error: runtime.refusal }, { status: runtime.status, headers: NO_STORE });
    }
    const target = new URL('/v1/projects/tab-build', runtime.endpoint);
    target.search = url.search;
    target.searchParams.set('project', project.id);
    const headers = new Headers({ authorization: `Bearer ${runtime.token}`, origin: publicOrigin(request) });
    const contentType = request.headers.get('content-type');
    if (contentType) {
      headers.set('content-type', contentType);
    }
    const answer = await fetchAccountRuntime(runtime, target, { method: 'POST', headers, body: request.body });
    return new Response(answer.body, {
      status: answer.status,
      headers: { 'Content-Type': answer.headers.get('content-type') ?? 'application/json', ...NO_STORE },
    });
  });
}

const restoreVersionSchema = z.strictObject({
  commit: z.string().check(z.regex(/^[0-9a-f]{40}$/, 'Name the version to restore.')),
});

/** `POST /api/projects/<id>/restore`: restores `main` to a past commit as a new forward commit and publishes it live. */
export function projectRestoreAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const url = new URL(request.url);
    const projectId = projectIdOfPath(url.pathname) ?? '';
    const body = await readJsonRequest(request, restoreVersionSchema, 'Name the version to restore.');
    if ('response' in body) {
      return body.response;
    }
    const project = await findAccessibleProject(env.DB, projectId, session.user.id);
    if (!project) {
      return Response.json({ error: 'Not found.' }, { status: 404, headers: NO_STORE });
    }
    if (project.role !== 'edit') {
      return Response.json(
        { error: 'You can view this project but not restore versions.' },
        { status: 403, headers: NO_STORE },
      );
    }
    const runtime = await accountRuntimeFor(request, env, session.user.id, project.connectionId);
    if ('refusal' in runtime) {
      return Response.json({ error: runtime.refusal }, { status: runtime.status, headers: NO_STORE });
    }
    const answer = await fetchAccountRuntime(runtime, new URL('/v1/projects/restore', runtime.endpoint), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${runtime.token}`,
        origin: publicOrigin(request),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ orgProjectId: project.id, commit: body.data.commit }),
    });
    return new Response(answer.body, {
      status: answer.status,
      headers: { 'Content-Type': answer.headers.get('content-type') ?? 'application/json', ...NO_STORE },
    });
  });
}

const browserImportSchema = z.strictObject({
  url: z.string().check(z.trim(), z.minLength(1), z.maxLength(2_048)),
  name: z.optional(z.string().check(z.trim(), z.minLength(1), z.maxLength(80))),
});

/** `POST /api/projects/import`: imports a GitHub repository through CloudChef's hosting runtime. */
export function importProjectAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const blocked = await enforceManagedProjectCreation(env, session.user.id);
    if (blocked) {
      return blocked;
    }
    let connectionId = session.context?.role === 'admin' ? session.context.connectionId : null;
    if (!connectionId) {
      const ensured = await ensureManagedUserSpace(env.DB, env, session.user.id);
      connectionId = ensured?.connectionId ?? null;
    }
    if (!connectionId) {
      return Response.json(
        { error: 'GhostBuild hosting is warming up. Try again shortly.' },
        { status: 503, headers: NO_STORE },
      );
    }
    const body = await readJsonRequest(
      request,
      browserImportSchema,
      'Paste the address of a repository on github.com.',
    );
    if ('response' in body) {
      return body.response;
    }
    const runtime = await accountRuntimeFor(request, env, session.user.id, connectionId);
    if ('refusal' in runtime) {
      return Response.json({ error: runtime.refusal }, { status: runtime.status, headers: NO_STORE });
    }
    const answer = await fetchAccountRuntime(runtime, new URL('/v1/projects/import', runtime.endpoint), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${runtime.token}`,
        origin: publicOrigin(request),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body.data),
    });
    return createdProjectResponse(answer, env.DB, session.user.id);
  });
}

/** `POST /api/projects/upload?name=<name>`: uploads a ZIP through CloudChef's hosting runtime. */
export function uploadProjectAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const blocked = await enforceManagedProjectCreation(env, session.user.id);
    if (blocked) {
      return blocked;
    }
    let connectionId = session.context?.role === 'admin' ? session.context.connectionId : null;
    if (!connectionId) {
      const ensured = await ensureManagedUserSpace(env.DB, env, session.user.id);
      connectionId = ensured?.connectionId ?? null;
    }
    if (!connectionId) {
      return Response.json(
        { error: 'GhostBuild hosting is warming up. Try again shortly.' },
        { status: 503, headers: NO_STORE },
      );
    }
    const url = new URL(request.url);
    const name = (url.searchParams.get('name') ?? '').trim().slice(0, 80) || 'Uploaded project';
    const runtime = await accountRuntimeFor(request, env, session.user.id, connectionId);
    if ('refusal' in runtime) {
      return Response.json({ error: runtime.refusal }, { status: runtime.status, headers: NO_STORE });
    }
    const target = new URL('/v1/projects/upload', runtime.endpoint);
    target.searchParams.set('name', name);
    const answer = await fetchAccountRuntime(runtime, target, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${runtime.token}`,
        origin: publicOrigin(request),
        'content-type': request.headers.get('content-type') ?? 'application/zip',
      },
      body: request.body,
    });
    return createdProjectResponse(answer, env.DB, session.user.id);
  });
}

async function createdProjectResponse(answer: Response, db: D1Database, userId: string): Promise<Response> {
  const payload: unknown = await answer.json().catch(() => null);
  const parsed = z.object({ projectId: z.string(), initialId: z.optional(z.string()) }).safeParse(payload);
  if (!answer.ok || !parsed.success) {
    const failure = z.object({ error: z.string() }).safeParse(payload);
    return Response.json(
      { error: failure.success ? failure.data.error : 'The project could not be added. Try again.' },
      { status: answer.ok ? 502 : answer.status, headers: NO_STORE },
    );
  }
  const project = await findAccessibleProject(db, parsed.data.projectId, userId);
  return Response.json(
    {
      projectId: parsed.data.projectId,
      initialId: parsed.data.initialId ?? parsed.data.projectId,
      fullName: project?.fullName ?? null,
    },
    { status: answer.status, headers: NO_STORE },
  );
}

const coverCaptureSchema = z.strictObject({ mode: z.literal('capture') });
const pinSchema = z.strictObject({ pinned: z.boolean() });

/**
 * `POST /api/projects/<id>/cover`: refreshes the project's live screenshot (JSON `{ mode: 'capture' }`)
 * or uploads a custom cover image (`image/png`, `image/jpeg`, `image/webp`, up to 4 MB).
 */
export function setProjectCoverAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const projectId = projectIdOfPath(new URL(request.url).pathname) ?? '';
    let project: Project;
    try {
      project = await requireManagedProject(env.DB, session.user.id, projectId);
    } catch {
      return Response.json({ error: 'Not found.' }, { status: 404, headers: NO_STORE });
    }
    const contentType = request.headers.get('content-type')?.toLowerCase() ?? '';
    if (contentType.includes('application/json')) {
      const body = await readJsonRequest(request, coverCaptureSchema, 'Choose how to update the cover.');
      if ('response' in body) {
        return body.response;
      }
      if (!project.siteUrl) {
        return Response.json(
          { error: 'Ship this project live first, or upload a custom cover image.' },
          { status: 400, headers: NO_STORE },
        );
      }
      const coverUrl = await captureProjectCover(env, { projectId: project.id, siteUrl: project.siteUrl });
      if (!coverUrl) {
        return Response.json(
          { error: 'Could not capture a live screenshot right now. Try again or upload a custom image.' },
          { status: 502, headers: NO_STORE },
        );
      }
      return Response.json({ coverUrl }, { headers: NO_STORE });
    }
    const bytes = new Uint8Array(await request.arrayBuffer());
    const uploaded = await uploadProjectCover(env, { projectId: project.id, bytes });
    if ('error' in uploaded) {
      return Response.json({ error: uploaded.error }, { status: uploaded.status, headers: NO_STORE });
    }
    return Response.json({ coverUrl: uploaded.coverUrl }, { headers: NO_STORE });
  });
}

/** `POST /api/projects/<id>/pin`: pins or unpins a project to the top of its creator's profile. */
export function setProjectPinAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const projectId = projectIdOfPath(new URL(request.url).pathname) ?? '';
    const body = await readJsonRequest(request, pinSchema, 'Choose whether to pin this project.');
    if ('response' in body) {
      return body.response;
    }
    try {
      await requireManagedProject(env.DB, session.user.id, projectId);
    } catch {
      return Response.json({ error: 'Not found.' }, { status: 404, headers: NO_STORE });
    }
    await setProjectPinned(env.DB, projectId, body.data.pinned);
    return Response.json({ pinned: body.data.pinned }, { headers: NO_STORE });
  });
}

type EdgeCache = {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
};

function defaultEdgeCache(): EdgeCache | null {
  if (!('caches' in globalThis)) {
    return null;
  }
  const storage = globalThis.caches;
  if (!('default' in storage)) {
    return null;
  }
  // SAFETY: Cloudflare Workers extends `globalThis.caches` with a `default` Cache matching `EdgeCache`.
  return storage.default as EdgeCache;
}

async function forwardReadableProjectGet(
  request: Request,
  env: Env,
  runtimePath:
    | '/v1/projects/commits'
    | '/v1/projects/tree'
    | '/v1/projects/blob'
    | '/v1/projects/branches'
    | '/v1/projects/commit-diff',
  allowedParams: readonly string[],
): Promise<Response> {
  const url = new URL(request.url);
  const projectId = projectIdOfPath(url.pathname) ?? '';
  const session = await getAuthSession(env, request);
  const userId = session?.user.id ?? 'anonymous';
  const project = await findReadableProject(env.DB, { id: projectId }, session?.user.id ?? '');
  if (!project) {
    return Response.json({ error: 'Not found.' }, { status: 404, headers: NO_STORE });
  }
  const edgeCache = defaultEdgeCache();
  const cacheKey = project.visibility === 'public' && edgeCache ? new Request(url.toString(), { method: 'GET' }) : null;
  if (cacheKey && edgeCache) {
    const cached = await edgeCache.match(cacheKey).catch(() => undefined);
    if (cached) {
      return cached;
    }
  }
  const runtime = await readerRuntime(request, env, userId, {
    id: project.id,
    connectionId: project.connectionId,
    readsAsPublic: project.role === 'public',
  });
  if ('refusal' in runtime) {
    return Response.json({ error: runtime.refusal }, { status: runtime.status, headers: NO_STORE });
  }
  const target = new URL(runtimePath, runtime.endpoint);
  target.searchParams.set('project', project.id);
  for (const param of allowedParams) {
    const value = url.searchParams.get(param);
    if (value !== null) {
      target.searchParams.set(param, value);
    }
  }
  const answer = await fetchAccountRuntime(runtime, target, {
    headers: { authorization: `Bearer ${runtime.token}`, origin: publicOrigin(request) },
  });
  const responseHeaders = new Headers({
    'Content-Type': answer.headers.get('content-type') ?? 'application/json',
    'Cache-Control': cacheKey && answer.ok ? 'public, max-age=60, s-maxage=60' : NO_STORE['Cache-Control'],
  });
  const response = new Response(answer.body, {
    status: answer.status,
    headers: responseHeaders,
  });
  if (cacheKey && edgeCache && answer.ok) {
    await edgeCache.put(cacheKey, response.clone()).catch(() => undefined);
  }
  return response;
}

/** What became of main's recent commits: the project's publishes. Best effort: none when they can't be read. */
async function mainPublishStates(env: Env, project: Project): Promise<Map<string, PublishState>> {
  try {
    const deployments = (await latestDeployments(env.DB, project.id, 20)).filter(
      (deployment) => deployment.kind === 'production',
    );
    return foldPublishes(
      deployments.map((deployment) => ({ commit: deployment.commit, outcome: deploymentOutcome(deployment.state) })),
    );
  } catch (error) {
    console.warn({
      event: 'project_publishes_unreadable',
      message: error instanceof Error ? error.message : 'unknown',
    });
    return new Map();
  }
}

function deploymentOutcome(state: string): PublishOutcome {
  switch (state) {
    case 'succeeded':
      return 'succeeded';
    case 'failed':
      return 'failed';
    case 'queued':
    case 'building':
    case 'deploying':
      return 'running';
    default:
      // Superseded by a newer commit before it went live, or nothing to publish.
      return 'none';
  }
}
