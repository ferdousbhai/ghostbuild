import * as z from 'zod/mini';
import {
  assertCanCreateProject,
  ensureFreeTrialStarted,
  ensureManagedUserSpace,
  fetchAccountRuntime,
  findDefaultPlatformBackend,
  getHostingProvider,
  type ResolvedRuntime,
} from '~/lib/.server/hosting';
import { publicOrigin } from '~/lib/.server/public-origin';
import { readJsonRequest, withinAddressRateLimit } from '~/lib/.server/request-guards';
import {
  approveCommandLineLogin,
  commandLineTokenUser,
  createCommandLineToken,
  listCommandLineTokens,
  pendingCommandLineLogin,
  pollCommandLineLogin,
  revokeCommandLineToken,
  startCommandLineLogin,
  TooManyCommandLineTokensError,
} from '~/lib/cloudflare/data/command-line-tokens.server';
import { listWorkspaceContexts } from '~/lib/cloudflare/data/organization-access.server';
import {
  findAccessibleProject,
  findReadableProject,
  listAccessibleProjects,
  listPublicProjects,
  renameProject,
  requireManagedProject,
  setProjectVisibility,
  type ProjectVisibility,
} from '~/lib/cloudflare/data/org-projects.server';
import { getAuthSession } from '~/lib/.server/auth';
import { latestDeployments, latestProductionDeployments } from '~/lib/cloudflare/data/project-deployments.server';
import { sharedCapabilitySubject } from '~/lib/.server/cloudflare/shared-project';
import { signedIn } from './signed-in';
import { PERSONAL_WORKSPACE_NAME, workspaceName } from '~/lib/workspace-name';
import { formatIncompleteScanReason, SAFETY_SCAN_TIMEOUT_MS } from '~/lib/.server/cloudflare/secret-scanner';
import { formatSecretFindingsSummary, type SecretFinding } from '~/lib/safety';
import { usernameProblem } from '~/lib/usernames';
import { recordCopy } from '~/lib/cloudflare/data/posts.server';
import { captureProjectCover } from '~/lib/.server/showcase/cover-media';
import { deleteManagedProject } from './project-deletion';

/**
 * Working on projects from the person's own computer, with their own tools: git clones and pushes the project's
 * repository through CloudChef (`/git/<project id>.git`), with a personal command-line token made in Settings, and
 * a push publishes as one from a workspace does. The token also reads the projects and how their publishes went.
 */

const GIT_SERVICE = '(info\\/refs|git-upload-pack|git-receive-pack)';
/** `/<username>/<project>.git/…`, as GitHub's; `/git/<project id>.git/…` stays for a project with no username yet. */
const GIT_NAME_PATH = new RegExp(`^\\/([a-z0-9-]{1,39})\\/([a-z0-9-]{1,64})\\.git\\/${GIT_SERVICE}$`);
const GIT_ID_PATH = new RegExp(`^\\/git\\/([0-9a-f-]{36})\\.git\\/${GIT_SERVICE}$`);
/** The request headers git's smart HTTP needs passed on; nothing else of the person's reaches their runtime. */
const GIT_HEADERS = ['accept', 'content-type', 'content-encoding', 'git-protocol', 'user-agent'];

const createSchema = z.strictObject({ label: z.string().check(z.trim(), z.minLength(1), z.maxLength(60)) });
const revokeSchema = z.strictObject({ id: z.uuid() });

/** Whether `pathname` is one of a project's git addresses. */
export function isCommandLineGitPath(pathname: string): boolean {
  return GIT_ID_PATH.test(pathname) || GIT_NAME_PATH.test(pathname);
}

/**
 * The project a git path names, if `userId` may read it (one they may view or edit, or a public one), and the git
 * request's own part of the path.
 */
async function gitTarget(db: D1Database, pathname: string, userId: string) {
  const byId = GIT_ID_PATH.exec(pathname);
  if (byId) {
    return { target: await findReadable(db, { id: byId[1]! }, userId), rest: byId[2]! };
  }
  const byName = GIT_NAME_PATH.exec(pathname);
  return byName
    ? { target: await findReadable(db, { owner: byName[1]!, slug: byName[2]! }, userId), rest: byName[3]! }
    : null;
}

/** Whether a git request only reads: a fetch or clone, never a push. */
function readsOnly(rest: string, search: URLSearchParams): boolean {
  return rest === 'git-upload-pack' || (rest === 'info/refs' && search.get('service') === 'git-upload-pack');
}

/** Where a project's git is: by its name when its author has a username, else by its id. */
function gitUrl(origin: string, project: { id: string; fullName: string | null }): string {
  return project.fullName ? `${origin}/${project.fullName}.git` : `${origin}/git/${project.id}.git`;
}

/** git asks again with the token when told who to ask for: Basic, as git's credential helpers store it. */
function gitUnauthorized(message: string): Response {
  return new Response(`${message}\n`, {
    status: 401,
    headers: { 'WWW-Authenticate': 'Basic realm="GhostBuild", charset="UTF-8"', 'Cache-Control': 'no-store' },
  });
}

/** The token a command-line request carries: git's Basic password (any user name), or a Bearer token. */
function requestToken(request: Request): string | null {
  const authorization = request.headers.get('authorization') ?? '';
  if (authorization.startsWith('Bearer ')) {
    return authorization.slice('Bearer '.length).trim();
  }
  if (authorization.startsWith('Basic ')) {
    try {
      const decoded = atob(authorization.slice('Basic '.length).trim());
      return decoded.slice(decoded.indexOf(':') + 1);
    } catch {
      return null;
    }
  }
  return null;
}

/** Who the command-line token a request carries is for, or null when it carries no live one. */
export async function tokenUser(request: Request, env: Env): Promise<string | null> {
  const token = requestToken(request);
  return token ? commandLineTokenUser(env.DB, token) : null;
}

/**
 * Resolves the hosting runtime endpoint and signed capability for a project's connection via the internal
 * HostingProvider abstraction.
 */
