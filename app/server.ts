import {
  acceptProjectInvitationAction,
  addProjectShareAction,
  describeProjectInvitationAction,
  PROJECT_SHARING_ADD_ROUTE,
  PROJECT_SHARING_INVITATION_ROUTE,
  PROJECT_SHARING_PERSON_ROUTE,
  PROJECT_SHARING_ROUTE,
  projectSharingAction,
  setProjectInvitationAction,
  setProjectPersonAction,
  sharedWithMeAction,
} from './server-handlers/project-shares';
import {
  commandLineCreateProjectAction,
  commandLineDeleteProjectAction,
  commandLineGitAction,
  commandLineLogAction,
  commandLineLoginAction,
  commandLineLoginApproveAction,
  commandLineLoginDescribeAction,
  commandLineLoginPollAction,
  commandLineProjectsAction,
  commandLineRerunAction,
  commandLineRunsAction,
  commandLineUserAction,
  createCommandLineTokenAction,
  isCommandLineGitPath,
  listCommandLineTokensAction,
  revokeCommandLineTokenAction,
  renameProjectAction,
  setUsernameAction,
  setVisibilityAction,
  copyProjectAction,
  exploreAction,
  commandLineMovedAction,
  commandLineRenameAction,
  commandLineVisibilityAction,
  commandLineCopyProjectAction,
} from './server-handlers/command-line';
import {
  commandLineBranchDeleteAction,
  commandLineBranchesAction,
  commandLineDomainsAddAction,
  commandLineDomainsDeleteAction,
  commandLineDomainsListAction,
  commandLineLogsAction,
  commandLineSecretsDeleteAction,
  commandLineSecretsListAction,
  commandLineSecretsSetAction,
  commandLineSharesAction,
  commandLineSharesAddAction,
  commandLineSharesRemoveAction,
  commandLineThreadCreateAction,
  commandLineThreadReplyAction,
  commandLineThreadsAction,
  commandLineThreadStateAction,
  PROJECT_DOMAINS_ADD_ROUTE,
  PROJECT_DOMAINS_DELETE_ROUTE,
  PROJECT_DOMAINS_ROUTE,
  PROJECT_HEALTH_ROUTE,
  PROJECT_LOGS_ROUTE,
  PROJECT_SECRETS_DELETE_ROUTE,
  PROJECT_SECRETS_ROUTE,
  PROJECT_SECRETS_SET_ROUTE,
  projectDomainsAction,
  projectDomainsAddAction,
  projectDomainsDeleteAction,
  projectHealthAction,
  projectLogsAction,
  projectSecretsAction,
  projectSecretsDeleteAction,
  projectSecretsSetAction,
} from './server-handlers/project-operations';
import {
  commandLineRewriteMainAction,
  runtimeMainRewriteAction,
  runtimeMainRewrittenAction,
} from './server-handlers/main-rewrite';
import handler from '@tanstack/react-start/server-entry';
import { healthAction } from './server-handlers/health';
import { pruneFunnelEventsBestEffort, telemetryAction } from './server-handlers/telemetry';
import { versionAction } from './server-handlers/version';

