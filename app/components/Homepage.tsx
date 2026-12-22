import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { createClientOnlyFn } from '@tanstack/react-start';
import { Link } from '@tanstack/react-router';
import { ShowcaseProjectCard } from '~/components/showcase/ShowcaseProjectCard';
import { Toaster } from '~/components/ui/Toaster';
import { authClient } from '~/lib/auth-client';
import { observeShowcaseView, trackFunnelEvent } from '~/lib/funnel';
import type { PublicProjectView } from '~/lib/showcase';
import { SignInPrompt } from './SignInPrompt';

const LazyProjectsHome = lazy(() =>
  import('./projects/ProjectsHome.client').then((module) => ({ default: module.ProjectsHome })),
);
const LazyConnectAiModal = lazy(() =>
  Promise.all([import('@ui/Modal'), import('~/components/projects/McpSetupCard')]).then(
    ([{ Modal }, { McpSetupCard }]) => ({
      default: function ConnectAiModal({ onClose }: { onClose: () => void }) {
        return (
          <Modal onClose={onClose} title="Connect your AI">
            <McpSetupCard />
          </Modal>
        );
      },
    }),
  ),
);
const getProjectsHome = createClientOnlyFn(() => LazyProjectsHome);

export function Homepage({ featuredProjects = [] }: { featuredProjects?: PublicProjectView[] }) {
  const { data: session, isPending } = authClient.useSession();
  const [connectOpen, setConnectOpen] = useState(false);
  const signedIn = Boolean(session);
  const ProjectsHome = signedIn ? getProjectsHome() : undefined;

  return (
    <div className="cloudchef-home-shell grow px-3 pb-12 pt-4 sm:px-6 lg:px-8">
      {ProjectsHome ? (
        <div className="mx-auto grid w-full max-w-6xl min-w-0 gap-5 pb-12">
          <h1 className="sr-only">GhostBuild</h1>
          <Suspense fallback={null}>
            {/* oxlint-disable-next-line react/static-components */}
            <ProjectsHome />
          </Suspense>
        </div>
      ) : (
        <div className="mx-auto flex w-full max-w-[1480px] flex-col gap-10 pb-8 pt-8 sm:gap-12 sm:pt-14">
          <section className="mx-auto grid w-full max-w-lg justify-items-center gap-5 text-center">
            <h1 className="font-display text-[clamp(2.25rem,4.8vw,3.5rem)] font-medium leading-[1.06] tracking-[-0.038em] text-content-primary text-balance">
              Use your own AI. Ship live.
            </h1>
            <div className="grid w-full justify-items-center gap-2.5">
              <SignInPrompt title="" returnTo="/" showBrand={false} embedded />
              <p className="font-mono text-xs text-content-tertiary">
                <Link to="/pricing" className="text-content-secondary no-underline hover:text-content-primary">
                  Free for 7 days · No card · Then $5/mo
                </Link>
                {' · '}
                <a
                  href="/support#connect-your-ai-app"
                  onClick={(event) => {
                    event.preventDefault();
                    trackFunnelEvent('connect_ai_open', 'home_hero');
                    setConnectOpen(true);
                  }}
                  className="text-content-secondary no-underline hover:text-content-primary"
                >
                  Connect your AI
                </a>
              </p>
            </div>
          </section>

          {featuredProjects.length > 0 ? (
            <FeaturedGallery projects={featuredProjects} trackScroll={!signedIn && !isPending} />
          ) : null}
        </div>
      )}

      {connectOpen ? (
        <Suspense fallback={null}>
          <LazyConnectAiModal onClose={() => setConnectOpen(false)} />
        </Suspense>
      ) : null}

      <Toaster />
    </div>
  );
}

function FeaturedGallery({ projects, trackScroll }: { projects: PublicProjectView[]; trackScroll: boolean }) {
  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => (trackScroll ? observeShowcaseView(sectionRef.current) : undefined), [trackScroll]);

  const gridClass =
    projects.length === 1
      ? 'mx-auto grid w-full max-w-2xl gap-3'
      : projects.length === 2
        ? 'mx-auto grid w-full max-w-5xl gap-3 sm:grid-cols-2'
        : 'grid w-full gap-3 sm:grid-cols-2 lg:grid-cols-3';

  return (
    <section ref={sectionRef} aria-label="Live on GhostBuild" className="grid gap-5">
      <div className="flex items-center justify-between gap-3 px-0.5">
        <h2 className="font-mono text-xs text-content-tertiary">Live on GhostBuild</h2>
        <Link
          to="/explore"
          className="text-xs font-medium text-content-secondary no-underline transition-colors hover:text-content-primary"
        >
          Explore all →
        </Link>
      </div>
      <ul className={gridClass}>
        {projects.map((project, index) => (
          <ShowcaseProjectCard key={project.id} project={project} eager={index < 6} />
        ))}
      </ul>
    </section>
  );
}