export async function accountRuntimeFor(
  request: Request,
  env: Env,
  userId: string,
  connectionId: string,
  options: { subject?: string; requireMember?: boolean } = {},
): Promise<ResolvedRuntime | { refusal: string; status: number }> {
  return getHostingProvider('cloudflare').resolveRuntime({
    request,
    env,
    userId,
    connectionId,
    subject: options.subject,
    requireMember: options.requireMember,
  });
}

/** `/git/<project id>.git/…`: git from the person's own computer, sent on to their runtime's git proxy. */
export async function commandLineGitAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const userId = await tokenUser(request, env);
  if (!userId) {
    return gitUnauthorized(
      'Run ghostbuild auth login, or use a command-line token from GhostBuild Settings as the password.',
    );
  }
  const found = await gitTarget(env.DB, new URL(request.url).pathname, userId);
  if (!found?.target) {
    return new Response('Repository not found.\n', { status: 404 });
  }
  const { target, rest } = found;
  // Someone who may only read it gets nothing else; a public one is read through its owner's runtime.
  if (!target.mayPush && !readsOnly(rest, new URL(request.url).searchParams)) {
    return new Response('You can read this project but not push to it. Make a copy to change it.\n', { status: 403 });
  }
  const runtime = await readerRuntime(request, env, userId, target);
  if ('refusal' in runtime) {
    return new Response(`${runtime.refusal}\n`, { status: runtime.status });
  }
  const headers = new Headers({ authorization: `Bearer ${runtime.token}`, origin: publicOrigin(request) });
  for (const name of GIT_HEADERS) {
    const value = request.headers.get(name);
    if (value) {
      headers.set(name, value);
    }
  }
  const forwardTo = new URL(`/v1/git/${target.id}/${rest}`, runtime.endpoint);
  forwardTo.search = new URL(request.url).search;
  return fetchAccountRuntime(runtime, forwardTo, {
    method: request.method,
    headers,
    body: request.method === 'POST' ? request.body : null,
    redirect: 'manual',
  });
}

/** `GET /api/command-line/projects`: the projects the token's owner may view or edit, in every account they use. */
export async function commandLineProjectsAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const userId = await tokenUser(request, env);
  if (!userId) {
    return Response.json({ error: 'Use a command-line token from GhostBuild Settings.' }, { status: 401 });
  }
  const origin = publicOrigin(request);
  const contexts = await listWorkspaceContexts(env.DB, userId);
  const contextProjects = await Promise.all(
    contexts.map(async (context) => ({
      account: workspaceName(context),
      projects: await listAccessibleProjects(env.DB, context.connectionId, userId),
    })),
  );
  const deployments = await latestProductionDeployments(
    env.DB,
    contextProjects.flatMap(({ projects }) => projects.map((project) => project.id)),
  );
  const projects = contextProjects.flatMap(({ account, projects: listed }) =>
    listed.map((project) => {
      const publish = deployments.get(project.id) ?? null;
      return {
        id: project.id,
        kind: 'project' as const,
        name: project.name,
        fullName: project.fullName,
        account,
        role: project.role,
        gitUrl: gitUrl(origin, project),
        visibility: project.visibility,
        defaultBranch: project.defaultBranch,
        siteUrl: project.siteUrl,
        lastPublish: publish && {
          id: publish.id,
          commit: publish.commit,
          state: publish.state,
          step: publish.step,
          reason: publish.reason,
          url: publish.url,
          updatedAt: publish.updatedAt,
        },
      };
    }),
  );
  if (new URL(request.url).searchParams.get('format') === 'tsv') {
    return tsv(
      projects.map((project) => [
        project.name,
        project.account,
        project.role,
        project.lastPublish?.state ?? '-',
        project.siteUrl ?? '-',
        project.id,
        project.fullName ?? '-',
        project.visibility,
      ]),
    );
  }
  return Response.json({ projects }, { headers: { 'Cache-Control': 'no-store' } });
}

/** `GET /api/command-line/log?project=<id>&deployment=<id>`: what a publish of the project wrote, as its card shows. */
export async function commandLineLogAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const userId = await tokenUser(request, env);
  if (!userId) {
    return Response.json({ error: 'Use a command-line token from GhostBuild Settings.' }, { status: 401 });
  }
  const url = new URL(request.url);
  const projectId = url.searchParams.get('project') ?? '';
  const deploymentId = url.searchParams.get('deployment') ?? '';
  const project = z.uuid().safeParse(projectId).success ? await findAccessibleProject(env.DB, projectId, userId) : null;
  if (!project || !z.uuid().safeParse(deploymentId).success) {
    return Response.json({ error: 'Not found.' }, { status: 404 });
  }
  const runtime = await accountRuntimeFor(request, env, userId, project.connectionId);
  if ('refusal' in runtime) {
    return Response.json({ error: runtime.refusal }, { status: runtime.status });
  }
  const target = new URL('/v1/projects/deploy-log', runtime.endpoint);
  target.search = new URLSearchParams({ project: projectId, deployment: deploymentId }).toString();
  const answer = await fetchAccountRuntime(runtime, target, {
    headers: { authorization: `Bearer ${runtime.token}`, origin: publicOrigin(request) },
  });
  return new Response(answer.body, {
    status: answer.status,
    headers: {
      'Content-Type': answer.headers.get('content-type') ?? 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

/** `GET /api/settings/command-line-tokens`: the person's tokens, never the tokens themselves. */
export function listCommandLineTokensAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) =>
    Response.json({ tokens: await listCommandLineTokens(env.DB, session.user.id) }),
  );
}

/** `POST /api/settings/command-line-tokens/create`: a new token, shown this once. */
export function createCommandLineTokenAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const body = await readJsonRequest(request, createSchema, 'Give the token a name of up to 60 characters.');
    if ('response' in body) {
      return body.response;
    }
    try {
      const created = await createCommandLineToken(env.DB, session.user.id, body.data.label);
      return Response.json(created, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
      if (error instanceof TooManyCommandLineTokensError) {
        return Response.json({ error: error.message }, { status: 409 });
      }
      throw error;
    }
  });
}