export { AccountRuntimeProvisioningWorkflow } from './workflows/account-runtime-provisioning';
import { authSessionAction, signOutAction } from './server-handlers/auth';
import {
  listOrganizationsAction,
  deleteOrganizationAction,
  switchContextAction,
  updateMemberAction,
} from './server-handlers/organizations';
import { completeGoogleSignInAction, GOOGLE_RETURN_PATH, startGoogleSignInAction } from './server-handlers/google-auth';
import {
  runtimeOpenProjectAction,
  runtimeAbandonImportAction,
  runtimeProjectImportedAction,
  runtimeRegisterImportAction,
  runtimeRegisterUploadAction,
  runtimeMainPushedAction,
  runtimeMemberAction,
} from './server-handlers/runtime-projects';
import {
  runtimeDeploymentClaimAction,
  runtimeDeploymentCredentialAction,
  runtimeDeploymentReportAction,
  runtimeDeploymentRetryAction,
} from './server-handlers/runtime-deployments';
import {
  completeGitHubInstallAction,
  disconnectGitHubAction,
  GITHUB_RETURN_PATH,
  listGitHubRepositoriesAction,
  startGitHubAccountReuseAction,
  startGitHubInstallAction,
} from './server-handlers/github-projects';
import {
  createProjectAction,
  importProjectAction,
  listMyProjectsAction,
  listProjectMainChangesAction,
  PROJECT_ARCHIVE_ROUTE,
  PROJECT_BLOB_ROUTE,
  PROJECT_BRANCH_DELETE_ROUTE,
  PROJECT_BRANCHES_ROUTE,
  PROJECT_COMMIT_DIFF_ROUTE,
  PROJECT_COMMITS_ROUTE,
  PROJECT_COVER_ROUTE,
  PROJECT_DEPLOY_LOG_ROUTE,
  PROJECT_DEPLOY_RETRY_ROUTE,
  PROJECT_DEPLOYMENTS_ROUTE,
  PROJECT_DESCRIPTION_ROUTE,
  PROJECT_MAIN_CHANGES_ROUTE,
  PROJECT_PIN_ROUTE,
  PROJECT_RESTORE_ROUTE,
  PROJECT_TAB_BUILD_ROUTE,
  PROJECT_TREE_ROUTE,
  projectArchiveAction,
  projectBlobAction,
  projectBranchesAction,
  projectCommitDiffAction,
  projectCommitsAction,
  projectDeleteBranchAction,
  projectDeployLogAction,
  projectDeploymentsAction,
  projectDeployRetryAction,
  projectRestoreAction,
  projectTabBuildAction,
  projectRoute,
  projectTreeAction,
  setProjectCoverAction,
  setProjectDescriptionAction,
  setProjectPinAction,
  uploadProjectAction,
} from './server-handlers/projects';
import { deleteAccountAction } from './server-handlers/account-deletion';
import { exportAccountAction } from './server-handlers/account-export';
import {
  deleteProjectAction,
  projectDeletionPreviewAction,
  runtimeDeletableProjectAction,
} from './server-handlers/project-deletion';
import {
  billingCheckoutAction,
  billingConfirmAction,
  billingPortalAction,
  billingStatusAction,
  billingWebhookAction,
  operatorAddInviteAction,
  operatorListInvitesAction,
  operatorRemoveInviteAction,
} from './server-handlers/billing';
import {
  mcpOptionsAction,
  mcpCorsHeaders,
  oauthApproveAuthorizeAction,
  oauthAuthorizationServerMetadataAction,
  oauthDescribeAuthorizeAction,
  oauthProtectedResourceMetadataAction,
  oauthRegisterAction,
  oauthTokenAction,
} from './server-handlers/mcp-oauth';
import { mcpAction, mcpServerCardAction } from './server-handlers/mcp';
import llmsGuideMarkdown from '../public/llms.txt?raw';
import * as showcase from './server-handlers/showcase';
import { pruneCloudflareAuthDataBestEffort } from './lib/cloudflare/data/cloudflare-auth-retention.server';
import { retireEmptySpacesBestEffort } from './lib/.server/cloudflare/retire-spaces';
import { sweepAccountRuntimesBestEffort } from './lib/.server/cloudflare/account-runtime-sweep';
import { sweepHostingTrialsBestEffort } from './lib/.server/hosting';
import { sweepManagedHostingUsageBestEffort } from './lib/.server/hosting/usage-monitor';
import {
  backfillMissingCoversBestEffort,
  isCoverMediaPath,
  serveProjectCover,
} from './lib/.server/showcase/cover-media';
import { CSP_NONCE_REQUEST_HEADER } from './lib/csp-nonce';
import { hasAuthSessionCookie } from './lib/.server/auth';
import { encodeGoogleAdsConfig, type GoogleAdsPublicConfig } from './lib/google-ads';
import { readGoogleAdsConfig } from './lib/.server/google-ads';
import { sha256Hex } from './lib/hex-digest';

const APPLICATION_CSP_BASELINE = "base-uri 'self'; frame-ancestors 'none'; object-src 'none'; form-action 'self'";
const HSTS_MAX_AGE_SECONDS = 31_536_000;
const PRODUCTION_HOSTNAME = 'ghostbuild.dev';
const RETIRED_HOSTNAMES = new Set(['www.ghostbuild.dev', 'cloudchef.build', 'www.cloudchef.build']);

