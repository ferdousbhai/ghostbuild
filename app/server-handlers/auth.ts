import { clearAuthSessionCookie, deleteAuthSession, getAuthSession } from '~/lib/.server/auth';
import { ensureFreeTrialStarted, ensureManagedUserSpace } from '~/lib/.server/hosting';
import { hasSameOrigin } from '~/lib/.server/request-guards';

export async function authSessionAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  let session = await getAuthSession(env, request);
  if (session && session.context === null && env.DB) {
    const trial = await ensureFreeTrialStarted(env.DB, env, session.user.id).catch(() => null);
    if (trial?.active) {
      const space = await ensureManagedUserSpace(env.DB, env, session.user.id).catch(() => null);
      if (space) {
        session = (await getAuthSession(env, request)) ?? session;
      }
    }
  }
  return Response.json(session, { headers: { 'Cache-Control': 'no-store' } });
}

export async function signOutAction({ request, env }: { request: Request; env: Env }): Promise<Response> {
  if (!hasSameOrigin(request)) {
    return Response.json({ error: 'Invalid request origin.' }, { status: 403 });
  }
  await deleteAuthSession(env, request);
  return new Response(null, {
    status: 204,
    headers: { 'Set-Cookie': clearAuthSessionCookie(request), 'Cache-Control': 'no-store' },
  });
}