/** `POST /api/settings/command-line-tokens/revoke`: ends a token at once. */
export function revokeCommandLineTokenAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const body = await readJsonRequest(request, revokeSchema, 'Choose a token to remove.');
    if ('response' in body) {
      return body.response;
    }
    return (await revokeCommandLineToken(env.DB, session.user.id, body.data.id))
      ? Response.json({ revoked: true })
      : Response.json({ error: 'That token is already gone.' }, { status: 404 });
  });
}

/** Rows for a shell to read: tab-separated, one per line, with tabs and line breaks in values made spaces. */
function tsv(rows: string[][]): Response {
  const body = rows.map((row) => row.map((value) => value.replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\n');
  return new Response(body ? `${body}\n` : '', {
    headers: { 'Content-Type': 'text/tab-separated-values; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

const loginStartSchema = z.strictObject({ label: z.string().check(z.trim(), z.minLength(1), z.maxLength(80)) });
const loginPollSchema = z.strictObject({ deviceCode: z.string().check(z.minLength(20), z.maxLength(100)) });
const loginApproveSchema = z.strictObject({ userCode: z.string().check(z.minLength(8), z.maxLength(20)) });
/** How often the command line asks whether its sign-in was approved. */
const LOGIN_POLL_SECONDS = 5;

/** `POST /api/command-line/login`: the command line starts signing in; the person approves it in the browser. */
export async function commandLineLoginAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  if (!(await withinAddressRateLimit(env.CLOUDFLARE_OAUTH_START_RATE_LIMITER, request))) {
    return Response.json({ error: 'Too many sign-ins. Try again in a minute.' }, { status: 429 });
  }
  const body = await readJsonRequest(request, loginStartSchema, 'Name what is signing in.');
  if ('response' in body) {
    return body.response;
  }
  const started = await startCommandLineLogin(env.DB, body.data.label);
  const verificationUri = `${publicOrigin(request)}/login/device`;
  return Response.json(
    {
      deviceCode: started.deviceCode,
      userCode: started.userCode,
      verificationUri,
      verificationUriComplete: `${verificationUri}?code=${encodeURIComponent(started.userCode)}`,
      interval: LOGIN_POLL_SECONDS,
      expiresIn: Math.round((started.expiresAt - Date.now()) / 1_000),
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

async function userWorkspaceSummary(
  db: D1Database,
  userId: string,
): Promise<{ hasCloudflare: boolean; hasSharedProjects: boolean }> {
  const [cf, shared] = await Promise.all([
    db
      .prepare(
        `SELECT 1 AS ok FROM cloudflare_connections cc
         JOIN organization_members om ON om.org_id = cc.org_id
         WHERE om.user_id = ? AND om.role = 'admin' AND cc.status = 'active'
         LIMIT 1`,
      )
      .bind(userId)
      .first<{ ok: number }>(),
    db
      .prepare(
        `SELECT 1 AS ok FROM org_project_access access
         JOIN org_projects projects ON projects.id = access.project_id
         JOIN cloudflare_connections cc ON cc.id = projects.connection_id
         WHERE access.user_id = ? AND cc.status = 'active'
         LIMIT 1`,
      )
      .bind(userId)
      .first<{ ok: number }>(),
  ]);
  return { hasCloudflare: cf !== null, hasSharedProjects: shared !== null };
}

/** `POST /api/command-line/login/poll`: the token, once the person approved; 428 while they haven't yet. */
export async function commandLineLoginPollAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const body = await readJsonRequest(request, loginPollSchema, 'Send the sign-in’s device code.');
  if ('response' in body) {
    return body.response;
  }
  const polled = await pollCommandLineLogin(env.DB, body.data.deviceCode);
  if (polled === 'pending') {
    return Response.json({ error: 'authorization_pending' }, { status: 428, headers: { 'Cache-Control': 'no-store' } });
  }
  if (polled === 'expired') {
    return Response.json({ error: 'This sign-in expired. Run ghostbuild auth login again.' }, { status: 410 });
  }
  const [user, summary] = await Promise.all([
    env.DB.prepare('SELECT email FROM "user" WHERE id = ?').bind(polled.userId).first<{ email: string }>(),
    userWorkspaceSummary(env.DB, polled.userId),
  ]);
  return Response.json(
    { token: polled.token, user: { email: user?.email ?? '' }, ...summary },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

/** `GET /api/command-line/login/describe?code=`: what the person is about to approve. */
export function commandLineLoginDescribeAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async () => {
    const pending = await pendingCommandLineLogin(env.DB, new URL(request.url).searchParams.get('code') ?? '');
    return pending
      ? Response.json(pending)
      : Response.json(
          { error: 'That code has expired or was already used. Run ghostbuild auth login again.' },
          { status: 404 },
        );
  });
}

/** `POST /api/command-line/login/approve`: the signed-in person lets the command line with that code in. */
export function commandLineLoginApproveAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const body = await readJsonRequest(request, loginApproveSchema, 'Enter the code the command line shows.');
    if ('response' in body) {
      return body.response;
    }
    const approved = await approveCommandLineLogin(env.DB, body.data.userCode, session.user.id);
    if (!approved) {
      return Response.json(
        { error: 'That code has expired or was already used. Run ghostbuild auth login again.' },
        { status: 404 },
      );
    }
    const summary = await userWorkspaceSummary(env.DB, session.user.id);
    return Response.json({ approved: true, ...summary });
  });
}

/** `GET /api/command-line/user`: who the token is for. */
export async function commandLineUserAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const userId = await tokenUser(request, env);
  if (!userId) {
    return Response.json({ error: 'Run ghostbuild auth login.' }, { status: 401 });
  }
  const [user, summary] = await Promise.all([
    env.DB.prepare('SELECT id, name, email FROM "user" WHERE id = ?')
      .bind(userId)
      .first<{ id: string; name: string; email: string }>(),
    userWorkspaceSummary(env.DB, userId),
  ]);
  return Response.json(user ? { ...user, ...summary } : null, { headers: { 'Cache-Control': 'no-store' } });
}

/** `GET /api/command-line/runs?project=<id>`: the project's recent publishes, newest first. With `format=tsv` its
 * columns are state, kind, branch, commit, updated and id, and `with=url` adds each one's address (`-` when it has
 * none) after the id; a command line from before the address reads the id as the rest of its line. */
export async function commandLineRunsAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const userId = await tokenUser(request, env);
  if (!userId) {
    return Response.json({ error: 'Run ghostbuild auth login.' }, { status: 401 });
  }
  const url = new URL(request.url);
  const projectId = url.searchParams.get('project') ?? '';
  const project = z.uuid().safeParse(projectId).success ? await findAccessibleProject(env.DB, projectId, userId) : null;
  if (!project) {
    return Response.json({ error: 'Not found.' }, { status: 404 });
  }
  const runs = (await latestDeployments(env.DB, project.id)).map((run) => ({
    id: run.id,
    kind: run.kind,
    branch: run.branch,
    commit: run.commit,
    state: run.state,
    step: run.step,
    failureStage: run.failureStage,
    reason: run.reason,
    url: run.url,
    createdAt: new Date(run.createdAt).toISOString(),
    updatedAt: new Date(run.updatedAt).toISOString(),
  }));
  if (url.searchParams.get('format') === 'tsv') {
    const withUrl = url.searchParams.get('with') === 'url';
    return tsv(
      runs.map((run) => [
        run.state,
        run.kind,
        run.branch,
        run.commit.slice(0, 7),
        run.updatedAt,
        run.id,
        ...(withUrl ? [run.url ?? '-'] : []),
      ]),
    );
  }
  return Response.json({ runs }, { headers: { 'Cache-Control': 'no-store' } });
}

const rerunSchema = z.strictObject({ project: z.uuid(), deployment: z.uuid() });

/** `POST /api/command-line/runs/rerun`: a failed publish of the project, started again. */
export async function commandLineRerunAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const userId = await tokenUser(request, env);
  if (!userId) {
    return Response.json({ error: 'Run ghostbuild auth login.' }, { status: 401 });
  }
  const body = await readJsonRequest(request, rerunSchema, 'Name the project and the publish.');
  if ('response' in body) {
    return body.response;
  }
  const project = await findAccessibleProject(env.DB, body.data.project, userId);
  if (!project) {
    return Response.json({ error: 'Not found.' }, { status: 404 });
  }
  // Only a failed publish, and only the newest of its branch, starts again; anything else is said plainly here.
  const runs = await latestDeployments(env.DB, project.id);
  const run = runs.find((row) => row.id === body.data.deployment);
  if (!run) {
    return Response.json({ error: 'That publish isn’t one of the project’s recent ones.' }, { status: 404 });
  }
  if (run.state !== 'failed') {
    return Response.json(
      {
        error: `Only a failed publish can run again, and this one ${run.state === 'succeeded' ? 'succeeded' : `is ${run.state.replace('_', ' ')}`}. To publish again, push a new commit.`,
      },
      { status: 409 },
    );
  }
  if (runs.some((row) => row.branch === run.branch && row.createdAt > run.createdAt)) {
    return Response.json(
      { error: `A newer publish of ${run.branch} came after this one; run that one again instead.` },
      { status: 409 },
    );
  }
  const runtime = await accountRuntimeFor(request, env, userId, project.connectionId);
  if ('refusal' in runtime) {
    return Response.json({ error: runtime.refusal }, { status: runtime.status });
  }
  const answer = await fetchAccountRuntime(runtime, new URL('/v1/projects/deploy', runtime.endpoint), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${runtime.token}`,
      origin: publicOrigin(request),
      'content-type': 'application/json',
    },
    body: JSON.stringify({ orgProjectId: project.id, deploymentId: body.data.deployment }),
  });
  const result = z.object({ deploymentId: z.string() }).safeParse(await answer.json().catch(() => null));
  return answer.ok && result.success
    ? Response.json({ deployment: { id: result.data.deploymentId } }, { status: 202 })
    : Response.json(
        { error: 'The publish couldn’t start again. Try again.' },
        { status: answer.ok ? 502 : answer.status },
      );
}

/**
 * `POST /api/command-line/projects?name=<name>[&account=<account>]`, a ZIP as the body: a new project in the
 * person's own account (`Personal`, the default) or a team's they're an admin of, published like an upload.
 */
export async function commandLineCreateProjectAction({
  request,
  env,
}: {
  request: Request;
  env: Env;
}): Promise<Response> {
  const userId = await tokenUser(request, env);
  if (!userId) {
    return Response.json({ error: 'Run ghostbuild auth login.' }, { status: 401 });
  }
  const url = new URL(request.url);
  const name = (url.searchParams.get('name') ?? '').trim().slice(0, 80);
  if (!name) {
    return Response.json({ error: 'Name the project.' }, { status: 400 });
  }
  const wanted = url.searchParams.get('account') ?? PERSONAL_WORKSPACE_NAME;
  const context = await creatableAccountNamed(request, env, userId, wanted);
  if ('error' in context) {
    return Response.json({ error: context.error }, { status: context.status });
  }
  const runtime = await accountRuntimeFor(request, env, userId, context.connectionId);
  if ('refusal' in runtime) {
    return Response.json({ error: runtime.refusal }, { status: runtime.status });
  }
  // `empty=1`: no code yet; the person pushes their own history next (`cloudchef repo create --push`).
  const empty = url.searchParams.get('empty') === '1';
  const target = new URL(empty ? '/v1/projects/create-empty' : '/v1/projects/upload', runtime.endpoint);
  target.searchParams.set('name', name);
  if (!empty && url.searchParams.get('waitForStatic') === '1') {
    target.searchParams.set('waitForStatic', '1');
  }
  const answer = await fetchAccountRuntime(runtime, target, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${runtime.token}`,
      origin: publicOrigin(request),
      'content-type': request.headers.get('content-type') ?? 'application/zip',
    },
    body: empty ? null : request.body,
  });
  const created = z
    .looseObject({
      projectId: z.string(),
      deployState: z.optional(z.string()),
      liveUrl: z.optional(z.nullable(z.string())),
    })
    .safeParse(
      await answer
        .clone()
        .json()
        .catch(() => null),
    );
  if (!answer.ok || !created.success) {
    return new Response(answer.body, {
      status: answer.ok ? 502 : answer.status,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const project = await findAccessibleProject(env.DB, created.data.projectId, userId);
  const made = project ?? { id: created.data.projectId, name, fullName: null };
  return Response.json(
    {
      project: { id: made.id, name: made.name, fullName: made.fullName, gitUrl: gitUrl(publicOrigin(request), made) },
      deployState: created.data.deployState,
      liveUrl: created.data.liveUrl,
    },
    { status: 201 },
  );
}

const usernameSchema = z.strictObject({ username: z.string().check(z.trim(), z.toLowerCase(), z.maxLength(39)) });

/** `POST /api/profile/username`: sets or changes the person's username, which their projects' addresses use. */
export function setUsernameAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const body = await readJsonRequest(request, usernameSchema, 'Choose a username.');
    if ('response' in body) {
      return body.response;
    }
    const { username } = body.data;
    const problem = usernameProblem(username);
    if (problem) {
      return Response.json({ error: problem }, { status: 400 });
    }
    try {
      await env.DB.prepare('UPDATE "user" SET username = ? WHERE id = ?').bind(username, session.user.id).run();
    } catch (error) {
      if (String(error).includes('UNIQUE')) {
        return Response.json({ error: `${username} is taken. Choose another.` }, { status: 409 });
      }
      throw error;
    }
    return Response.json({ username });
  });
}