/**
 * Non-browser machine endpoints kept working directly on legacy `cloudchef.build` so existing git remotes,
 * CLI installs, live account runtimes, webhooks, and in-flight OAuth returns never lose Authorization headers
 * across a cross-origin redirect.
 */
function shouldBypassLegacyHostRedirect(pathname: string): boolean {
  return (
    isRuntimeRoute(pathname) ||
    pathname.startsWith('/api/command-line/') ||
    isCommandLineGitPath(pathname) ||
    pathname === '/mcp' ||
    pathname === '/mcp/' ||
    pathname.startsWith('/.well-known/mcp') ||
    pathname.startsWith('/.well-known/oauth-') ||
    pathname.startsWith('/.well-known/openid-configuration') ||
    pathname === '/oauth/register' ||
    pathname === '/oauth/token' ||
    pathname === '/api/version' ||
    pathname === '/api/health' ||
    pathname === '/api/billing/webhook' ||
    pathname === GOOGLE_RETURN_PATH ||
    pathname === GITHUB_RETURN_PATH
  );
}

const GOOGLE_ADS_CONNECT_SOURCES =
  'https://www.google-analytics.com https://analytics.google.com https://www.googleadservices.com https://googleads.g.doubleclick.net https://ad.doubleclick.net https://www.google.com https://pagead2.googlesyndication.com';

function applyContentSecurityPolicy(headers: Headers, nonce?: string, googleAdsEnabled = false) {
  const connectSrc = googleAdsEnabled ? `connect-src 'self' ${GOOGLE_ADS_CONNECT_SOURCES}` : "connect-src 'self'";
  const applicationPolicy = nonce
    ? [
        "default-src 'self'",
        `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https:",
        "media-src 'self' blob:",
        "font-src 'self' data:",
        connectSrc,
        "frame-src 'self' https:",
        "worker-src 'self' blob:",
        "manifest-src 'self'",
        APPLICATION_CSP_BASELINE,
      ].join('; ')
    : APPLICATION_CSP_BASELINE;
  headers.set('Content-Security-Policy', applicationPolicy);
}

function googleAdsHeadMarkup(config: GoogleAdsPublicConfig, nonce: string): string {
  const initLines = [
    'window.dataLayer=window.dataLayer||[];',
    'function gtag(){window.dataLayer.push(arguments);}',
    'window.gtag=gtag;',
    "gtag('js',new Date());",
    `gtag('config',${JSON.stringify(config.id)});`,
  ];
  if (config.signupLabel) {
    const sendTo = JSON.stringify(`${config.id}/${config.signupLabel}`);
    initLines.push(
      `(function(){try{var u=new URL(window.location.href);if(u.searchParams.get("welcome")==="1"){if(window.sessionStorage.getItem("ghostbuild:ads-signup-sent")!=="1"){window.sessionStorage.setItem("ghostbuild:ads-signup-sent","1");gtag("event","conversion",{send_to:${sendTo}});}u.searchParams.delete("welcome");window.history.replaceState(window.history.state,"",u.pathname+u.search+u.hash);}}catch(e){}})();`,
    );
  }
  const encodedMeta = encodeGoogleAdsConfig(config);
  const tagUrl = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(config.id)}`;
  return `<meta name="ghostbuild-ads" content="${encodedMeta}"><script async nonce="${nonce}" src="${tagUrl}"></script><script nonce="${nonce}">${initLines.join('')}</script>`;
}

const AGENT_DISCOVERY_LINK_HEADER = [
  '</llms.txt>; rel="describedby"; type="text/markdown"',
  '</cli/SKILL.md>; rel="service-doc"; type="text/markdown"',
  '</.well-known/mcp/server-card.json>; rel="service-desc"; type="application/json"',
  '</mcp>; rel="https://modelcontextprotocol.io/rel/mcp-server"',
].join(', ');

/** True when a client explicitly requests Markdown (e.g. `Accept: text/markdown`) rather than HTML. */
function prefersMarkdownResponse(request: Request): boolean {
  const accept = request.headers.get('accept')?.toLowerCase() ?? '';
  if (!accept.includes('text/markdown')) {
    return false;
  }
  const mdIdx = accept.indexOf('text/markdown');
  const htmlIdx = accept.indexOf('text/html');
  return htmlIdx === -1 || mdIdx < htmlIdx;
}

function withApplicationSecurityHeaders(
  response: Response,
  pathname: string,
  nonce?: string,
  googleAds: GoogleAdsPublicConfig | null = null,
  hasSessionCookie?: boolean,
) {
  const headers = new Headers(response.headers);
  const isHtml = headers.get('Content-Type')?.toLowerCase().includes('text/html') ?? false;
  applyContentSecurityPolicy(headers, isHtml ? nonce : undefined, googleAds !== null);
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Strict-Transport-Security', `max-age=${HSTS_MAX_AGE_SECONDS}`);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  if (isHtml) {
    headers.set('Link', AGENT_DISCOVERY_LINK_HEADER);
    if (pathname === '/') {
      headers.append('Vary', 'Accept');
    }
  }
  if (pathname === GOOGLE_RETURN_PATH || pathname === GITHUB_RETURN_PATH) {
    headers.set('Cache-Control', 'no-store');
    headers.set('Pragma', 'no-cache');
  } else if (isHtml) {
    // A cached document can reference hashed assets from a deployment that is
    // no longer current. Always revalidate navigations while immutable assets
    // remain cacheable by their content hash.
    headers.set('Cache-Control', 'no-store');
  } else if (pathname.startsWith('/api/') && !headers.has('Cache-Control')) {
    headers.set('Cache-Control', 'no-store');
  }

  const wrapped = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  if (isHtml && 'HTMLRewriter' in globalThis) {
    let headMarkup = '';
    if (hasSessionCookie !== undefined) {
      headMarkup += `<meta name="ghostbuild-session-hint" content="${hasSessionCookie ? '1' : '0'}">`;
    }
    if (nonce && googleAds) {
      headMarkup += googleAdsHeadMarkup(googleAds, nonce);
    }
    if (headMarkup) {
      return new HTMLRewriter()
        .on('head', {
          element(el) {
            el.append(headMarkup, { html: true });
          },
        })
        .transform(wrapped);
    }
  }
  return wrapped;
}

