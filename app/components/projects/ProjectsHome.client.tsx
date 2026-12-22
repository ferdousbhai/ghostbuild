import { useEffect, useRef, useState, type ReactNode } from 'react';
import { toast } from '~/lib/toast';
import {
  CopyIcon,
  CounterClockwiseClockIcon,
  DesktopIcon,
  DownloadIcon,
  DrawingPinFilledIcon,
  EyeOpenIcon,
  GitHubLogoIcon,
  LockClosedIcon,
  LockOpen1Icon,
  PersonIcon,
  PlusIcon,
  ReloadIcon,
  TrashIcon,
  UploadIcon,
} from '~/components/ui/inline-icons';
import { Link } from '@tanstack/react-router';
import { Button, buttonClassNames } from '@ui/Button';
import { ConfirmationDialog } from '@ui/ConfirmationDialog';
import { Menu, MenuItem } from '@ui/Menu';
import { authClient, refreshSession } from '~/lib/auth-client';
import { switchAccount } from '~/lib/account-actions.client';
import { confirmBillingCheckout, loadBillingStatus, type BillingStatus } from '~/lib/billing-api';
import { trackGoogleAdsPurchase } from '~/lib/google-ads';
import {
  deleteProject,
  loadDeletionPreview,
  loadTeamProjects,
  setProjectVisibility,
  type ProjectPerson,
  type ProjectVisibility,
  type TeamProject,
} from '~/lib/cloudflare/org-projects.client';
import {
  captureProjectCover,
  downloadProjectArchive,
  openProjectPage,
  retryProjectDeploy,
  setProjectPinned,
} from '~/lib/cloudflare/projects.client';
import { isImportReturn, IMPORT_RETURN_PARAM } from '~/lib/github-app.client';
import { messageOf } from '~/lib/json-request';
import { McpSetupCard } from './McpSetupCard';
import { StartWithAiPrompt } from './AntigravityWalkthrough';
import { CloneDialog } from './CloneDialog.client';
import { CopyProjectDialog } from './CopyProjectDialog.client';
import { DeleteProjectDialog } from './DeleteProjectDialog.client';
import { DeployLogDialog } from './DeployLogDialog.client';
import { ImportFromGitHubDialog } from './ImportFromGitHubDialog.client';
import { deployInProgress, ProjectCard, ProjectCardSkeletons, type CardDeploy } from './ProjectCard';
import { archiveName, ProjectHistoryDialog } from './ProjectHistoryDialog.client';
import { HostingPlanPanel } from '~/components/settings/HostingPlanCard.client';
import { loadSharedWithMe, type SharedWithMe } from '~/lib/cloudflare/project-sharing.client';
import { ShareProjectDialog } from './ShareProjectDialog.client';
import { ShipAppDialog } from './ShipAppDialog.client';
import { UploadZipDialog } from './UploadZipDialog.client';

type OpenDialog =
  | { kind: 'new' }
  | { kind: 'history'; projectId: string; name: string }
  | { kind: 'clone'; projectId: string; name: string; fullName: string | null; canEdit: boolean }
  | { kind: 'share'; project: { id: string; name: string } }
  | { kind: 'import' }
  | { kind: 'upload' }
  | { kind: 'copy'; project: { id: string; name: string } }
  | { kind: 'make-public'; name: string; makePublic: () => void }
  | { kind: 'delete'; project: TeamProject; connection: ConnectionProjects }
  | { kind: 'deploy-log'; orgProjectId: string; deploymentId: string; name: string; live?: boolean };

function readPendingCheckoutSession(): string | null {
  if (!('window' in globalThis)) {
    return null;
  }
  const params = new URLSearchParams(window.location.search);
  const sessionId = params.get('session_id');
  return params.get('billing') === 'success' && sessionId && /^cs_[A-Za-z0-9_]{8,128}$/.test(sessionId)
    ? sessionId
    : null;
}

/**
 * Signed-in Home: visual grid of the user's own projects plus any projects shared with them.
 */