/**
 * A project the person may read and copy, as git and copies need it: whether they read it only as a public one,
 * whether they may push to it, and the account whose runtime serves it.
 */
type Readable = {
  id: string;
  name: string;
  fullName: string | null;
  connectionId: string;
  /** Read only because it is public: nothing but reading goes to a member's runtime for them. */
  readsAsPublic: boolean;
  mayPush: boolean;
};

/** The project `ref` names, if `userId` may read it. */
async function findReadable(
  db: D1Database,
  ref: { id: string } | { owner: string; slug: string },
  userId: string,
): Promise<Readable | null> {
  const project = await findReadableProject(db, ref, userId);
  return project
    ? {
        id: project.id,
        name: project.name,
        fullName: project.fullName,
        connectionId: project.connectionId,
        readsAsPublic: project.role === 'public',
        mayPush: project.role === 'edit',
      }
    : null;
}

/**
 * A runtime that may read `target` for `userId`: the project account's runtime, scoped to this one project
 * read-only when `userId` reads it as a public project rather than as a member of its account.
 */
export async function readerRuntime(
  request: Request,
  env: Env,
  userId: string,
  target: Pick<Readable, 'id' | 'connectionId' | 'readsAsPublic'>,
) {
  if (!target.readsAsPublic) {
    return accountRuntimeFor(request, env, userId, target.connectionId);
  }
  const publicSubject = sharedCapabilitySubject({ projectId: target.id, role: 'view', userId });
  return accountRuntimeFor(request, env, userId, target.connectionId, {
    subject: publicSubject,
    requireMember: false,
  });
}