type RouteHandler = (args: { request: Request; env: Env; ctx?: ExecutionContext }) => Response | Promise<Response>;

/** Each exact path's one method and its handler. */
const exactRoutes = new Map<string, readonly ['GET' | 'POST', RouteHandler]>(
  Object.entries({
    '/api/health': ['GET', healthAction],
    '/api/auth/session': ['GET', authSessionAction],
    '/api/auth/sign-out': ['POST', signOutAction],
    '/api/auth/google/start': ['POST', startGoogleSignInAction],
    '/api/organizations/github/start': ['POST', startGitHubInstallAction],
    '/api/organizations/github/reuse': ['POST', startGitHubAccountReuseAction],
    '/api/organizations/github/disconnect': ['POST', disconnectGitHubAction],
    '/api/organizations/github/repositories': ['GET', listGitHubRepositoriesAction],
    [PROJECT_MAIN_CHANGES_ROUTE]: ['GET', listProjectMainChangesAction],
    [PROJECT_COMMITS_ROUTE]: ['GET', projectCommitsAction],
    [PROJECT_TREE_ROUTE]: ['GET', projectTreeAction],
    [PROJECT_BLOB_ROUTE]: ['GET', projectBlobAction],
    [PROJECT_BRANCHES_ROUTE]: ['GET', projectBranchesAction],
    [PROJECT_BRANCH_DELETE_ROUTE]: ['POST', projectDeleteBranchAction],
    [PROJECT_COMMIT_DIFF_ROUTE]: ['GET', projectCommitDiffAction],
    [PROJECT_DESCRIPTION_ROUTE]: ['POST', setProjectDescriptionAction],
    [PROJECT_COVER_ROUTE]: ['POST', setProjectCoverAction],
    [PROJECT_PIN_ROUTE]: ['POST', setProjectPinAction],
    [PROJECT_ARCHIVE_ROUTE]: ['GET', projectArchiveAction],
    [PROJECT_DEPLOYMENTS_ROUTE]: ['GET', projectDeploymentsAction],
    [PROJECT_DEPLOY_LOG_ROUTE]: ['GET', projectDeployLogAction],
    [PROJECT_DEPLOY_RETRY_ROUTE]: ['POST', projectDeployRetryAction],
    [PROJECT_TAB_BUILD_ROUTE]: ['POST', projectTabBuildAction],
    [PROJECT_RESTORE_ROUTE]: ['POST', projectRestoreAction],
    [PROJECT_SHARING_ROUTE]: ['GET', projectSharingAction],
    [PROJECT_SHARING_ADD_ROUTE]: ['POST', addProjectShareAction],
    [PROJECT_SHARING_PERSON_ROUTE]: ['POST', setProjectPersonAction],
    [PROJECT_SHARING_INVITATION_ROUTE]: ['POST', setProjectInvitationAction],
    [PROJECT_SECRETS_ROUTE]: ['GET', projectSecretsAction],
    [PROJECT_SECRETS_SET_ROUTE]: ['POST', projectSecretsSetAction],
    [PROJECT_SECRETS_DELETE_ROUTE]: ['POST', projectSecretsDeleteAction],
    [PROJECT_DOMAINS_ROUTE]: ['GET', projectDomainsAction],
    [PROJECT_DOMAINS_ADD_ROUTE]: ['POST', projectDomainsAddAction],
    [PROJECT_DOMAINS_DELETE_ROUTE]: ['POST', projectDomainsDeleteAction],
    [PROJECT_LOGS_ROUTE]: ['GET', projectLogsAction],
    [PROJECT_HEALTH_ROUTE]: ['GET', projectHealthAction],
    '/api/projects/create': ['POST', createProjectAction],
    '/api/projects/shared': ['GET', sharedWithMeAction],
    '/api/projects/import': ['POST', importProjectAction],
    '/api/projects/upload': ['POST', uploadProjectAction],
    '/api/project-invitations/describe': ['POST', describeProjectInvitationAction],
    '/api/project-invitations/accept': ['POST', acceptProjectInvitationAction],
    '/api/cloudflare/runtime-projects/open': ['POST', runtimeOpenProjectAction],
    '/api/cloudflare/runtime-projects/imported': ['POST', runtimeProjectImportedAction],
    '/api/cloudflare/runtime-projects/abandon-import': ['POST', runtimeAbandonImportAction],
    '/api/cloudflare/runtime-projects/register-import': ['POST', runtimeRegisterImportAction],
    '/api/cloudflare/runtime-projects/register-upload': ['POST', runtimeRegisterUploadAction],
    '/api/cloudflare/runtime-projects/deployments/claim': ['POST', runtimeDeploymentClaimAction],
    '/api/cloudflare/runtime-projects/deployments/retry': ['POST', runtimeDeploymentRetryAction],
    '/api/cloudflare/runtime-projects/deployments/report': ['POST', runtimeDeploymentReportAction],
    '/api/cloudflare/runtime-projects/deployments/credential': ['POST', runtimeDeploymentCredentialAction],
    '/api/cloudflare/runtime-projects/deletable': ['POST', runtimeDeletableProjectAction],
    '/api/cloudflare/runtime-projects/main-rewrite': ['POST', runtimeMainRewriteAction],
    '/api/cloudflare/runtime-projects/main-rewritten': ['POST', runtimeMainRewrittenAction],
    '/api/cloudflare/runtime-projects/main-pushed': ['POST', runtimeMainPushedAction],
    '/api/cloudflare/runtime-projects/member': ['POST', runtimeMemberAction],
    '/api/org-projects': ['GET', listMyProjectsAction],
    [GITHUB_RETURN_PATH]: ['GET', completeGitHubInstallAction],
    '/api/organizations': ['GET', listOrganizationsAction],
    '/api/organizations/member': ['POST', updateMemberAction],
    '/api/organizations/delete': ['POST', deleteOrganizationAction],
    '/api/context': ['POST', switchContextAction],
    [GOOGLE_RETURN_PATH]: ['GET', completeGoogleSignInAction],
    '/api/account/delete': ['POST', deleteAccountAction],
    '/api/account/export': ['POST', exportAccountAction],
    '/.well-known/oauth-protected-resource': ['GET', oauthProtectedResourceMetadataAction],
    '/.well-known/oauth-protected-resource/mcp': ['GET', oauthProtectedResourceMetadataAction],
    '/.well-known/oauth-authorization-server': ['GET', oauthAuthorizationServerMetadataAction],
    '/.well-known/oauth-authorization-server/mcp': ['GET', oauthAuthorizationServerMetadataAction],
    '/.well-known/openid-configuration': ['GET', oauthAuthorizationServerMetadataAction],
    '/.well-known/openid-configuration/mcp': ['GET', oauthAuthorizationServerMetadataAction],
    '/.well-known/mcp/server-card.json': ['GET', mcpServerCardAction],
    '/.well-known/mcp.json': ['GET', mcpServerCardAction],
    '/oauth/register': ['POST', oauthRegisterAction],
    '/oauth/token': ['POST', oauthTokenAction],
    '/api/oauth/authorize/describe': ['GET', oauthDescribeAuthorizeAction],
    '/api/oauth/authorize/approve': ['POST', oauthApproveAuthorizeAction],
    '/api/billing/status': ['GET', billingStatusAction],
    '/api/billing/checkout': ['POST', billingCheckoutAction],
    '/api/billing/confirm': ['POST', billingConfirmAction],
    '/api/billing/portal': ['POST', billingPortalAction],
    '/api/billing/webhook': ['POST', billingWebhookAction],
    '/api/operator/invites': ['GET', operatorListInvitesAction],
    '/api/operator/invites/add': ['POST', operatorAddInviteAction],
    '/api/operator/invites/remove': ['POST', operatorRemoveInviteAction],
    '/api/version': ['GET', versionAction],
    '/api/t': ['POST', telemetryAction],
    '/api/command-line/projects': ['GET', commandLineProjectsAction],
    '/api/command-line/projects/create': ['POST', commandLineCreateProjectAction],
    '/api/command-line/runs': ['GET', commandLineRunsAction],
    '/api/command-line/runs/rerun': ['POST', commandLineRerunAction],
    '/api/command-line/user': ['GET', commandLineUserAction],
    '/api/profile/username': ['POST', setUsernameAction],
    '/api/projects/visibility': ['POST', setVisibilityAction],
    '/api/projects/rename': ['POST', renameProjectAction],
    '/api/projects/copy': ['POST', copyProjectAction],
    '/api/projects/delete/preview': ['POST', projectDeletionPreviewAction],
    '/api/projects/delete': ['POST', deleteProjectAction],
    '/api/explore': ['GET', exploreAction],
    '/api/command-line/projects/visibility': ['POST', commandLineVisibilityAction],
    '/api/command-line/projects/rename': ['POST', commandLineRenameAction],
    '/api/command-line/projects/delete': ['POST', commandLineDeleteProjectAction],
    '/api/command-line/projects/moved': ['GET', commandLineMovedAction],
    '/api/command-line/projects/copy': ['POST', commandLineCopyProjectAction],
    '/api/command-line/projects/rewrite-main': ['POST', commandLineRewriteMainAction],
    '/api/command-line/branches': ['GET', commandLineBranchesAction],
    '/api/command-line/branches/delete': ['POST', commandLineBranchDeleteAction],
    '/api/command-line/secrets': ['GET', commandLineSecretsListAction],
    '/api/command-line/secrets/set': ['POST', commandLineSecretsSetAction],
    '/api/command-line/secrets/delete': ['POST', commandLineSecretsDeleteAction],
    '/api/command-line/domains': ['GET', commandLineDomainsListAction],
    '/api/command-line/domains/add': ['POST', commandLineDomainsAddAction],
    '/api/command-line/domains/delete': ['POST', commandLineDomainsDeleteAction],
    '/api/command-line/logs': ['GET', commandLineLogsAction],
    '/api/command-line/threads': ['GET', commandLineThreadsAction],
    '/api/command-line/threads/create': ['POST', commandLineThreadCreateAction],
    '/api/command-line/threads/reply': ['POST', commandLineThreadReplyAction],
    '/api/command-line/threads/state': ['POST', commandLineThreadStateAction],
    '/api/command-line/shares': ['GET', commandLineSharesAction],
    '/api/command-line/shares/add': ['POST', commandLineSharesAddAction],
    '/api/command-line/shares/remove': ['POST', commandLineSharesRemoveAction],
    '/api/command-line/login': ['POST', commandLineLoginAction],
    '/api/command-line/login/poll': ['POST', commandLineLoginPollAction],
    '/api/command-line/login/describe': ['GET', commandLineLoginDescribeAction],
    '/api/command-line/login/approve': ['POST', commandLineLoginApproveAction],
    '/api/command-line/log': ['GET', commandLineLogAction],
    '/api/settings/command-line-tokens': ['GET', listCommandLineTokensAction],
    '/api/settings/command-line-tokens/create': ['POST', createCommandLineTokenAction],
    '/api/settings/command-line-tokens/revoke': ['POST', revokeCommandLineTokenAction],
    '/api/showcase/viewer': ['GET', showcase.viewerAction],
    '/api/showcase/explore': ['GET', showcase.exploreProjectsAction],
    '/api/showcase/like': ['POST', showcase.toggleLikeAction],
    '/api/showcase/follow': ['POST', showcase.toggleFollowAction],
    '/api/showcase/person': ['GET', showcase.personPageAction],
    '/api/showcase/threads': ['GET', showcase.threadsAction],
    '/api/showcase/post': ['GET', showcase.postByAddressAction],
    '/api/showcase/threads/replies': ['GET', showcase.repliesAction],
    '/api/showcase/threads/state': ['POST', showcase.threadStateAction],
    '/api/showcase/post-copies': ['GET', showcase.copiesAction],
    '/api/showcase/comments/add': ['POST', showcase.addCommentAction],
    '/api/showcase/comments/delete': ['POST', showcase.deleteCommentAction],
    '/api/showcase/report': ['POST', showcase.reportAction],
    '/api/showcase/profile': ['POST', showcase.profileAction],
    '/api/showcase/notifications': ['GET', showcase.notificationsAction],
    '/api/showcase/notifications/read': ['POST', showcase.readNotificationsAction],
    '/api/showcase/copies': ['GET', showcase.waitingCopiesAction],
    '/api/showcase/copies/wait': ['POST', showcase.waitingCopyAction],
    '/api/showcase/copies/make': ['POST', showcase.makeWaitingCopyAction],
    '/api/showcase/copies/forget': ['POST', showcase.forgetWaitingCopyAction],
    '/api/showcase/operator': ['GET', showcase.operatorAction],
    '/api/showcase/reports': ['GET', showcase.listReportsAction],
    '/api/showcase/reports/decide': ['POST', showcase.decideReportAction],
    '/api/showcase/reports/unpause': ['POST', showcase.unpauseAction],
  }),
);

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext) {
    const url = new URL(request.url);
    const isCanonical = url.hostname === PRODUCTION_HOSTNAME;
    const isRetired = RETIRED_HOSTNAMES.has(url.hostname);
    if (
      (isCanonical && url.protocol !== 'https:') ||
      (isRetired && (url.hostname === `www.${PRODUCTION_HOSTNAME}` || !shouldBypassLegacyHostRedirect(url.pathname)))
    ) {
      url.protocol = 'https:';
      url.hostname = PRODUCTION_HOSTNAME;
      return withApplicationSecurityHeaders(Response.redirect(url, 308), url.pathname);
    }
    const pathname = url.pathname;
    const nonce = crypto.randomUUID();
    const googleAds = readGoogleAdsConfig(env);
    const hasSessionCookie = hasAuthSessionCookie(request);
    return withApplicationSecurityHeaders(
      await routeApplicationRequest(request, env, nonce, pathname, ctx),
      pathname,
      nonce,
      googleAds,
      hasSessionCookie,
    );
  },
  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      Promise.all([
        pruneCloudflareAuthDataBestEffort(env.DB),
        pruneFunnelEventsBestEffort(env.DB, controller.scheduledTime),
        sweepAccountRuntimesBestEffort(env, controller.scheduledTime),
        sweepManagedHostingUsageBestEffort(env, controller.scheduledTime),
        sweepHostingTrialsBestEffort(env, controller.scheduledTime),
        retireEmptySpacesBestEffort(env),
        backfillMissingCoversBestEffort(env),
      ]),
    );
  },
} satisfies ExportedHandler<Env>;

