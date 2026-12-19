import { useEffect, useMemo, useRef, useState } from 'react';
import { Ico } from './gitIcons';
import { useShallow } from 'zustand/react/shallow';
import { useStore, asFilePanel } from '../state/store';
import { Popover } from './Popover';
import { BranchMenuBody } from './GitPanel';
import { commonBranches, loadProjectRepos, repoColour, runInAll, useProjectGit, watchIncoming } from '../lib/projectGit';
import { SyncCounts } from './RepoSync';

/*
 * IntelliJ's branch widget, for a project: beside its name, the branch it is
 * on — or how many it is on — and, opened, every repository the project is
 * made of with its branch, the branches they all have, and Update Project,
 * Fetch, Push and New Branch for all of them at once. A repository picked
 * opens its own branches, as the chevron beside it does in IntelliJ.
 */

const NO_REPOS: never[] = [];

export function ProjectBranchWidget({ panelId }: { panelId: string }) {
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? null);
  const repos = useProjectGit((s) => (root ? s.repos[root] : undefined) ?? NO_REPOS);
  const busy = useProjectGit((s) => (root ? s.busy[root] : null));
  // One string of the branches, so the chip draws again only when one of them moves.
  const branches = useStore((s) => repos.map((repo) => (s.repos[repo.root]?.detached ? 'HEAD' : s.repos[repo.root]?.branch ?? '')).join('|'));
  // What is waiting to come in and to go out, summed over every repository of the project.
  const incoming = useStore((s) => repos.reduce((n, repo) => n + (s.repos[repo.root]?.behind ?? 0), 0));
  const outgoing = useStore((s) => repos.reduce((n, repo) => n + (s.repos[repo.root]?.ahead ?? 0), 0));
  const [open, setOpen] = useState(false);
  const chip = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!root) return;
    void loadProjectRepos(root);
    return watchIncoming(root);
  }, [root]);

  if (!root || !repos.length) return null;
  const names = [...new Set(branches.split('|').filter(Boolean))];
  const label = names.length === 1 ? names[0] : names.length ? `${names.length} branches` : '…';
  return (
    <>
      <button
        ref={chip}
        className={`project-branch${open ? ' is-open' : ''}`}
        title={repos.length > 1 ? `${repos.length} repositories — their branches, and Update, Fetch and Push for all of them` : 'Branches'}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((was) => !was);
        }}
      >
        {busy ? <span className="git-spinner" /> : (
          <svg width="12" height="12" viewBox="0 0 14 14" fill="none" strokeWidth="1.3" stroke="currentColor">
            <circle cx="3.6" cy="3.2" r="1.7" />
            <circle cx="3.6" cy="10.8" r="1.7" />
            <circle cx="10.4" cy="6.4" r="1.7" />
            <path d="M3.6 4.9v4.2M5.2 3.9c2.6.4 3.8 1.3 4 2.3" />
          </svg>
        )}
        <span className="project-branch-name">{label}</span>
        <SyncCounts incoming={incoming} outgoing={outgoing} what={repos.length > 1 ? `the ${repos.length} repositories` : 'this repository'} />
        <span className="git-branch-caret">⌄</span>
      </button>
      {open && <ProjectBranchPopup panelId={panelId} root={root} anchorEl={chip.current} onClose={() => setOpen(false)} />}
    </>
  );
}