/** A read token for one import; `tokenId` revokes it (a runtime from before it was revoked sends none). */
const readAccessSchema = z.object({
  url: z.string(),
  authorization: z.string(),
  branch: z.string(),
  tokenId: z.optional(z.string()),
});

/**
 * A copy of `source` (which `userId` may read) as a project in the account `connectionId` is. Answers the new one's
 * id, its chat, and its full name.
 */
async function copyReadable(
  request: Request,
  env: Env,
  args: { userId: string; source: Readable; connectionId: string; name: string },
): Promise<{ projectId: string; initialId: string; fullName: string | null } | { refusal: string; status: number }> {
  const reader = await readerRuntime(request, env, args.userId, args.source);
  if ('refusal' in reader) {
    return reader;
  }
  const origin = publicOrigin(request);
  const readAnswer = await fetchAccountRuntime(reader, new URL('/v1/projects/read-access', reader.endpoint), {
    method: 'POST',
    headers: { authorization: `Bearer ${reader.token}`, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ orgProjectId: args.source.id }),
  });
  const access = readAccessSchema.safeParse(await readAnswer.json().catch(() => null));
  if (!readAnswer.ok || !access.success) {
    return { refusal: 'It couldn’t be read just now. Try again.', status: 502 };
  }
  const { tokenId, ...from } = access.data;
  try {
    const copied = await copyFrom(request, env, { ...args, from });
    if (!('refusal' in copied)) {
      // A copy of a posted project counts on its post, and its author is told.
      await recordCopy(env.DB, { sourceProjectId: args.source.id, copierId: args.userId }).catch(() => undefined);
    }
    return copied;
  } finally {
    // The token was for this one copy, made or not: the copier's runtime, in their own account, read with it.
    if (tokenId) {
      await fetchAccountRuntime(reader, new URL('/v1/read-access/revoke', reader.endpoint), {
        method: 'POST',
        headers: { authorization: `Bearer ${reader.token}`, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ orgProjectId: args.source.id, tokenId }),
      })
        .then((answer) => answer.body?.cancel())
        .catch(() => undefined);
    }
  }
}