export function ProjectsHome() {
  const { data: session } = authClient.useSession();
  const context = session?.context ?? null;
  const own = session?.contexts.find((option) => option.personal) ?? null;
  const elsewhere = context !== null && own !== null && context.connectionId !== own.connectionId;
  useEffect(() => {
    if (elsewhere && own) {
      void switchAccount(own.connectionId);
    }
  }, [elsewhere, own]);
  const [confirmingCheckout, setConfirmingCheckout] = useState(() => readPendingCheckoutSession() !== null);
  const [billingBanner, setBillingBanner] = useState<string | null>(null);
  const confirmedCheckout = useRef(false);
  useEffect(() => {
    const sessionId = readPendingCheckoutSession();
    if (!sessionId || confirmedCheckout.current) {
      return undefined;
    }
    confirmedCheckout.current = true;
    let canceled = false;
    const clearQuery = () => {
      const next = new URL(window.location.href);
      next.searchParams.delete('billing');
      next.searchParams.delete('session_id');
      window.history.replaceState(window.history.state, '', `${next.pathname}${next.search}${next.hash}`);
    };
    void confirmBillingCheckout(sessionId)
      .then(async (confirmed) => {
        if (canceled) {
          return;
        }
        if (
          (confirmed.tier === 'starter' || confirmed.tier === 'pro' || confirmed.tier === 'scale') &&
          confirmed.limits.priceMonthlyUsd
        ) {
          trackGoogleAdsPurchase({
            transactionId: sessionId,
            value: confirmed.limits.priceMonthlyUsd,
          });
        }
        await refreshSession();
        if (!canceled) {
          setBillingBanner(
            confirmed.resumedApps && confirmed.resumedApps > 0
              ? `Your ${confirmed.limits.label} plan is active. Your paused app is back online.`
              : confirmed.subscription?.status === 'trialing'
                ? 'Your 7-day Starter trial is active.'
                : `Your ${confirmed.limits.label} plan is active.`,
          );
        }
      })
      .catch(() => {
        if (!canceled) {
          toast.error('Could not confirm checkout yet. Reload in a moment if your plan has not updated.');
        }
      })
      .finally(() => {
        clearQuery();
        if (!canceled) {
          setConfirmingCheckout(false);
        }
      });
    return () => {
      canceled = true;
    };
  }, []);
  const team = context && !context.solo ? context : null;
  const canImport = context !== null && context.role === 'admin';
  const [dialog, setDialog] = useState<OpenDialog | null>(() =>
    isImportReturn(window.location.search) ? { kind: 'import' } : null,
  );
  useEffect(() => {
    if (isImportReturn(window.location.search)) {
      const url = new URL(window.location.href);
      url.searchParams.delete(IMPORT_RETURN_PARAM);
      url.searchParams.delete('github_message');
      window.history.replaceState(window.history.state, '', url);
    }
  }, []);

  const addProject = canImport ? <AddProjectMenu onDialog={setDialog} /> : null;

  return (
    <div className="mx-auto mt-1 grid w-full max-w-6xl gap-10 pb-10">
      {billingBanner ? (
        <div
          role="status"
          className="showcase-card flex flex-wrap items-center justify-between gap-3 border-content-success/30 bg-background-success px-4 py-3 text-xs text-content-success"
        >
          <span>{billingBanner}</span>
          <button
            type="button"
            className="font-medium text-content-secondary hover:text-content-primary"
            onClick={() => setBillingBanner(null)}
          >
            Dismiss
          </button>
        </div>
      ) : null}
      {!confirmingCheckout && context ? <TrialStatusBanner /> : null}
      {confirmingCheckout ? (
        <div
          role="status"
          aria-label="Activating your hosting plan"
          className="showcase-card max-w-2xl px-5 py-4 text-sm text-content-secondary"
        >
          Activating your hosting plan…
        </div>
      ) : context ? (
        team ? (
          <TeamProjects
            orgId={team.orgId}
            admin={team.role === 'admin'}
            heading="Projects"
            action={addProject}
            onDialog={setDialog}
          />
        ) : (
          <OwnProjects action={addProject} onDialog={setDialog} />
        )
      ) : (
        <EmptyProjectsOnboarding hasContext={false} />
      )}
      <SharedWithYou onDialog={setDialog} />
      {dialog?.kind === 'new' ? <ShipAppDialog initialMethod="blank" onClose={() => setDialog(null)} /> : null}
      {dialog?.kind === 'history' ? (
        <ProjectHistoryDialog projectId={dialog.projectId} name={dialog.name} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === 'clone' ? (
        <CloneDialog
          projectId={dialog.projectId}
          name={dialog.name}
          fullName={dialog.fullName}
          canEdit={dialog.canEdit}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === 'share' ? (
        <ShareProjectDialog project={dialog.project} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === 'import' ? (
        <ImportFromGitHubDialog
          orgId={context?.orgId ?? null}
          onOpenProject={openProjectPage}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === 'deploy-log' ? (
        <DeployLogDialog
          orgProjectId={dialog.orgProjectId}
          deploymentId={dialog.deploymentId}
          name={dialog.name}
          live={dialog.live}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === 'copy' ? (
        <CopyProjectDialog project={dialog.project} onOpenProject={openProjectPage} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === 'make-public' ? (
        <ConfirmationDialog
          onClose={() => setDialog(null)}
          onConfirm={() => {
            setDialog(null);
            dialog.makePublic();
          }}
          confirmText="Make public"
          dialogTitle={`Make ${dialog.name} public?`}
          dialogBody={
            <p>
              Anyone can view this project on your profile, see how it’s made, and remix their own copy. Only people you
              invite can edit yours.
            </p>
          }
        />
      ) : null}
      {dialog?.kind === 'delete' ? (
        <DeleteProjectDialog
          name={dialog.project.name}
          preview={() => loadDeletionPreview(dialog.project.id)}
          onDelete={() => deleteProject(dialog.project.id, dialog.project.name)}
          onDeleted={() => {
            dialog.connection.forget(dialog.project);
            setDialog(null);
          }}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === 'upload' ? (
        <UploadZipDialog onOpenProject={openProjectPage} onClose={() => setDialog(null)} />
      ) : null}
    </div>
  );
}

function AddProjectMenu({ onDialog }: { onDialog: (dialog: OpenDialog) => void }) {
  return (
    <Menu
      buttonProps={{
        variant: 'neutral',
        size: 'xs',
        title: 'Add a project',
        icon: <PlusIcon />,
        children: 'Add',
      }}
    >
      <MenuItem action={() => onDialog({ kind: 'new' })}>
        <PlusIcon />
        Blank project
      </MenuItem>
      <MenuItem action={() => onDialog({ kind: 'import' })}>
        <GitHubLogoIcon />
        Import from GitHub
      </MenuItem>
      <MenuItem action={() => onDialog({ kind: 'upload' })}>
        <UploadIcon />
        Upload a ZIP
      </MenuItem>
    </Menu>
  );
}

/** How often the projects list refreshes while any project is being published. */
export const PUBLISHING_REFRESH_MS = 5_000;

function download(projectId: string, name: string) {
  downloadProjectArchive(projectId, archiveName(name)).catch((error) =>
    toast.error(messageOf(error, 'The ZIP could not be downloaded. Try again.')),
  );
}

function OwnProjects({ action, onDialog }: { action: ReactNode; onDialog: (dialog: OpenDialog) => void }) {
  const { data: session } = authClient.useSession();
  const username = session?.user.username ?? null;
  const added = useConnectionProjects(onDialog);
  const [query, setQuery] = useState('');
  const sorted = [...(added.projects ?? [])].sort((a, b) => {
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    return pinDiff !== 0 ? pinDiff : (b.createdAt ?? '').localeCompare(a.createdAt ?? '');
  });
  const normalizedQuery = query.trim().toLowerCase();
  const projects = normalizedQuery
    ? sorted.filter(
        (project) =>
          project.name.toLowerCase().includes(normalizedQuery) ||
          (project.fullName?.toLowerCase().includes(normalizedQuery) ?? false) ||
          (project.description?.toLowerCase().includes(normalizedQuery) ?? false),
      )
    : sorted;
  const hasPublicProfile = sorted.some((project) => project.visibility === 'public');

  return (
    <section aria-labelledby="my-projects" className="grid gap-4">
      <SectionHeading
        id="my-projects"
        action={
          <div className="flex flex-wrap items-center gap-2">
            {sorted.length >= 4 ? (
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Filter projects…"
                aria-label="Filter projects"
                className="h-7 w-40 rounded-lg border border-bolt-elements-borderColor bg-bolt-elements-background-depth-1 px-3 text-xs text-content-primary placeholder:text-content-tertiary sm:w-52"
              />
            ) : null}
            {username && hasPublicProfile ? (
              <a
                href={`/${username}`}
                className="inline-flex h-7 items-center gap-1 rounded-full border border-bolt-elements-borderColor bg-bolt-elements-background-depth-1 px-2.5 font-mono text-xs text-content-secondary no-underline transition-colors hover:border-content-secondary/40 hover:text-content-primary"
              >
                @{username}
              </a>
            ) : null}
            {action}
          </div>
        }
      >
        My projects
      </SectionHeading>
      {added.loadFailed ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-content-secondary">
          <span>Projects could not be loaded.</span>
          <Button size="xs" variant="neutral" onClick={added.reload}>
            Try again
          </Button>
        </div>
      ) : added.projects === null ? (
        <>
          <p className="text-sm text-content-tertiary" role="status">
            Loading projects…
          </p>
          <ProjectCardSkeletons />
        </>
      ) : sorted.length === 0 ? (
        <EmptyProjectsOnboarding />
      ) : projects.length === 0 ? (
        <p className="py-8 text-center text-sm text-content-secondary">No projects matching “{query.trim()}”.</p>
      ) : (
        <ul className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {projects.map((project) => (
            <ConnectionProjectCard
              key={project.id}
              project={project}
              canEdit={project.role === 'edit'}
              badge={null}
              connection={added}
              onDialog={onDialog}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function PublicAndCopyItems({
  project,
  visibility,
  onChangeVisibility,
  onDialog,
}: {
  project: { id: string; name: string; fullName: string | null };
  visibility: ProjectVisibility;
  onChangeVisibility?: (visibility: ProjectVisibility) => void;
  onDialog: (dialog: OpenDialog) => void;
}) {
  return (
    <>
      {onChangeVisibility ? (
        visibility === 'public' ? (
          <MenuItem action={() => onChangeVisibility('private')}>
            <LockClosedIcon />
            Make private
          </MenuItem>
        ) : (
          <MenuItem
            action={() =>
              onDialog({
                kind: 'make-public',
                name: project.name,
                makePublic: () => onChangeVisibility('public'),
              })
            }
          >
            <LockOpen1Icon />
            Make public
          </MenuItem>
        )
      ) : null}
      <MenuItem action={() => onDialog({ kind: 'copy', project: { id: project.id, name: project.name } })}>
        <CopyIcon />
        Remix
      </MenuItem>
    </>
  );
}

type ConnectionProjects = ReturnType<typeof useConnectionProjects>;

function useConnectionProjects(onDialog: (dialog: OpenDialog) => void, key?: string) {
  const [projects, setProjects] = useState<TeamProject[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retrying, setRetrying] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const loaded = useRef<TeamProject[]>([]);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    loadTeamProjects(controller.signal).then(
      (listed) => {
        if (!controller.signal.aborted) {
          loaded.current = listed;
          setLoadFailed(false);
          setProjects(listed);
        }
      },
      () => {
        if (!controller.signal.aborted) {
          setLoadFailed(true);
        }
      },
    );
    return () => controller.abort();
  }, [key, attempt]);

  const publishing = (projects ?? []).some((project) => deployInProgress(project.deployment?.state));
  useEffect(() => {
    if (!publishing) {
      return undefined;
    }
    const controller = new AbortController();
    const timer = window.setInterval(() => {
      loadTeamProjects(controller.signal).then(
        (listed) => {
          if (controller.signal.aborted) {
            return;
          }
          announceFinishedPublishes(loaded.current, listed, onDialog);
          loaded.current = listed;
          setProjects(listed);
        },
        () => undefined,
      );
    }, PUBLISHING_REFRESH_MS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [publishing, onDialog]);

  const reload = () => {
    setLoadFailed(false);
    setAttempt((count) => count + 1);
  };

  const retry = async (project: TeamProject, deploymentId: string) => {
    setRetrying(project.id);
    try {
      await retryProjectDeploy(project.id, deploymentId);
      if (!mounted.current) {
        return;
      }
      setProjects((current) =>
        current
          ? current.map((row) =>
              row.id === project.id && row.deployment
                ? { ...row, deployment: { ...row.deployment, state: 'queued', reason: null } }
                : row,
            )
          : current,
      );
    } catch (error) {
      if (mounted.current) {
        toast.error(messageOf(error, 'Couldn’t try publishing again.'));
      }
    } finally {
      if (mounted.current) {
        setRetrying(null);
      }
    }
  };

  const changeVisibility = async (project: TeamProject, visibility: ProjectVisibility) => {
    try {
      await setProjectVisibility(project.id, visibility);
      if (!mounted.current) {
        return;
      }
      setProjects((current) =>
        current ? current.map((row) => (row.id === project.id ? { ...row, visibility } : row)) : current,
      );
      toast.success(visibility === 'public' ? `${project.name} is now public.` : `${project.name} is now private.`);
    } catch (error) {
      if (mounted.current) {
        toast.error(messageOf(error, 'Couldn’t update privacy.'));
      }
    }
  };

  const togglePin = async (project: TeamProject) => {
    const nextPinned = !project.pinned;
    try {
      const saved = await setProjectPinned(project.id, nextPinned);
      if (!mounted.current) {
        return;
      }
      setProjects((current) =>
        current ? current.map((row) => (row.id === project.id ? { ...row, pinned: saved } : row)) : current,
      );
      toast.success(saved ? `${project.name} pinned to profile.` : `${project.name} unpinned.`);
    } catch (error) {
      if (mounted.current) {
        toast.error(messageOf(error, 'Couldn’t update pin.'));
      }
    }
  };

  const refreshCover = async (project: TeamProject) => {
    try {
      const coverUrl = await captureProjectCover(project.id);
      if (!mounted.current) {
        return;
      }
      setProjects((current) =>
        current ? current.map((row) => (row.id === project.id ? { ...row, coverUrl } : row)) : current,
      );
      toast.success(`Updated cover for ${project.name}.`);
    } catch (error) {
      if (mounted.current) {
        toast.error(messageOf(error, 'Could not capture a live screenshot right now.'));
      }
    }
  };

  const forget = (project: TeamProject) => {
    setProjects((current) => (current ? current.filter((row) => row.id !== project.id) : current));
  };

  return {
    projects,
    loadFailed,
    retrying,
    reload,
    retry,
    changeVisibility,
    togglePin,
    refreshCover,
    forget,
  };
}

function ConnectionProjectCard({
  project,
  canEdit,
  badge,
  connection,
  onDialog,
}: {
  project: TeamProject;
  canEdit: boolean;
  badge: string | null;
  connection: ConnectionProjects;
  onDialog: (dialog: OpenDialog) => void;
}) {
  const othersOn = useOthersOn();
  const deployment = project.deployment ?? null;
  const deploy: CardDeploy =
    deployment?.state !== 'failed'
      ? {
          state: deployment?.state ?? null,
          reason: deployment?.reason ?? null,
          step: deployment?.step ?? null,
          stepStartedAt: deployment?.stepStartedAt ?? null,
          onShowProgress: deployment
            ? () =>
                onDialog({
                  kind: 'deploy-log',
                  orgProjectId: project.id,
                  deploymentId: deployment.id,
                  name: project.name,
                  live: true,
                })
            : undefined,
        }
      : {
          state: deployment.state,
          reason: deployment.reason ?? null,
          onRetry: canEdit ? () => void connection.retry(project, deployment.id) : undefined,
          retrying: connection.retrying === project.id,
          onShowLog: () =>
            onDialog({
              kind: 'deploy-log',
              orgProjectId: project.id,
              deploymentId: deployment.id,
              name: project.name,
            }),
        };

  const primary = project.fullName ? (
    <>
      <a
        href={`/${project.fullName}`}
        className={buttonClassNames({ variant: 'primary', size: 'xs' })}
        aria-label={`Open ${project.name}`}
      >
        <EyeOpenIcon />
        Open
      </a>
      <Button
        size="xs"
        variant="neutral"
        icon={<DesktopIcon />}
        aria-label={`Work on ${project.name} with AI`}
        onClick={() =>
          onDialog({
            kind: 'clone',
            projectId: project.id,
            name: project.name,
            fullName: project.fullName ?? null,
            canEdit,
          })
        }
      >
        With AI
      </Button>
    </>
  ) : (
    <Button
      size="xs"
      icon={<DesktopIcon />}
      aria-label={`Work on ${project.name} with AI`}
      onClick={() => onDialog({ kind: 'clone', projectId: project.id, name: project.name, fullName: null, canEdit })}
    >
      With AI
    </Button>
  );

  return (
    <ProjectCard
      title={project.name}
      href={project.fullName ? `/${project.fullName}` : null}
      description={project.description ?? null}
      updatedAt={project.lastChange?.at ?? project.createdAt ?? null}
      updatedBy={project.lastChange?.by ?? null}
      siteUrl={project.siteUrl ?? null}
      siteFrameable={project.siteFrameable ?? null}
      coverUrl={project.coverUrl ?? null}
      pinned={Boolean(project.pinned)}
      subtitle={project.fullName}
      isPublic={project.visibility === 'public'}
      badge={badge ?? undefined}
      people={othersOn(project.people)}
      onPeople={
        project.canManage
          ? () => onDialog({ kind: 'share', project: { id: project.id, name: project.name } })
          : undefined
      }
      deploy={deploy}
      openThreads={
        project.fullName && project.openThreadCount
          ? { count: project.openThreadCount, href: `/${project.fullName}#comments` }
          : null
      }
      primary={primary}
      menuItems={
        <>
          <MenuItem action={() => onDialog({ kind: 'history', projectId: project.id, name: project.name })}>
            <CounterClockwiseClockIcon />
            History
          </MenuItem>
          <MenuItem
            action={() =>
              onDialog({
                kind: 'clone',
                projectId: project.id,
                name: project.name,
                fullName: project.fullName ?? null,
                canEdit,
              })
            }
          >
            <DesktopIcon />
            Work with AI
          </MenuItem>
          <MenuItem action={() => download(project.id, project.name)}>
            <DownloadIcon />
            Download ZIP
          </MenuItem>
          {project.canManage ? (
            <MenuItem action={() => void connection.togglePin(project)}>
              <DrawingPinFilledIcon />
              {project.pinned ? 'Unpin from profile' : 'Pin to profile'}
            </MenuItem>
          ) : null}
          {project.canManage && project.siteUrl ? (
            <MenuItem action={() => void connection.refreshCover(project)}>
              <ReloadIcon />
              Refresh cover
            </MenuItem>
          ) : null}
          {project.canManage ? (
            <MenuItem action={() => onDialog({ kind: 'share', project: { id: project.id, name: project.name } })}>
              <PersonIcon />
              Share
            </MenuItem>
          ) : null}
          <PublicAndCopyItems
            project={{ id: project.id, name: project.name, fullName: project.fullName ?? null }}
            visibility={project.visibility ?? 'private'}
            onChangeVisibility={
              project.canManage ? (visibility) => void connection.changeVisibility(project, visibility) : undefined
            }
            onDialog={onDialog}
          />
          {project.canManage ? (
            <MenuItem danger action={() => onDialog({ kind: 'delete', project, connection })}>
              <TrashIcon />
              Delete
            </MenuItem>
          ) : null}
        </>
      }
    />
  );
}

function TeamProjects({
  orgId,
  admin,
  heading,
  action,
  onDialog,
}: {
  orgId: string;
  admin: boolean;
  heading: string;
  action: ReactNode;
  onDialog: (dialog: OpenDialog) => void;
}) {
  const connection = useConnectionProjects(onDialog, orgId);
  const { projects } = connection;

  return (
    <section aria-labelledby="team-projects" className="grid gap-4">
      <SectionHeading id="team-projects" action={action}>
        {heading}
      </SectionHeading>
      {connection.loadFailed ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-content-secondary">
          <span>{heading} could not be loaded.</span>
          <Button size="xs" variant="neutral" onClick={connection.reload}>
            Try again
          </Button>
        </div>
      ) : projects === null ? (
        <>
          <p className="text-sm text-content-tertiary" role="status">
            {`Loading ${heading.toLowerCase()}…`}
          </p>
          <ProjectCardSkeletons />
        </>
      ) : projects.length === 0 ? (
        admin ? (
          <EmptyProjectsOnboarding />
        ) : (
          <p className="text-sm text-content-secondary">No projects are shared with you yet.</p>
        )
      ) : (
        <ul className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {projects.map((project) => {
            const canEdit = admin || project.role === 'edit';
            return (
              <ConnectionProjectCard
                key={project.id}
                project={project}
                canEdit={canEdit}
                badge={admin ? null : canEdit ? 'Can edit' : 'Can view'}
                connection={connection}
                onDialog={onDialog}
              />
            );
          })}
        </ul>
      )}
    </section>
  );
}

function SharedWithYou({ onDialog }: { onDialog: (dialog: OpenDialog) => void }) {
  const othersOn = useOthersOn();
  const [shared, setShared] = useState<SharedWithMe | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    loadSharedWithMe(controller.signal).then(setShared, () => {
      if (!controller.signal.aborted) {
        setShared({ projects: [] });
      }
    });
    return () => controller.abort();
  }, []);
  if (!shared) {
    return null;
  }
  if (shared.projects.length === 0) {
    return null;
  }
  return (
    <section aria-labelledby="shared-with-you" className="grid gap-4">
      <SectionHeading id="shared-with-you" action={null}>
        Shared with you
      </SectionHeading>
      <ul className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
        {shared.projects.map((project) => {
          const canEdit = project.role === 'edit';
          const primary = project.fullName ? (
            <>
              <a
                href={`/${project.fullName}`}
                className={buttonClassNames({ variant: 'primary', size: 'xs' })}
                aria-label={`Open ${project.name}`}
              >
                <EyeOpenIcon />
                Open
              </a>
              <Button
                size="xs"
                variant="neutral"
                icon={<DesktopIcon />}
                aria-label={`Work on ${project.name} with AI`}
                onClick={() =>
                  onDialog({
                    kind: 'clone',
                    projectId: project.id,
                    name: project.name,
                    fullName: project.fullName ?? null,
                    canEdit,
                  })
                }
              >
                With AI
              </Button>
            </>
          ) : (
            <Button
              size="xs"
              icon={<DesktopIcon />}
              aria-label={`Work on ${project.name} with AI`}
              onClick={() =>
                onDialog({ kind: 'clone', projectId: project.id, name: project.name, fullName: null, canEdit })
              }
            >
              With AI
            </Button>
          );
          return (
            <ProjectCard
              key={project.id}
              title={project.name}
              href={project.fullName ? `/${project.fullName}` : null}
              description={project.description ?? null}
              updatedAt={null}
              updatedBy={null}
              siteUrl={project.siteUrl ?? null}
              subtitle={project.ownerName ? `Shared by ${project.ownerName}` : null}
              isPublic={project.visibility === 'public'}
              badge={canEdit ? 'Can edit' : 'Can view'}
              people={othersOn(project.people)}
              primary={primary}
              menuItems={
                <>
                  <MenuItem action={() => onDialog({ kind: 'history', projectId: project.id, name: project.name })}>
                    <CounterClockwiseClockIcon />
                    History
                  </MenuItem>
                  <MenuItem
                    action={() =>
                      onDialog({
                        kind: 'clone',
                        projectId: project.id,
                        name: project.name,
                        fullName: project.fullName ?? null,
                        canEdit,
                      })
                    }
                  >
                    <DesktopIcon />
                    Work with AI
                  </MenuItem>
                  <MenuItem action={() => download(project.id, project.name)}>
                    <DownloadIcon />
                    Download ZIP
                  </MenuItem>
                  <MenuItem action={() => onDialog({ kind: 'copy', project: { id: project.id, name: project.name } })}>
                    <CopyIcon />
                    Remix
                  </MenuItem>
                </>
              }
            />
          );
        })}
      </ul>
    </section>
  );
}

function announceFinishedPublishes(
  before: readonly TeamProject[],
  after: readonly TeamProject[],
  onDialog: (dialog: OpenDialog) => void,
): void {
  for (const project of after) {
    const was = before.find(({ id }) => id === project.id)?.deployment;
    const now = project.deployment;
    if (!was || !now || was.id !== now.id || !deployInProgress(was.state) || deployInProgress(now.state)) {
      continue;
    }
    const siteUrl = project.siteUrl;
    if (now.state === 'succeeded') {
      toast.success(`${project.name} is live.`, {
        action: siteUrl ? { label: 'Open site', onClick: () => window.open(siteUrl, '_blank', 'noopener') } : undefined,
      });
    } else if (now.state === 'failed') {
      toast.error(`${project.name} didn’t publish.`, {
        action: {
          label: 'See details',
          onClick: () =>
            onDialog({ kind: 'deploy-log', orgProjectId: project.id, deploymentId: now.id, name: project.name }),
        },
      });
    }
  }
}

function useOthersOn(): (people: readonly ProjectPerson[] | undefined) => ProjectPerson[] {
  const me = authClient.useSession().data?.user.id ?? null;
  return (people) => (people ?? []).filter((person) => person.userId !== me);
}

function SectionHeading({ id, action, children }: { id: string; action: ReactNode; children: string }) {
  return (
    <div className="flex min-h-7 flex-wrap items-center justify-between gap-3">
      <h2 id={id} className="text-base font-semibold tracking-tight text-content-primary">
        {children}
      </h2>
      {action}
    </div>
  );
}

function TrialStatusBanner() {
  const [state, setState] = useState<{ billing: BillingStatus; daysLeft: number } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    loadBillingStatus(controller.signal)
      .then((billing) => {
        if (!controller.signal.aborted) {
          const daysLeft = billing.trial
            ? Math.max(1, Math.ceil((billing.trial.endsAt - Date.now()) / (24 * 60 * 60_000)))
            : 0;
          setState({ billing, daysLeft });
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  if (!state) {
    return null;
  }

  const { billing, daysLeft } = state;

  if (billing.tier === 'trial' && billing.trial) {
    return (
      <div
        role="status"
        className="showcase-card flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs text-content-secondary"
      >
        <span>
          <strong className="font-medium text-content-primary">Free trial</strong> · {daysLeft}{' '}
          {daysLeft === 1 ? 'day' : 'days'} left · 1 simple app, 50 MB, 5 updates/day
        </span>
        {billing.stripeEnabled ? (
          <Link to="/pricing" className="font-medium text-content-primary underline hover:no-underline">
            Upgrade ($5/mo)
          </Link>
        ) : null}
      </div>
    );
  }

  if (!billing.limits.canHost && billing.trial?.expired) {
    return (
      <div
        role="alert"
        className="showcase-card flex flex-wrap items-center justify-between gap-3 border-content-warning/30 bg-background-warning px-4 py-3 text-xs text-content-warning"
      >
        <span>
          Your 7-day free trial ended. Your code stays downloadable as a ZIP. Upgrade to Starter ($5/mo) to bring your
          app back online.
        </span>
        {billing.stripeEnabled ? (
          <Link to="/pricing" className="font-semibold text-content-primary underline hover:no-underline">
            Upgrade to Starter
          </Link>
        ) : null}
      </div>
    );
  }

  return null;
}

function EmptyProjectsOnboarding({ hasContext = true }: { hasContext?: boolean }) {
  const [billing, setBilling] = useState<BillingStatus | null>(null);
  const [checkedBilling, setCheckedBilling] = useState(hasContext);

  useEffect(() => {
    if (hasContext) {
      return undefined;
    }
    const controller = new AbortController();
    loadBillingStatus(controller.signal)
      .then((status) => {
        if (!controller.signal.aborted) {
          setBilling(status);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) {
          setCheckedBilling(true);
        }
      });
    return () => controller.abort();
  }, [hasContext]);

  if (!checkedBilling) {
    return (
      <div
        role="status"
        aria-label="Loading workspace"
        className="showcase-card h-44 max-w-4xl animate-pulse bg-bolt-elements-background-depth-2/60"
      />
    );
  }

  if (billing && !billing.limits.canHost) {
    return (
      <div className="grid max-w-4xl gap-5">
        <HostingPlanPanel status={billing} />
        <section aria-labelledby="connect-ai-preview" className="showcase-card grid gap-3 p-5 text-sm">
          <h2 id="connect-ai-preview" className="text-sm font-semibold text-content-primary">
            Connect your AI
          </h2>
          <McpSetupCard />
        </section>
      </div>
    );
  }

  return (
    <div className="grid max-w-3xl gap-5">
      <section aria-labelledby="onboarding-step-connect" className="showcase-card grid gap-3 p-5 text-sm">
        <h2 id="onboarding-step-connect" className="text-sm font-semibold text-content-primary">
          1. Connect your AI
        </h2>
        <McpSetupCard />
      </section>
      <section aria-labelledby="onboarding-step-prompt" className="showcase-card grid gap-3 p-5 text-sm">
        <h2 id="onboarding-step-prompt" className="text-sm font-semibold text-content-primary">
          2. Start your first project
        </h2>
        <StartWithAiPrompt hideConnectToggle />
      </section>
    </div>
  );
}