function ProjectBranchPopup({ panelId, root, anchorEl, onClose }: { panelId: string; root: string; anchorEl: HTMLElement | null; onClose(): void }) {
  const repos = useProjectGit((s) => s.repos[root] ?? NO_REPOS);
  const busy = useProjectGit((s) => s.busy[root] ?? null);
  const states = useStore(useShallow((s) => repos.map((repo) => s.repos[repo.root])));
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [section, setSection] = useState<{ local: boolean; remote: boolean }>({ local: true, remote: false });
  const [naming, setNaming] = useState(false);
  const roots = repos.map((repo) => repo.root);
  const common = useMemo(() => commonBranches(roots), [roots.join('|'), states]); // eslint-disable-line react-hooks/exhaustive-deps
  const allOn = (name: string) => states.every((state) => state?.current === name);
  const q = query.trim().toLowerCase();
  const match = (text: string) => !q || text.toLowerCase().includes(q);
  const ahead = states.reduce((n, state) => n + (state?.ahead ?? 0), 0);
  const behind = states.reduce((n, state) => n + (state?.behind ?? 0), 0);

  const all = (verb: Parameters<typeof runInAll>[2], label: string, arg?: string) => {
    onClose();
    void runInAll(panelId, root, verb, label, arg);
  };

  const pickedRepo = repos.find((repo) => repo.root === picked);
  if (pickedRepo) {
    return (
      <Popover anchorEl={anchorEl} onClose={onClose}>
        <div className="pb-popup">
          <button className="menu-item pb-back" onClick={() => setPicked(null)}>
            <span>‹ All repositories</span>
            <kbd>{pickedRepo.name}</kbd>
          </button>
          <BranchMenuBody panelId={panelId} root={pickedRepo.root} onClose={onClose} elsewhere />
        </div>
      </Popover>
    );
  }

  const branchActions = (name: string, remote: boolean) => {
    const local = remote ? name.replace(/^[^/]+\//, '') : name;
    if (allOn(local)) return <div className="branch-actions"><div className="pb-none">Every repository is on {local}.</div></div>;
    return (
      <div className="branch-actions">
        {(
          <button className="menu-item" onClick={() => all('checkout', `Checking out ${local}`, name)}>
            <span><Ico name="checkout" />Check out in every repository</span>
          </button>
        )}
        <button className="menu-item" onClick={() => all('merge', `Merging ${name}`, name)}>
          <span><Ico name="merge" />Merge <em>{name}</em> into the current branch of each</span>
        </button>
        <button className="menu-item" onClick={() => all('rebase', `Rebasing onto ${name}`, name)}>
          <span><Ico name="rebase" />Rebase the current branch of each onto <em>{name}</em></span>
        </button>
      </div>
    );
  };

  return (
    <Popover anchorEl={anchorEl} onClose={onClose}>
      <div className="pb-popup">
        <input className="pb-search" autoFocus placeholder="Search for branches, actions, repositories" value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => event.key === 'Escape' && onClose()} />
        {busy && (
          <div className="pb-busy">
            <span className="git-spinner" /> {busy}…
          </div>
        )}
        {!q && (
          <>
            <button className="menu-item" disabled={Boolean(busy)} onClick={() => all('pull', 'Updating')}>
              <span><Ico name="update" />Update Project</span>
              <kbd>{behind ? <SyncCounts incoming={behind} outgoing={0} what="the project" /> : null}pull every repository</kbd>
            </button>
            <button className="menu-item" disabled={Boolean(busy)} onClick={() => all('push', 'Pushing')}>
              <span><Ico name="push" />Push…</span>
              <kbd>{ahead ? <><SyncCounts incoming={0} outgoing={ahead} what="the project" />commits</> : 'what is ahead'}</kbd>
            </button>
            <button className="menu-item" disabled={Boolean(busy)} onClick={() => all('fetch', 'Fetching')}>
              <span><Ico name="fetch" />Fetch</span>
              <kbd>every repository</kbd>
            </button>
            {naming ? (
              <label className="field">
                <span>New branch in every repository</span>
                <input
                  autoFocus
                  placeholder="feature/something"
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') setNaming(false);
                    if (event.key !== 'Enter') return;
                    const name = (event.target as HTMLInputElement).value.trim();
                    if (name) all('createBranch', `Creating ${name}`, name);
                    else setNaming(false);
                  }}
                />
              </label>
            ) : (
              <button className="menu-item" onClick={() => setNaming(true)}>
                <span><Ico name="newBranch" />New Branch…</span>
                <kbd>in every repository</kbd>
              </button>
            )}
            <div className="menu-separator" />
          </>
        )}

        <div className="menu-label pb-heading">Repositories <em>{repos.length}</em></div>
        <div className="pb-repos">
          {repos.filter((repo) => match(repo.name)).map((repo) => {
            const state = states[repos.indexOf(repo)];
            return (
              <button key={repo.root} className="menu-item pb-repo" onClick={() => setPicked(repo.root)} title={repo.root}>
                <span className="pb-repo-name">
                  <i className="pb-swatch" style={{ background: repoColour(repo.name) }} />
                  {repo.name}
                  {state?.busy && <span className="git-spinner" />}
                </span>
                <kbd>
                  {state?.files.length ? <em className="pb-dirty" title="Uncommitted changes">●</em> : null}
                  <SyncCounts incoming={state?.behind ?? 0} outgoing={state?.ahead ?? 0} what={repo.name} />
                  {state ? (state.detached ? 'detached' : state.branch ?? '') : '…'} ›
                </kbd>
              </button>
            );
          })}
        </div>

        <div className="menu-separator" />
        <button className="menu-label pb-section" onClick={() => setSection((s) => ({ ...s, local: !s.local }))}>
          <span className={`pb-caret${section.local || q ? ' is-open' : ''}`}>›</span> Common Local Branches
        </button>
        {(section.local || q) && common.local.filter(match).map((name) => (
          <div key={`l:${name}`}>
            <button className={`menu-item${allOn(name) ? ' is-on' : ''}`} onClick={() => setExpanded(expanded === `l:${name}` ? null : `l:${name}`)}>
              <span>{allOn(name) ? <span className="pb-star" title="Every repository is on it">★</span> : <Ico name="branch" />}{name}</span>
              <kbd>{states[0]?.local.find((branch) => branch.name === name)?.upstream ?? ''} ›</kbd>
            </button>
            {expanded === `l:${name}` && branchActions(name, false)}
          </div>
        ))}
        {(section.local || q) && !common.local.length && <div className="pb-none">No branch is in every repository.</div>}
        <button className="menu-label pb-section" onClick={() => setSection((s) => ({ ...s, remote: !s.remote }))}>
          <span className={`pb-caret${section.remote || q ? ' is-open' : ''}`}>›</span> Common Remote Branches
        </button>
        {(section.remote || q) && common.remote.filter(match).slice(0, 60).map((name) => (
          <div key={`r:${name}`}>
            <button className="menu-item" onClick={() => setExpanded(expanded === `r:${name}` ? null : `r:${name}`)}>
              <span><Ico name="remote" />{name}</span>
              <kbd>›</kbd>
            </button>
            {expanded === `r:${name}` && branchActions(name, true)}
          </div>
        ))}
      </div>
    </Popover>
  );
}