/** The copier's runtime makes the copy of `source`, reading it where `from` says, with the token it carries. */
async function copyFrom(
  request: Request,
  env: Env,
  args: {
    userId: string;
    source: Readable;
    connectionId: string;
    name: string;
    from: { url: string; authorization: string; branch: string };
  },
): Promise<{ projectId: string; initialId: string; fullName: string | null } | { refusal: string; status: number }> {
  const target = await accountRuntimeFor(request, env, args.userId, args.connectionId);
  if ('refusal' in target) {
    return target;
  }
  const copyAnswer = await fetchAccountRuntime(target, new URL('/v1/projects/copy', target.endpoint), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${target.token}`,
      origin: publicOrigin(request),
      'content-type': 'application/json',
    },
    body: JSON.stringify({ name: args.name, copiedFrom: args.source.id, source: args.from }),
  });
  const answered: unknown = await copyAnswer.json().catch(() => null);
  const copied = z.object({ projectId: z.string(), initialId: z.string() }).safeParse(answered);
  if (!copyAnswer.ok || !copied.success) {
    const failure = z.object({ error: z.string() }).safeParse(answered);
    return {
      refusal: failure.success ? failure.data.error : 'The copy could not be made. Try again.',
      status: copyAnswer.ok ? 502 : copyAnswer.status,
    };
  }
  const { projectId, initialId } = copied.data;
  const made = await findAccessibleProject(env.DB, projectId, args.userId);
  return { projectId, initialId, fullName: made?.fullName ?? null };
}

const browserCopySchema = z.strictObject({
  projectId: z.uuid(),
  name: z.optional(z.string().check(z.trim(), z.maxLength(80))),
});

/** `POST /api/projects/copy`: a copy of a project the person may read, in the account they're working in now. */
export function copyProjectAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const body = await readJsonRequest(request, browserCopySchema, 'Choose the project to copy.');
    if ('response' in body) {
      return body.response;
    }
    if (await findDefaultPlatformBackend(env.DB, env)) {
      await ensureFreeTrialStarted(env.DB, env, session.user.id).catch(() => undefined);
      const gate = await assertCanCreateProject(env.DB, env, session.user.id);
      if (!gate.allowed) {
        return Response.json({ error: gate.error, code: gate.code }, { status: gate.status });
      }
    }
    let connectionId = session.context?.connectionId ?? null;
    if (!connectionId) {
      const ensured = await ensureManagedUserSpace(env.DB, env, session.user.id);
      connectionId = ensured?.connectionId ?? null;
    }
    if (!connectionId) {
      return Response.json({ error: 'GhostBuild hosting is not ready yet. Try again shortly.' }, { status: 503 });
    }
    const source = await findReadable(env.DB, { id: body.data.projectId }, session.user.id);
    if (!source) {
      return Response.json({ error: 'That project isn’t one you can copy.' }, { status: 404 });
    }
    const copied = await copyReadable(request, env, {
      userId: session.user.id,
      source,
      connectionId,
      name: body.data.name || source.name,
    });
    return 'refusal' in copied
      ? Response.json({ error: copied.refusal }, { status: copied.status })
      : Response.json(copied, { status: 201 });
  });
}

/** A copy, made now in the account `connectionId`, of a project `userId` asked to copy before they had one. */
export async function copyProjectFor(
  request: Request,
  env: Env,
  args: { userId: string; projectId: string; connectionId: string; name: string },
): Promise<{ projectId: string; initialId: string; fullName: string | null } | { refusal: string; status: number }> {
  const source = await findReadable(env.DB, { id: args.projectId }, args.userId);
  if (!source) {
    return { refusal: 'That project isn’t one you can copy any more.', status: 404 };
  }
  return copyReadable(request, env, {
    userId: args.userId,
    source,
    connectionId: args.connectionId,
    name: args.name || source.name,
  });
}

const commandLineCopySchema = z.strictObject({
  project: z.uuid(),
  name: z.optional(z.string().check(z.trim(), z.maxLength(80))),
  account: z.optional(z.string().check(z.maxLength(120))),
});

/** `POST /api/command-line/projects/copy`: `cloudchef repo fork`, into Personal or a named team's account. */
export async function commandLineCopyProjectAction({
  request,
  env,
}: {
  request: Request;
  env: Env;
}): Promise<Response> {
  const userId = await tokenUser(request, env);
  if (!userId) {
    return Response.json({ error: 'Run ghostbuild auth login.' }, { status: 401 });
  }
  const body = await readJsonRequest(request, commandLineCopySchema, 'Name the project to copy.');
  if ('response' in body) {
    return body.response;
  }
  const source = await findReadable(env.DB, { id: body.data.project }, userId);
  if (!source) {
    return Response.json({ error: 'That project isn’t one you can copy.' }, { status: 404 });
  }
  const context = await creatableAccountNamed(request, env, userId, body.data.account ?? PERSONAL_WORKSPACE_NAME);
  if ('error' in context) {
    return Response.json({ error: context.error }, { status: context.status });
  }
  const copied = await copyReadable(request, env, {
    userId,
    source,
    connectionId: context.connectionId,
    name: body.data.name || source.name,
  });
  if ('refusal' in copied) {
    return Response.json({ error: copied.refusal }, { status: copied.status });
  }
  return Response.json(
    {
      project: {
        id: copied.projectId,
        name: body.data.name || source.name,
        fullName: copied.fullName,
        gitUrl: gitUrl(publicOrigin(request), { id: copied.projectId, fullName: copied.fullName }),
      },
    },
    { status: 201 },
  );
}

/**
 * Resolves the space where the user can create or remix projects (`Personal`, or a named team space).
 * Automatically provisions the user's managed personal space on first use.
 */
async function creatableAccountNamed(_request: Request, env: Env, userId: string, name: string) {
  if (await findDefaultPlatformBackend(env.DB, env)) {
    await ensureFreeTrialStarted(env.DB, env, userId).catch(() => undefined);
    const gate = await assertCanCreateProject(env.DB, env, userId);
    if (!gate.allowed) {
      return { status: gate.status, error: gate.error };
    }
  }
  await ensureManagedUserSpace(env.DB, env, userId);
  const contexts = await listWorkspaceContexts(env.DB, userId);
  const creatable = contexts.filter((option) => option.role === 'admin');
  const context = creatable.find((option) => workspaceName(option) === name);
  if (context) {
    return context;
  }
  if (creatable.length === 0) {
    return {
      status: 503,
      error: 'GhostBuild hosting is warming up. Try again in a moment.',
    };
  }
  const names = creatable.map((option) => workspaceName(option));
  return { status: 404, error: `No space named ${name}. Yours: ${names.join(', ')}.` };
}

const safetyScanResponseSchema = z.object({
  commit: z.nullable(z.string()),
  ok: z.boolean(),
  complete: z.optional(z.boolean()),
  skippedFiles: z.optional(z.int().check(z.nonnegative())),
  findings: z.array(
    z.object({
      path: z.string(),
      line: z.nullable(z.int().check(z.positive())),
      kind: z.enum(['secret_file', 'secret_value']),
      label: z.string(),
    }),
  ),
});

/**
 * Runs the repository secret & `.env` scan in the project's account runtime. Returns `unavailable` if the project has
 * no repository yet or its account runtime cannot be reached, and `incomplete` when the scanner ran but could not
 * cover every eligible file.
 */
export async function scanProjectSafety(
  request: Request,
  env: Env,
  userId: string,
  project: { id: string; connectionId: string; repo: string | null },
): Promise<{
  status: 'ok' | 'warning' | 'incomplete' | 'unavailable';
  findings: SecretFinding[];
  skippedFiles?: number;
}> {
  if (!project.repo) {
    return { status: 'ok', findings: [] };
  }
  const runtime = await accountRuntimeFor(request, env, userId, project.connectionId);
  if ('refusal' in runtime) {
    return { status: 'unavailable', findings: [] };
  }
  try {
    const target = new URL('/v1/projects/safety-scan', runtime.endpoint);
    target.searchParams.set('project', project.id);
    const answer = await fetchAccountRuntime(runtime, target, {
      headers: { authorization: `Bearer ${runtime.token}`, origin: publicOrigin(request) },
      signal: AbortSignal.timeout(SAFETY_SCAN_TIMEOUT_MS),
    });
    if (!answer.ok) {
      return { status: 'unavailable', findings: [] };
    }
    const parsed = safetyScanResponseSchema.safeParse(await answer.json().catch(() => null));
    if (!parsed.success) {
      return { status: 'unavailable', findings: [] };
    }
    const incomplete = parsed.data.complete === false || (!parsed.data.ok && parsed.data.findings.length === 0);
    const skippedFiles = parsed.data.skippedFiles ?? 0;
    if (parsed.data.findings.length > 0) {
      if (incomplete) {
        return {
          status: 'warning',
          findings: parsed.data.findings,
          skippedFiles,
        };
      }
      return {
        status: 'warning',
        findings: parsed.data.findings,
      };
    }
    if (incomplete) {
      return {
        status: 'incomplete',
        findings: [],
        skippedFiles,
      };
    }
    return {
      status: 'ok',
      findings: [],
    };
  } catch {
    return { status: 'unavailable', findings: [] };
  }
}

const visibilitySchema = z.strictObject({ projectId: z.uuid(), visibility: z.enum(['private', 'public']) });

type SetVisibilityOutcome =
  { kind: 'ok' } | { kind: 'forbidden' } | { kind: 'blocked'; error: string; findings: SecretFinding[] };

/**
 * A project its manager makes public or private; blocks switching to public if the repository contains committed
 * `.env` files or hardcoded secrets. A project made private keeps its post for members and deletes public media.
 */
async function setVisibility(
  request: Request,
  env: Env,
  userId: string,
  id: string,
  visibility: ProjectVisibility,
  ctx?: ExecutionContext,
): Promise<SetVisibilityOutcome> {
  let managedForCover: { siteUrl: string | null; coverKey: string | null } | null = null;
  if (visibility === 'public') {
    let managed;
    try {
      managed = await requireManagedProject(env.DB, userId, id);
    } catch {
      return { kind: 'forbidden' };
    }
    managedForCover = { siteUrl: managed.siteUrl, coverKey: managed.coverKey };
    if (managed.visibility !== 'public') {
      const scan = await scanProjectSafety(request, env, userId, managed);
      if (scan.status === 'warning' && scan.findings.length > 0) {
        return {
          kind: 'blocked',
          error: `Can’t make this project public yet: ${formatSecretFindingsSummary(scan.findings)}`,
          findings: scan.findings,
        };
      }
      if (scan.status === 'incomplete') {
        return {
          kind: 'blocked',
          error: `Can’t make this project public yet: ${formatIncompleteScanReason(scan.skippedFiles ?? 0)}`,
          findings: scan.findings,
        };
      }
    }
  }
  if (!(await setProjectVisibility(env.DB, { userId, projectId: id, visibility }))) {
    return { kind: 'forbidden' };
  }
  if (visibility === 'public' && managedForCover?.siteUrl && !managedForCover.coverKey) {
    const capture = captureProjectCover(env, { projectId: id, siteUrl: managedForCover.siteUrl }).catch(
      () => undefined,
    );
    if (ctx) {
      ctx.waitUntil(capture);
    }
  }
  return { kind: 'ok' };
}

/** `POST /api/projects/visibility`: the owner of a personal project, or a team's admin, makes it public or private. */
export function setVisibilityAction({
  request,
  env,
  ctx,
}: {
  request: Request;
  env: Env;
  ctx?: ExecutionContext;
}): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const body = await readJsonRequest(request, visibilitySchema, 'Choose public or private.');
    if ('response' in body) {
      return body.response;
    }
    const outcome = await setVisibility(request, env, session.user.id, body.data.projectId, body.data.visibility, ctx);
    if (outcome.kind === 'blocked') {
      return Response.json(
        { error: outcome.error, code: 'secrets_detected', findings: outcome.findings },
        { status: 409 },
      );
    }
    return outcome.kind === 'ok'
      ? Response.json({ visibility: body.data.visibility })
      : Response.json(
          { error: 'Only its owner, or an admin of the space, can change who can see it.' },
          { status: 403 },
        );
  });
}

const commandLineVisibilitySchema = z.strictObject({
  project: z.uuid(),
  visibility: z.enum(['private', 'public']),
});

/** `POST /api/command-line/projects/visibility`: `cloudchef repo edit --visibility`. */
export async function commandLineVisibilityAction({
  request,
  env,
  ctx,
}: {
  request: Request;
  env: Env;
  ctx?: ExecutionContext;
}): Promise<Response> {
  const userId = await tokenUser(request, env);
  if (!userId) {
    return Response.json({ error: 'Run ghostbuild auth login.' }, { status: 401 });
  }
  const body = await readJsonRequest(request, commandLineVisibilitySchema, 'Choose public or private.');
  if ('response' in body) {
    return body.response;
  }
  const outcome = await setVisibility(request, env, userId, body.data.project, body.data.visibility, ctx);
  if (outcome.kind === 'blocked') {
    return Response.json(
      { error: outcome.error, code: 'secrets_detected', findings: outcome.findings },
      { status: 409 },
    );
  }
  return outcome.kind === 'ok'
    ? Response.json({ visibility: body.data.visibility })
    : Response.json({ error: 'Only its owner, or an admin of the space, can change who can see it.' }, { status: 403 });
}

const browserRenameSchema = z.strictObject({
  projectId: z.uuid(),
  name: z.string().check(z.minLength(1), z.maxLength(100)),
});

async function renameProjectResponse(env: Env, userId: string, projectId: string, name: string): Promise<Response> {
  const renamed = await renameProject(env.DB, { userId, projectId, slug: name });
  if (renamed === 'invalid') {
    return Response.json({ error: 'A name is lowercase letters, digits and single dashes.' }, { status: 400 });
  }
  if (renamed === 'forbidden') {
    return Response.json({ error: 'Only its owner, or an admin of the space, can rename it.' }, { status: 403 });
  }
  if (renamed === 'taken') {
    return Response.json({ error: `You already have a project called ${name}.` }, { status: 409 });
  }
  return Response.json(renamed);
}

/** `POST /api/projects/rename`: the owner of a personal project, or a space's admin, changes its address slug. */
export function renameProjectAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  return signedIn(request, env, async ({ session }) => {
    const body = await readJsonRequest(request, browserRenameSchema, 'Choose a new name.');
    if ('response' in body) {
      return body.response;
    }
    return renameProjectResponse(env, session.user.id, body.data.projectId, body.data.name);
  });
}

const commandLineRenameSchema = z.strictObject({
  project: z.uuid(),
  name: z.string().check(z.minLength(1), z.maxLength(100)),
});

/** `POST /api/command-line/projects/rename`: `cloudchef repo rename`. */
export async function commandLineRenameAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const userId = await tokenUser(request, env);
  if (!userId) {
    return Response.json({ error: 'Run ghostbuild auth login.' }, { status: 401 });
  }
  const body = await readJsonRequest(request, commandLineRenameSchema, 'Choose a new name.');
  if ('response' in body) {
    return body.response;
  }
  return renameProjectResponse(env, userId, body.data.project, body.data.name);
}

/**
 * `GET /api/command-line/projects/moved?project=OWNER/NAME`: where a project now is, by any address it has had, for a
 * clone made before a rename. Only one `userId` may read.
 */
export async function commandLineMovedAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const userId = await tokenUser(request, env);
  if (!userId) {
    return Response.json({ error: 'Run ghostbuild auth login.' }, { status: 401 });
  }
  const [owner, slug, ...rest] = (new URL(request.url).searchParams.get('project') ?? '').toLowerCase().split('/');
  const project = owner && slug && rest.length === 0 ? await findReadable(env.DB, { owner, slug }, userId) : null;
  return project?.fullName
    ? Response.json({ fullName: project.fullName })
    : Response.json({ error: 'No such project.' }, { status: 404 });
}

const commandLineDeleteSchema = z.strictObject({
  project: z.uuid(),
});

/** `POST /api/command-line/projects/delete`: `cloudchef repo delete`, deletes a managed project and its Cloudflare resources. */
export async function commandLineDeleteProjectAction({
  request,
  env,
}: {
  request: Request;
  env: Env;
}): Promise<Response> {
  const userId = await tokenUser(request, env);
  if (!userId) {
    return Response.json({ error: 'Run ghostbuild auth login.' }, { status: 401 });
  }
  const body = await readJsonRequest(request, commandLineDeleteSchema, 'Name a project to delete.');
  if ('response' in body) {
    return body.response;
  }
  return deleteManagedProject({
    request,
    env,
    userId,
    projectId: body.data.project,
  });
}

/** `GET /api/explore`: public projects, newest first, for anyone signed in (a session, or a command-line token). */
export async function exploreAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const signedInUser = (await getAuthSession(env, request))?.user.id ?? (await tokenUser(request, env));
  if (!signedInUser) {
    return Response.json({ error: 'Sign in to explore projects.' }, { status: 401 });
  }
  const projects = (await listPublicProjects(env.DB)).map((project) => ({
    id: project.id,
    kind: 'project' as const,
    name: project.name,
    fullName: project.fullName,
    owner: { username: project.fullName?.split('/')[0] ?? null, name: project.authorName ?? 'Someone' },
    siteUrl: project.siteUrl,
    siteFrameable: project.siteFrameable,
    createdAt: new Date(project.createdAt).toISOString(),
    copiedFrom: project.copiedFrom ? { fullName: project.copiedFromFullName } : null,
  }));
  if (new URL(request.url).searchParams.get('format') === 'tsv') {
    return tsv(
      projects.map((project) => [
        project.fullName ?? '-',
        project.name,
        project.owner.name,
        project.siteUrl ?? '-',
        project.id,
      ]),
    );
  }
  return Response.json({ projects }, { headers: { 'Cache-Control': 'no-store' } });
}