/** The routes account runtimes call with their secret. */
function isRuntimeRoute(pathname: string): boolean {
  return pathname.startsWith('/api/cloudflare/runtime-');
}

/**
 * Whether this caller has made too many runtime calls this minute. The key is a digest of its bearer
 * secret, not its address: every runtime's Worker reaches CloudChef from the same Cloudflare egress, and
 * a caller without a valid secret can't spend a real runtime's allowance.
 */
async function runtimeRateLimited(request: Request, env: Env): Promise<boolean> {
  const digest = await sha256Hex(request.headers.get('Authorization') ?? '');
  const { success } = await env.RUNTIME_RATE_LIMITER.limit({ key: `runtime:${digest.slice(0, 32)}` });
  return !success;
}

const MCP_CORS_PREFLIGHT_PATHS = new Set([
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-authorization-server/mcp',
  '/.well-known/openid-configuration',
  '/.well-known/openid-configuration/mcp',
  '/.well-known/mcp/server-card.json',
  '/.well-known/mcp.json',
  '/oauth/register',
  '/oauth/token',
]);

async function routeApplicationRequest(
  request: Request,
  env: Env,
  nonce: string,
  pathname: string,
  ctx?: ExecutionContext,
): Promise<Response> {
  if (pathname === '/' && request.method === 'GET' && prefersMarkdownResponse(request)) {
    return new Response(llmsGuideMarkdown, {
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
        Vary: 'Accept',
        Link: AGENT_DISCOVERY_LINK_HEADER,
        ...mcpCorsHeaders(),
      },
    });
  }
  if (pathname === '/mcp' || pathname === '/mcp/') {
    return mcpAction({ request, env, ctx });
  }
  if (request.method === 'OPTIONS' && MCP_CORS_PREFLIGHT_PATHS.has(pathname)) {
    return mcpOptionsAction();
  }
  // Visual cover images served straight from R2 with immutable edge caching for public apps.
  if (isCoverMediaPath(pathname)) {
    return serveProjectCover(request, env);
  }
  // git from a person's own computer: its paths name the project, and every request is limited per token.
  if (isCommandLineGitPath(pathname)) {
    return (await runtimeRateLimited(request, env))
      ? new Response('Too many git requests. Try again shortly.\n', { status: 429, headers: { 'Retry-After': '60' } })
      : commandLineGitAction({ request, env });
  }
  // A path naming one project is routed by its pattern; the handler reads the project from the path.
  const route = exactRoutes.get(projectRoute(pathname) ?? pathname);
  if (route) {
    const [method, routeHandler] = route;
    if (request.method !== method) {
      return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: method } });
    }
    try {
      return isRuntimeRoute(pathname) && (await runtimeRateLimited(request, env))
        ? Response.json(
            { error: 'Too many requests from this account runtime. Try again shortly.' },
            { status: 429, headers: { 'Cache-Control': 'no-store', 'Retry-After': '60' } },
          )
        : await routeHandler({ request, env, ctx });
    } catch (error) {
      // A route that threw, such as on a passing D1 or GitHub failure, is answered here so the
      // error still gets the security headers rather than Cloudflare's own error page. No route
      // throws a Response on purpose. Only the route and the error are logged, never the request.
      console.error(
        'A route failed',
        pathname,
        error instanceof Error ? `${error.name}: ${error.message}` : 'not an Error',
      );
      // `internal` tells a runtime this is a crash to retry, not an answer with words of its own.
      return Response.json({ error: 'Something went wrong. Try again.', code: 'internal' }, { status: 500 });
    }
  }

  const headers = new Headers(request.headers);
  headers.set(CSP_NONCE_REQUEST_HEADER, nonce);
  return handler.fetch(new Request(request, { headers }));
}
