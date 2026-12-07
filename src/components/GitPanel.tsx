import { useEffect, useMemo, useRef, useState } from 'react';
import { startDrag } from '../lib/resize';
import { asFilePanel, useStore } from '../state/store';
import type { GitBranch, GitCommit, GitConflictFileReview, GitConflictJob, GitFile } from '../global';
import { Popover } from './Popover';
import { sections } from '../lib/gitTree';
import type { Node, Section } from '../lib/gitTree';

/**
 * Git, as a tab beside the files.
 *
 * Three views on one repository: what is about to be committed, what has
 * happened, and the branches. It runs git in the panel's folder rather than in a
 * session's terminal, so committing never interrupts whatever Claude is doing —
 * and because a session can commit without telling anyone, every view asks git
 * again rather than trusting the picture it already has.
 */
export function GitPanel({ panelId }: { panelId: string }) {
  const panel = useStore((s) => asFilePanel(s.panels[panelId]) ?? null);
  const root = panel?.gitRoot ?? null;
  const repo = useStore((s) => (root ? s.repos[root] : undefined));
  const setGitView = useStore((s) => s.setGitView);
  const refreshRepo = useStore((s) => s.refreshRepo);

  useEffect(() => {
    if (root && !repo) refreshRepo(root, 'all');
  }, [root, repo, refreshRepo]);

  if (!panel) return null;
  if (!root) {
    return (
      <div className="git-panel">
        <div className="files-empty">
          <p>This folder is not in a git repository.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="git-panel">
      <BranchBar panelId={panelId} root={root} />

      <div className="git-views">
        {(['changes', 'history', 'branches'] as const).map((view) => (
          <button
            key={view}
            className={panel.gitView === view ? 'is-on' : ''}
            onClick={() => setGitView(panelId, view)}
          >
            {view === 'changes' ? 'Changes' : view === 'history' ? 'History' : 'Branches'}
            {view === 'changes' && repo?.files.length ? (
              <span className="git-count">{repo.files.length}</span>
            ) : null}
          </button>
        ))}
        <span style={{ flex: 1 }} />
        <button
          className="icon-btn"
          title="Ask git again"
          onClick={() => refreshRepo(root, 'all')}
        >
          ↻
        </button>
      </div>

      {repo?.notice && <UpdateNotice notice={repo.notice} root={root} panelId={panelId} />}
      {repo?.busy && (
        <div className="git-notice is-busy">
          <span className="git-spinner" />
          <span className="file-bar-text">{repo.busy}…</span>
        </div>
      )}
      {repo?.error && !repo.busy && (
        <div className="git-notice is-bad">
          <span className="file-bar-dot" />
          {/* Whole, and selectable: a rejected push or a conflict is several lines
              that say what to do, and one cut-off line said nothing. */}
          <span className="file-bar-text">{repo.error}</span>
          <button
            className="link-btn"
            onClick={() =>
              useStore.setState((state) => ({
                repos: { ...state.repos, [root]: { ...state.repos[root], error: null } },
              }))
            }
          >
            Dismiss
          </button>
        </div>
      )}

      {panel.gitView === 'changes' && <Changes panelId={panelId} />}
      {panel.gitView === 'history' && <History panelId={panelId} />}
      {panel.gitView === 'branches' && <Branches panelId={panelId} />}
    </div>
  );
}

function BranchBar({ panelId, root }: { panelId: string; root: string }) {
  const repo = useStore((s) => s.repos[root]);
  const gitDo = useStore((s) => s.gitDo);
  const chipRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  return (
    <div className="git-branchbar">
      {open && (
        <BranchMenu panelId={panelId} root={root} anchorEl={chipRef.current} onClose={() => setOpen(false)} />
      )}
      <button ref={chipRef} className="git-branch" onClick={() => setOpen((was) => !was)} title="Branches">
        <svg width="12" height="12" viewBox="0 0 14 14" fill="none" strokeWidth="1.3" style={{ stroke: 'var(--git-new)' }}>
          <circle cx="3.6" cy="3.2" r="1.7" />
          <circle cx="3.6" cy="10.8" r="1.7" />
          <circle cx="10.4" cy="6.4" r="1.7" />
          <path d="M3.6 4.9v4.2M5.2 3.9c2.6.4 3.8 1.3 4 2.3" />
        </svg>
        <span>{repo?.detached ? 'detached HEAD' : (repo?.branch ?? '…')}</span>
        <span className="git-branch-caret">⌄</span>
      </button>
      {(repo?.ahead ?? 0) > 0 && <span className="git-ahead">↑{repo?.ahead}</span>}
      {(repo?.behind ?? 0) > 0 && <span className="git-behind">↓{repo?.behind}</span>}
      <span style={{ flex: 1 }} />
      <button className="ghost-btn" onClick={() => gitDo(root, 'fetch', {}, 'Fetching')}>
        Fetch
      </button>
      <button className="ghost-btn" onClick={() => gitDo(root, 'pull', {}, 'Updating')}>
        Update
      </button>
      <button
        className="ghost-btn"
        onClick={() =>
          gitDo(
            root,
            'push',
            // A branch with no upstream needs one, and saying so is better than
            // failing with git's advice text and making someone read it.
            repo?.upstream ? {} : { setUpstream: repo?.branch },
            'Pushing',
          )
        }
      >
        Push
      </button>
    </div>
  );
}

/**
 * Every branch, and everything that can be done to one, off the branch chip.
 *
 * A branch is picked first and its actions appear under it, rather than a flat
 * list of verbs that each then ask which branch. And every verb names both
 * sides — *Merge into main*, never a bare *Merge*: the direction is the whole
 * decision, and getting it backwards is the mistake everyone makes once.
 */
/**
 * What an update did, and — when it did something — what to.
 *
 * A count is the answer to "did anything come in"; the names are the answer to
 * the question that always follows it. They are behind one click rather than in
 * the bar, because the bar is one line and twelve paths are not, and because
 * most of the time the count is the whole answer.
 *
 * Every name opens the file, since the reason for wanting the list is to go and
 * look at what somebody else changed.
 */
function UpdateNotice({
  notice,
  root,
  panelId,
}: {
  notice: { kind: 'ok' | 'warn' | 'bad'; text: string; files?: Array<{ status: string; path: string }> };
  root: string;
  panelId: string;
}) {
  const [open, setOpen] = useState(false);
  const openFile = useStore((s) => s.openFile);
  const files = notice.files ?? [];

  return (
    <div className={`git-notice is-${notice.kind}${files.length ? ' has-files' : ''}`}>
      <span className="file-bar-dot" />
      {files.length ? (
        <button className="git-notice-open" onClick={() => setOpen((was) => !was)}>
          <span className="file-bar-text">{notice.text}</span>
          <span className="git-notice-caret">{open ? '⌃' : '⌄'}</span>
        </button>
      ) : (
        <span className="file-bar-text">{notice.text}</span>
      )}
      {open && (
        <ul className="git-notice-files">
          {files.map((file) => (
            <li key={file.path}>
              <button onClick={() => openFile(panelId, `${root}/${file.path}`)} title={file.path}>
                <span className={`git-mark is-${file.status.toLowerCase()}`}>{file.status}</span>
                <span className="git-notice-path">{file.path}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function BranchMenu({
  panelId,
  root,
  anchorEl,
  onClose,
}: {
  panelId: string;
  root: string;
  anchorEl: HTMLElement | null;
  onClose(): void;
}) {
  const repo = useStore((s) => s.repos[root]);
  const gitDo = useStore((s) => s.gitDo);
  const setGitView = useStore((s) => s.setGitView);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);

  const current = repo?.current ?? null;
  const run = (name: string, args: unknown, label: string) => {
    onClose();
    gitDo(root, name, args, label);
  };

  return (
    <Popover anchorEl={anchorEl} onClose={onClose}>
      <div className="popover-header">
        <span>On {current ?? 'HEAD'}</span>
        {((repo?.ahead ?? 0) > 0 || (repo?.behind ?? 0) > 0) && (
          <span>
            {(repo?.ahead ?? 0) > 0 && <em className="git-ahead">↑{repo?.ahead}</em>}{' '}
            {(repo?.behind ?? 0) > 0 && <em className="git-behind">↓{repo?.behind}</em>}
          </span>
        )}
      </div>

      <button className="menu-item" onClick={() => run('pull', {}, 'Updating')}>
        <span>Update from origin</span>
        <kbd>{(repo?.behind ?? 0) > 0 ? `pull ↓${repo?.behind}` : 'pull'}</kbd>
      </button>
      <button
        className="menu-item"
        onClick={() => run('push', repo?.upstream ? {} : { setUpstream: repo?.branch }, 'Pushing')}
      >
        <span>Push</span>
        <kbd>{repo?.upstream ? `↑${repo?.ahead ?? 0} commits` : 'and set the upstream'}</kbd>
      </button>
      <button className="menu-item" onClick={() => run('fetch', {}, 'Fetching')}>
        <span>Fetch</span>
        <kbd>every remote</kbd>
      </button>

      <div className="menu-separator" />
      {naming ? (
        <label className="field">
          <span>New branch from {current ?? 'HEAD'}</span>
          <input
            autoFocus
            placeholder="fix/something"
            onKeyDown={(event) => {
              if (event.key === 'Escape') setNaming(false);
              if (event.key !== 'Enter') return;
              const name = (event.target as HTMLInputElement).value.trim();
              if (name) run('createBranch', { name }, `Creating ${name}`);
              else setNaming(false);
            }}
          />
        </label>
      ) : (
        <button className="menu-item" onClick={() => setNaming(true)}>
          <span>New branch…</span>
          <kbd>from here</kbd>
        </button>
      )}

      <div className="menu-label">Local</div>
      {repo?.local.map((branch) => (
        <div key={branch.name}>
          <button
            className={`menu-item${branch.name === current ? ' menu-check is-on' : ''}`}
            onClick={() => setExpanded(expanded === branch.name ? null : branch.name)}
          >
            <span>
              {branch.name === current && <i className="check">✓</i>} {branch.name}
            </span>
            <kbd>
              {branch.gone
                ? 'gone'
                : !branch.upstream
                  ? 'no remote'
                  : branch.ahead || branch.behind
                    ? `${branch.ahead ? `↑${branch.ahead}` : ''}${branch.behind ? ` ↓${branch.behind}` : ''}`.trim()
                    : 'up to date'}
            </kbd>
          </button>
          {expanded === branch.name && (
            <div className="branch-actions">
              {branch.name !== current && (
                <button className="menu-item" onClick={() => run('checkout', { ref: branch.name }, `Checking out ${branch.name}`)}>
                  <span>Check it out</span>
                </button>
              )}
              {branch.name !== current && (
                <button
                  className="menu-item"
                  onClick={() => run('merge', { ref: branch.name }, `Merging ${branch.name} into ${current}`)}
                >
                  <span>Merge into <em>{current}</em></span>
                </button>
              )}
              {branch.name !== current && (
                <button
                  className="menu-item"
                  onClick={() => run('rebase', { ref: branch.name }, `Rebasing ${current} onto ${branch.name}`)}
                >
                  <span>Rebase <em>{current}</em> onto it</span>
                </button>
              )}
              <button
                className="menu-item"
                onClick={() => {
                  // Electron has no window.prompt — it answered null, so this
                  // never renamed anything. The branch's own page has a box.
                  onClose();
                  renameNext = branch.name;
                  useStore.getState().patchPanel(panelId, { selectedBranch: branch.name });
                  setGitView(panelId, 'branches');
                }}
              >
                <span>Rename…</span>
              </button>
              <button
                className="menu-item"
                onClick={() => {
                  onClose();
                  useStore.getState().patchPanel(panelId, { selectedBranch: branch.name });
                  setGitView(panelId, 'branches');
                }}
              >
                <span>Compare with this one</span>
              </button>
              {branch.name !== current && (
                <button
                  className="menu-item is-danger"
                  onClick={() => run('deleteBranch', { name: branch.name }, `Deleting ${branch.name}`)}
                >
                  <span>Delete</span>
                </button>
              )}
            </div>
          )}
        </div>
      ))}

      {(repo?.remote.length ?? 0) > 0 && <div className="menu-label">Remote</div>}
      {repo?.remote.slice(0, 12).map((branch) => {
        const local = branch.name.replace(/^[^/]+\//, '');
        const haveIt = repo?.local.some((entry) => entry.name === local);
        return (
          <button
            key={branch.name}
            className="menu-item"
            disabled={haveIt}
            onClick={() =>
              !haveIt && run('trackRemote', { remote: branch.name, local }, `Checking out ${local}`)
            }
          >
            <span>{branch.name}</span>
            <kbd>{haveIt ? 'already local' : `check out as ${local}`}</kbd>
          </button>
        );
      })}

      {(repo?.files.length ?? 0) > 0 && (
        <button className="menu-item" onClick={() => run('stash', {}, 'Stashing the changes')}>
          <span>Stash the changes</span>
          <kbd>{repo?.files.length} file{repo?.files.length === 1 ? '' : 's'}, set aside</kbd>
        </button>
      )}
      {(repo?.stashes.length ?? 0) > 0 && <div className="menu-label">Stashes</div>}
      {repo?.stashes.map((stash) => (
        <button
          key={stash.ref}
          className="menu-item"
          onClick={() => run('stashPop', { ref: stash.ref }, 'Restoring the stash')}
        >
          <span>{stash.subject}</span>
          <kbd>put it back</kbd>
        </button>
      ))}
    </Popover>
  );
}

// --- Changes ---------------------------------------------------------------

/** Every folder key in the tree, however deep — what "collapse everything" means. */
function allFolders(nodes: Node[]): string[] {
  const keys: string[] = [];
  for (const node of nodes) {
    if (node.kind !== 'dir') continue;
    keys.push(node.key);
    keys.push(...allFolders(node.children));
  }
  return keys;
}

/**
 * One heap of changes, under a heading that says which heap it is.
 *
 * The heading is a fold as well as a label, because "the eleven files I have not
 * added yet" is exactly the thing you want out of the way once you have decided
 * about them. Adding them all is offered here rather than only file by file: a
 * new folder of source arrives as thirty untracked files at once, and ticking
 * thirty boxes is thirty git processes and thirty refreshes.
 */
/**
 * The divider between the changed files and what changed in them.
 *
 * It was fixed at two fifths of the pane, which is the wrong fraction twice:
 * too narrow to read a path in a deep tree, too wide when what you are doing is
 * reading a diff. It drags, like the one beside the file tree, and remembers
 * where you put it per panel.
 *
 * A percentage rather than pixels, because this divider lives inside a pane
 * that is itself resizable — pinned at 380px it is a third of one window and
 * the whole of another. Double-click puts it back to two fifths.
 */
function ListResizer({ panelId }: { panelId: string }) {
  const patchPanel = useStore((s) => s.patchPanel);

  const setFrom = (clientX: number, element: HTMLElement) => {
    const body = element.parentElement;
    if (!body) return;
    const box = body.getBoundingClientRect();
    if (box.width <= 0) return;
    // Neither side may be squeezed to nothing: a list of ellipses is not a list,
    // and a diff two words wide is not a diff.
    const next = Math.round(Math.min(75, Math.max(15, ((clientX - box.left) / box.width) * 100)));
    patchPanel(panelId, { gitListWidth: next });
  };

  return (
    <div
      className="tree-resizer git-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the list of changed files"
      onDoubleClick={() => patchPanel(panelId, { gitListWidth: 40 })}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        const now = asFilePanel(useStore.getState().panels[panelId])?.gitListWidth ?? 40;
        patchPanel(panelId, { gitListWidth: Math.min(75, Math.max(15, now + (event.key === 'ArrowLeft' ? -2 : 2))) });
      }}
      tabIndex={0}
      onPointerDown={(event) => {
        event.preventDefault();
        const element = event.currentTarget as HTMLElement;
        try {
          element.setPointerCapture(event.pointerId);
        } catch {
          /* no capture; the window listeners still see the whole drag */
        }
        const onMove = (move: PointerEvent) => setFrom(move.clientX, element);
        startDrag(onMove);
      }}
    />
  );
}

function SectionRows({
  section,
  named,
  panelId,
  collapsed,
  selectedPath,
  onToggleStage,
  onAddAll,
  onFold,
}: {
  section: Section;
  named: boolean;
  panelId: string;
  collapsed: string[];
  selectedPath: string | null;
  onToggleStage(file: GitFile): void;
  onAddAll(): void;
  onFold(key: string): void;
}) {
  const key = `section:${section.id}`;
  const shut = named && collapsed.includes(key);

  return (
    <>
      {named && (
        <div className={`git-row is-section is-${section.id}`} onClick={() => onFold(key)}>
          <svg
            className={`files-chevron${shut ? '' : ' is-open'}`}
            width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5"
          >
            <path d="M4.5 2.5L8 6l-3.5 3.5" />
          </svg>
          <span className="git-section-name">{section.label}</span>
          <span className="git-count">{section.count}</span>
          <span style={{ flex: 1 }} />
          {section.id === 'unversioned' && (
            <button
              className="link-btn"
              title="Add every one of these to git"
              onClick={(event) => {
                event.stopPropagation();
                onAddAll();
              }}
            >
              Add all
            </button>
          )}
        </div>
      )}
      {!shut &&
        section.nodes.map((node) => (
          <TreeRow
            key={node.key}
            node={node}
            depth={named ? 1 : 0}
            panelId={panelId}
            collapsed={collapsed}
            selectedPath={selectedPath}
            onToggleStage={onToggleStage}
            onFold={onFold}
            inCommit={section.id === 'in-commit'}
          />
        ))}
    </>
  );
}

/**
 * One row of the changes tree, and everything under it.
 *
 * Recursive, which the previous version was not: it drew a folder and then its
 * files, and rendered a folder inside a folder as nothing at all. That was
 * invisible while every grouping produced one level — and it would have quietly
 * swallowed whole modules the moment one produced two.
 */
function TreeRow({
  node,
  depth,
  inFolder = false,
  panelId,
  collapsed,
  selectedPath,
  onToggleStage,
  onFold,
  inCommit = false,
}: {
  node: Node;
  depth: number;
  /** Whether a folder row already says where this file is; a section heading does not. */
  inFolder?: boolean;
  panelId: string;
  collapsed: string[];
  selectedPath: string | null;
  onToggleStage(file: GitFile): void;
  onFold(key: string): void;
  /** Everything under here is already in the commit an amend would rewrite. */
  inCommit?: boolean;
}) {
  if (node.kind === 'file') {
    return (
      <FileRow
        file={node.file}
        depth={depth}
        showDir={!inFolder}
        onToggle={onToggleStage}
        panelId={panelId}
        selected={selectedPath === node.file.path}
        inCommit={inCommit}
      />
    );
  }

  const shut = collapsed.includes(node.key);
  return (
    <>
      <div
        className="git-row is-dir"
        style={{ paddingLeft: 6 + depth * 12 }}
        onClick={() => onFold(node.key)}
      >
        <svg
          className={`files-chevron${shut ? '' : ' is-open'}`}
          width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5"
        >
          <path d="M4.5 2.5L8 6l-3.5 3.5" />
        </svg>
        <span className="git-dir-name">{node.label}</span>
        <span className="git-count">{node.count}</span>
      </div>
      {!shut &&
        node.children.map((child) => (
          <TreeRow
            key={child.key}
            node={child}
            depth={depth + 1}
            inFolder
            panelId={panelId}
            collapsed={collapsed}
            selectedPath={selectedPath}
            onToggleStage={onToggleStage}
            onFold={onFold}
            inCommit={inCommit}
          />
        ))}
    </>
  );
}

/**
 * Lane colours, from the theme rather than from the layout.
 *
 * The layout still sends a colour per lane, picked for dark themes; thin lines
 * in it vanish on a light one. The lane's index is all that is needed, and the
 * theme's own semantic colours are already chosen to read on its background.
 * Lane 0 is the accent, which is where HEAD usually runs.
 */
const LANE_INK = [
  'var(--accent)',
  'var(--ok)',
  'var(--violet)',
  'var(--warn)',
  'var(--info)',
  'var(--danger)',
  'var(--syn-number)',
  'var(--syn-type)',
];
const laneInk = (lane: number) => LANE_INK[lane % LANE_INK.length];

const LETTER_COLOUR: Record<string, string> = {
  A: 'var(--ok)', M: 'var(--accent)', D: 'var(--danger)', R: 'var(--violet)', C: 'var(--violet)', '?': 'var(--git-new)', '!': 'var(--danger)',
};

/** What each letter means, for the people who have not memorised git's alphabet. */
const LETTER_MEANS: Record<string, string> = {
  A: 'Added — new, and already in git',
  M: 'Modified',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
  '?': 'Untracked — git has never seen this file, and will not keep it until it is added',
  '!': 'Conflicted',
};

export function Changes({ panelId, compact = false }: { panelId: string; compact?: boolean }) {
  const panel = useStore((s) => asFilePanel(s.panels[panelId]) ?? null);
  const root = panel?.gitRoot ?? '';
  const repo = useStore((s) => (root ? s.repos[root] : undefined));
  const patch = useStore((s) => s.patchPanel);
  const gitDo = useStore((s) => s.gitDo);
  /**
   * What was in the box before Amend was ticked, and what ticking put there.
   *
   * Both are needed to undo the tick honestly. Ticking replaces an empty box with
   * the message being rewritten — that is the point of it — but unticking must
   * only take back the message *it* put there. If the person has since edited it,
   * those words are theirs and clearing them would be destroying work to tidy up
   * a checkbox.
   */
  const draft = useRef<string | null>(null);
  const loaded = useRef<string | null>(null);

  /** Ticking Amend is a question asked of git, not a flag flipped in the panel. */
  /*
   * An amend belongs to the repository it was started in. Pointing the panel at
   * another folder leaves the tick, the message and the selected file untouched,
   * so "rewriting <sha>" stayed on screen above a commit box for a repository
   * that has a different HEAD.
   */
  const amendRoot = useRef<string | null>(null);
  useEffect(() => {
    if (amendRoot.current !== null && amendRoot.current !== root && panel?.amend) {
      patch(panelId, { amend: false, message: '' });
      draft.current = null;
      loaded.current = null;
    }
    amendRoot.current = root;
  }, [root, panelId, panel?.amend, patch]);

  const toggleAmend = async (id: string, on: boolean) => {
    const before = asFilePanel(useStore.getState().panels[id]);

    if (!on) {
      const untouched = before?.message === loaded.current;
      patch(id, { amend: false, message: untouched ? (draft.current ?? '') : (before?.message ?? '') });
      draft.current = null;
      loaded.current = null;
      return;
    }

    draft.current = before?.message ?? '';
    patch(id, { amend: true });

    const result = await window.api.git.call('head', root, {});
    if (!result?.ok) return;
    const now = asFilePanel(useStore.getState().panels[id]);
    /*
     * An answer that arrives late must not land on a box somebody has moved on
     * from — unticked in the meantime, typed into while it was being fetched,
     * or pointed at a different repository. The folder chooser leaves `amend`
     * and the message where they were, so without the last check one
     * repository's HEAD message could land in the box above another
     * repository's "rewriting <sha>".
     */
    if (!now?.amend || now.message.trim() || now.gitRoot !== before?.gitRoot) return;
    loaded.current = result.message ?? '';
    patch(id, { message: loaded.current });
  };

  const files = repo?.files ?? [];
  /*
   * What an amend would rewrite, read here rather than inside the box, because
   * its files now belong to the list above: "what will this commit contain" is
   * one question, and it is answered in one place.
   */
  // Read again whenever the tip moves: the commit shown as "rewriting" has to be the one that would be rewritten.
  const head = useHeadCommit(root, panel?.amend ?? false, `${repo?.branch ?? ''}:${repo?.commits?.[0]?.sha ?? ''}:${repo?.ahead ?? 0}:${repo?.files.length ?? 0}`);
  const inCommit = useMemo<GitFile[]>(
    () =>
      (head?.files ?? []).map((file) => ({
        path: file.path,
        absolute: `${root}/${file.path}`,
        dir: file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '',
        name: file.name,
        index: '',
        worktree: '',
        untracked: false,
        conflicted: false,
        // Already in the commit: there is nothing to stage, and a checkbox here
        // would offer something git cannot do.
        staged: false,
        partial: false,
        letter: 'M',
        added: file.added,
        removed: file.removed,
      })),
    [head, root],
  );
  const parts = useMemo(
    () => sections(files, panel?.gitGrouping ?? 'directory', inCommit),
    [files, panel?.gitGrouping, inCommit],
  );
  const staged = files.filter((file) => file.staged || file.partial);
  // A commit now would record the conflict markers, or be refused: the merge banner is the way on.
  const inConflict = Boolean(repo?.merge?.conflicted.length || repo?.operation?.conflicted.length);
  const allStaged = files.length > 0 && staged.length === files.length;
  const someStaged = staged.length > 0 && !allStaged;

  if (!panel || !root) return null;

  /*
   * A rename is one row and two paths.
   *
   * Only the new name was ever sent, so unticking a renamed file — or pressing
   * Deselect all — took `new.txt` out of the commit and left `D old.txt` in it.
   * The panel then read "1 of 2 staged" with Commit still enabled, and
   * committing removed the file you were trying not to touch. Both names, every
   * time: git wants the pair to move together.
   */
  const pathsOf = (file: GitFile) => (file.from ? [file.path, file.from] : [file.path]);

  const toggle = (file: GitFile) =>
    gitDo(root, file.staged || file.partial ? 'unstage' : 'stage', { paths: pathsOf(file) }, 'Staging');

  // Everything in one call rather than one call per file: forty files is forty
  // git processes and forty refreshes, and the list flickering its way through
  // them looks like something going wrong.
  const selectAll = () =>
    gitDo(root, 'stage', { paths: files.flatMap(pathsOf) }, 'Staging everything');
  const deselectAll = () =>
    gitDo(
      root,
      'unstage',
      { paths: files.filter((file) => file.staged || file.partial).flatMap(pathsOf) },
      'Taking everything back out',
    );

  return (
    <>
      {repo?.merge && <MergeConflicts root={root} compact={compact} />}
      {repo?.operation && (
        <div className="git-merge" role="status">
          <div className="git-merge-head">
            <strong>{{ rebase: 'A rebase', revert: 'A revert', 'cherry-pick': 'A cherry-pick' }[repo.operation.kind]} is stopped part-way.</strong>
          </div>
          <p className="git-merge-hint">
            {repo.operation.conflicted.length
              ? `${repo.operation.conflicted.length} file${repo.operation.conflicted.length === 1 ? ' is' : 's are'} in conflict: ${repo.operation.conflicted.slice(0, 6).join(', ')}${repo.operation.conflicted.length > 6 ? '…' : ''}. Fix ${repo.operation.conflicted.length === 1 ? 'it' : 'them'} and tick ${repo.operation.conflicted.length === 1 ? 'it' : 'them'} as staged, then continue.`
              : 'Nothing is left in conflict.'}
          </p>
          <div className="git-merge-actions">
            <button className="go-btn" disabled={repo.operation.conflicted.length > 0 || Boolean(repo.busy)} onClick={() => void gitDo(root, 'continueOperation', {}, `Continuing the ${repo.operation!.kind}`)}>
              Continue
            </button>
            <span className="git-merge-spacer" />
            <button className="ghost-btn is-danger" disabled={Boolean(repo.busy)} onClick={() => void gitDo(root, 'abortOperation', {}, `Aborting the ${repo.operation!.kind}`)}>
              Abort {repo.operation.kind}
            </button>
          </div>
        </div>
      )}
      <div className={`git-toolbar${compact ? ' is-compact' : ''}`}>
        {!compact && <span className="git-toolbar-label">Group by</span>}
        <div className="segmented git-grouping" title="Group the changes by">
          {(['directory', 'module', 'both', 'files'] as const).map((mode) => (
            <button
              key={mode}
              className={panel.gitGrouping === mode ? 'is-on' : ''}
              onClick={() => patch(panelId, { gitGrouping: mode })}
            >
              {compact
                ? mode === 'directory' ? 'Dir' : mode === 'module' ? 'Mod' : mode === 'both' ? 'Both' : 'Flat'
                : mode === 'directory' ? 'Directory' : mode === 'module' ? 'Module' : mode === 'both' ? 'Both' : 'Files'}
            </button>
          ))}
        </div>
        <span style={{ flex: 1 }} />
        <button
          className="icon-btn"
          title="Expand everything"
          onClick={() => patch(panelId, { gitCollapsed: [] })}
        >
          +
        </button>
        <button
          className="icon-btn"
          title="Collapse everything"
          onClick={() =>
            // Every folder, not only the ones at the top: with modules over
            // directories, collapsing the outer row and leaving the inner ones
            // open means "expand everything" no longer means what it says.
            patch(panelId, {
              gitCollapsed: [
                ...parts.map((section) => `section:${section.id}`),
                ...parts.flatMap((section) => allFolders(section.nodes)),
              ],
            })
          }
        >
          –
        </button>
      </div>

      {files.length > 0 && (
        <div className="git-selectall">
          {/*
            One box for the lot. Tri-state on purpose: with some files staged it
            shows a dash rather than a tick, because a box that reads "checked"
            while three of seven are staged is a box that gets a half-commit made.
          */}
          <button
            className={`git-box${allStaged ? ' is-on' : someStaged ? ' is-partial' : ''}`}
            title={allStaged ? 'Take everything back out' : 'Stage everything'}
            aria-label={allStaged ? 'Deselect all' : 'Select all'}
            onClick={() => (allStaged ? deselectAll() : selectAll())}
          />
          <span className="git-selectall-count">
            {staged.length} of {files.length} staged
            {/*
              Said, rather than left as rows that quietly have no numbers on
              them. Counting the lines means opening every changed file, twice,
              on every refresh — which on a change this size is the slowest thing
              the panel does, and it is doing it again the moment anything writes.
            */}
            {repo && !repo.counted && ' · too many files to count lines'}
          </span>
          <span style={{ flex: 1 }} />
          <button className="link-btn" disabled={allStaged} onClick={selectAll}>
            {compact ? 'All' : 'Select all'}
          </button>
          <button className="link-btn" disabled={!staged.length} onClick={deselectAll}>
            {compact ? 'None' : 'Deselect all'}
          </button>
        </div>
      )}

      <div className="git-changes-body">
      <div className="git-list" style={compact ? undefined : { flexBasis: `${panel.gitListWidth ?? 40}%` }}>
        {files.length === 0 && <p className="empty-state">Nothing changed.</p>}
        {parts.map((section) => (
          <SectionRows
            key={section.id}
            section={section}
            /*
              With nothing new about, the one heading would name what is already
              the whole list. The unversioned heading is never hidden, though,
              even when it is the only one: that a file is not in git yet is the
              thing being said, and a folder of brand new files with no heading
              over it says nothing at all.
            */
            named={parts.length > 1 || section.id === 'unversioned'}
            panelId={panelId}
            collapsed={panel.gitCollapsed}
            selectedPath={panel.selectedPath}
            onToggleStage={toggle}
            onAddAll={() =>
              gitDo(root, 'stage', { paths: files.filter((file) => file.untracked).map((file) => file.path) }, 'Adding to git')
            }
            onFold={(key) =>
              patch(panelId, {
                gitCollapsed: panel.gitCollapsed.includes(key)
                  ? panel.gitCollapsed.filter((k) => k !== key)
                  : [...panel.gitCollapsed, key],
              })
            }
          />
        ))}
      </div>
      {/* Not in the narrow column: there the list and the diff are stacked, and
          a vertical divider between them would divide nothing. */}
      {!compact && <ListResizer panelId={panelId} />}
      {!compact && <Diff root={root} panelId={panelId} />}
      </div>

      <div className="git-commit">
        {panel.amend && <Amending head={head} targetName={repo?.branch ?? null} />}
        <textarea
          className="git-message"
          placeholder="What changed, and why"
          value={panel.message}
          onChange={(event) => patch(panelId, { message: event.target.value })}
          onKeyDown={async (event) => {
            // ⌘Enter commits, as it does wherever a message is written.
            if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
            event.preventDefault();
            if (inConflict || !panel.message.trim() || (!staged.length && !panel.amend)) return;
            const result = await gitDo(root, 'commit', { message: panel.message, amend: panel.amend, expect: panel.amend ? head?.sha : undefined }, 'Committing');
            if (result.ok) patch(panelId, { message: '', amend: false });
          }}
        />
        <div className="git-commit-actions">
          <label className="checkbox">
            <input
              type="checkbox"
              checked={panel.amend}
              onChange={(event) => toggleAmend(panelId, event.target.checked)}
            />
            <span>Amend</span>
          </label>
          <span style={{ flex: 1 }} />
          <button
            className="ghost-btn"
            disabled={inConflict || !panel.message.trim() || (!staged.length && !panel.amend)}
            title={inConflict ? 'Files are still in conflict: fix them first' : undefined}
            onClick={async () => {
              const result = await gitDo(root, 'commit', { message: panel.message, amend: panel.amend, expect: panel.amend ? head?.sha : undefined }, 'Committing');
              if (result.ok) patch(panelId, { message: '', amend: false });
            }}
          >
            Commit
          </button>
          <button
            className="primary-btn"
            disabled={inConflict || !panel.message.trim() || (!staged.length && !panel.amend)}
            title={inConflict ? 'Files are still in conflict: fix them first' : undefined}
            onClick={async () => {
              const result = await gitDo(root, 'commit', { message: panel.message, amend: panel.amend, expect: panel.amend ? head?.sha : undefined }, 'Committing');
              if (!result.ok) return;
              patch(panelId, { message: '', amend: false });
              await gitDo(root, 'push', repo?.upstream ? {} : { setUpstream: repo?.branch }, 'Pushing');
            }}
          >
            Commit and Push
          </button>
        </div>
      </div>
    </>
  );
}

/** The commit an amend would rewrite, asked for only while one is being made. */
type HeadCommit = {
  sha: string;
  message: string;
  author: string;
  date: string;
  files: Array<{ path: string; name: string; added: number | null; removed: number | null }>;
};

const APPROACH: Record<string, [string, string]> = {
  OURS: ['Keep this branch', 'is-accent'],
  THEIRS: ['Keep what is merged in', 'is-accent'],
  COMBINE: ['Combine both', 'is-ok'],
  MANUAL: ['Needs a decision', 'is-bad'],
};

/**
 * What kind of conflict a file is, when it is not markers to edit: those are
 * a choice of side, and the list used to show them like any other file.
 * `null` for an ordinary conflict.
 */
function conflictKind(file: GitFile | undefined): [string, string] | null {
  if (!file) return null;
  if (file.undecided === 'binary') return ['binary', 'Git cannot merge its contents: one side stays as it is. Say which in the note, or replace the file by hand.'];
  if (file.undecided === 'submodule') return ['submodule', 'Each side points the submodule at another commit: one of them stays. Say which in the note.'];
  const code = file.unmerged ?? '';
  if (code === 'DD') return ['gone on both sides', 'Both sides removed this name — most often each renamed the file to something else. Keep one of the new names.'];
  if (code === 'AU' || code === 'UA') return ['only on one side', 'Only one side has a file under this name — often one side\'s new name for a file both renamed. It stays or goes as you decide.'];
  if (code.includes('D')) return ['deleted on one side', 'One side deleted it and the other changed it: it stays or goes as you decide.'];
  return null;
}

/**
 * A merge that stopped on conflicts, and the way out of it.
 *
 * Three steps, each one a button somebody presses: what happened and what
 * Claude proposes (nothing is touched), the proposal carried out on the files
 * in conflict and staged (nothing is committed), and the merge commit once no
 * file is left in conflict. Abort is there the whole time.
 */
function MergeConflicts({ root, compact }: { root: string; compact: boolean }) {
  const merge = useStore((s) => s.repos[root]?.merge ?? null);
  const files = useStore((s) => s.repos[root]?.files);
  const gitDo = useStore((s) => s.gitDo);
  const [job, setJob] = useState<GitConflictJob | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  /*
   * What this panel itself is waiting for. The first progress read can land
   * before the main process has registered the run, and it would have put the
   * buttons back up under a run that had just started.
   */
  const [pending, setPending] = useState<'analyze' | 'resolve' | 'redo' | null>(null);
  const working = Boolean(pending || job?.busy);
  // The resolved files as git sees them now: an edit by hand changes it, and the review is read again.
  const seen = (job?.resolved ?? []).map((path) => {
    const one = files?.find((file) => file.path === path);
    return `${path}:${one ? `${one.index}${one.worktree}${one.added ?? ''}/${one.removed ?? ''}` : '-'}`;
  }).join('|');

  // What is already known about this merge, and its progress while Claude works.
  useEffect(() => {
    let alive = true;
    const read = () =>
      window.api.git.call('conflictsJob', root).then((result) => {
        if (alive && result.ok) setJob(result.job ?? null);
      });
    void read();
    const timer = window.setInterval(() => {
      if (working) void read();
    }, 1000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [root, working, seen]);

  /*
   * A refusal belongs to the state it was refused in. It stayed up until the
   * next button press, over a merge that had moved on (a file staged by
   * hand, a run finished, the merge concluded elsewhere). The state is
   * stamped when the error lands, after the run's refresh; a later change
   * clears it.
   */
  const stamp = conflictStamp(job, merge?.conflicted, seen);
  const [errorAt, setErrorAt] = useState<string | null>(null);
  useEffect(() => {
    if (!error) return;
    if (errorAt === null) setErrorAt(stamp);
    else if (errorAt !== stamp) {
      setError(null);
      setErrorAt(null);
    }
  }, [error, errorAt, stamp]);

  if (!merge) return null;
  const conflicted = merge.conflicted;
  const run = async (name: string, args?: unknown) => {
    setError(null);
    setErrorAt(null);
    let failed: string | null = null;
    // Only Claude's runs show the busy card: tidying the files it created is a moment's work.
    setPending(name === 'conflictsResolve' ? 'resolve' : name === 'conflictsRedoFile' ? 'redo' : name === 'conflictsAnalyze' ? 'analyze' : null);
    let ok = false;
    try {
      const result = await window.api.git.call(name, root, args);
      ok = result.ok;
      if (!result.ok) failed = result.error ?? 'It did not work.';
      const now = await window.api.git.call('conflictsJob', root);
      setJob(now.ok ? (now.job ?? null) : null);
    } finally {
      setPending(null);
    }
    await useStore.getState().refreshRepo(root, 'status');
    // Set after the refresh, so what the run itself changed is the state the error is about.
    if (failed) setError(failed);
    return ok;
  };

  const plan = job?.plan;
  const manual = plan?.files.filter((file) => file.approach === 'MANUAL').length ?? 0;
  // The proposal names every file with its own card: the plain list above it would say them twice.
  const proposing = !working && job?.step === 'PROPOSED' && Boolean(plan) && conflicted.length > 0;
  const refusal = job?.step === 'RESOLVED' ? concludeRefusal(job.files) : null;

  return (
    <div className={`git-merge${compact ? ' is-compact' : ''}`}>
      <div className="git-merge-head">
        <span className={`git-merge-chip ${conflicted.length ? 'is-bad' : 'is-ok'}`}>{conflicted.length ? 'Merge in conflict' : 'Merge ready to conclude'}</span>
        <span className="git-merge-title" title={merge.message}>
          {merge.message || `Merging ${merge.head.slice(0, 7)}`}
        </span>
      </div>

      {conflicted.length > 0 && !proposing && (
        <ul className="git-merge-files">
          {conflicted.map((file) => {
            const kind = conflictKind(files?.find((one) => one.path === file));
            return (
              <li key={file}>
                {file}
                {kind && (
                  <span className="git-merge-chip is-accent" title={kind[1]}>
                    {kind[0]}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {(error || job?.error) && <div className="git-merge-error">{error || job?.error}</div>}

      {working ? (
        <div className="git-merge-busy">
          <span>
            {(pending ?? (job?.redoing ? 'redo' : job?.step === 'RESOLVING' ? 'resolve' : 'analyze')) === 'redo'
              ? `Redoing ${job?.redoing ?? 'the file'} as you asked; the other files stay as they are…`
              : (pending ?? (job?.step === 'RESOLVING' ? 'resolve' : 'analyze')) === 'resolve'
                ? 'Resolving as proposed…'
                : 'Reading both sides and their history…'}
          </span>
          {job?.busy && job.lines.length > 0 && <span className="git-merge-line">{job.lines[job.lines.length - 1]}</span>}
          <button className="ghost-btn" onClick={() => void window.api.git.call('conflictsCancel', root)}>
            Cancel
          </button>
        </div>
      ) : proposing && plan ? (
        <div className="git-merge-plan">
          <h4>What happened</h4>
          <p>{plan.cause}</p>
          {plan.summary && (
            <>
              <h4>The proposal</h4>
              <p>{plan.summary}</p>
            </>
          )}
          {plan.files.map((file) => {
            const [label, tone] = APPROACH[file.approach] ?? APPROACH.MANUAL;
            const kind = conflictKind(files?.find((one) => one.path === file.path));
            return (
              <div className="git-merge-file" key={file.path}>
                <div className="git-merge-file-head">
                  <span className="git-merge-path">{file.path}</span>
                  {kind && (
                    <span className="git-merge-chip is-accent" title={kind[1]}>
                      {kind[0]}
                    </span>
                  )}
                  <span className={`git-merge-chip ${tone}`}>{label}</span>
                </div>
                {file.what && <p className="git-merge-what">{file.what}</p>}
                <p>{file.proposal}</p>
                {/* What one side loses, said by the analysis: the thing to read twice before resolving. */}
                {file.loses && <p className="git-merge-loses">Lost from one side: {file.loses}</p>}
              </div>
            );
          })}
          {plan.risks && <div className="git-merge-risks">Worth checking afterwards: {plan.risks}</div>}
          {manual > 0 && (
            <div className="git-merge-error">
              {manual} file{manual === 1 ? ' needs' : 's need'} a decision. Say it below before resolving, or resolve {manual === 1 ? 'it' : 'them'} by hand.
            </div>
          )}
          <textarea
            className="git-merge-note"
            rows={2}
            placeholder="Anything Claude should know before it resolves (optional)"
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
          <div className="git-merge-actions">
            <button className="primary-btn" onClick={() => void run('conflictsResolve', { note }).then(() => setNote(''))}>
              Resolve as proposed
            </button>
            <button className="ghost-btn" onClick={() => void run('conflictsAnalyze')}>
              Analyze again
            </button>
            <span className="git-merge-spacer" />
            <button className="ghost-btn is-danger" onClick={() => void gitDo(root, 'abortMerge', {}, 'Aborting the merge')}>
              Abort merge
            </button>
          </div>
          <p className="git-merge-hint">Only the files in conflict are edited, and they are left staged for you to look at. Nothing is committed.</p>
        </div>
      ) : conflicted.length > 0 ? (
        <div className="git-merge-actions">
          <button className="primary-btn" onClick={() => void run('conflictsAnalyze')}>
            Fix conflicts
          </button>
          <span className="git-merge-hint">Claude reads both sides first and proposes a fix per file; nothing changes until you approve it.</span>
          <span className="git-merge-spacer" />
          <button className="ghost-btn is-danger" onClick={() => void gitDo(root, 'abortMerge', {}, 'Aborting the merge')}>
            Abort merge
          </button>
        </div>
      ) : (
        <>
          {job?.step === 'RESOLVED' && (
            <p className="git-merge-hint">
              Resolved and staged: {(job.resolved ?? []).join(', ')}
              {job.touched?.length ? `, and to make it work: ${job.touched.join(', ')}` : ''}. {job.summary} Look at each file below, then conclude.
            </p>
          )}
          {job?.step === 'RESOLVED' && job.strays?.length ? (
            <div className="git-merge-risks">Claude also changed {job.strays.join(', ')} while redoing a file, and it could not be put back. Look at {job.strays.length === 1 ? 'it' : 'them'} before concluding.</div>
          ) : null}
          {job?.step === 'RESOLVED' && job.created?.length ? <CreatedFiles created={job.created} run={run} /> : null}
          {job?.step === 'RESOLVED' && job.files?.length ? (
            <div className="git-merge-plan">
              <h4>File by file</h4>
              {job.files.map((file) => (
                <ResolvedFile key={file.path} file={file} incoming={job.incoming ?? 'what is merged in'} onRedo={(note) => run('conflictsRedoFile', { path: file.path, note })} />
              ))}
            </div>
          ) : null}
          <div className="git-merge-actions">
            <button className="go-btn" disabled={Boolean(refusal)} title={refusal ?? undefined} onClick={() => void gitDo(root, 'concludeMerge', {}, 'Concluding the merge')}>
              Conclude merge
            </button>
            <span className="git-merge-hint">{refusal ?? "Commits the merge with git's own message."}</span>
            <span className="git-merge-spacer" />
            <button className="ghost-btn is-danger" onClick={() => void gitDo(root, 'abortMerge', {}, 'Aborting the merge')}>
              Abort merge
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * What a refusal shown in the merge card is about: the step, the file being
 * redone, the resolved and still-conflicted files and how git sees them. Not
 * the run's progress lines, which change every second while nothing else does.
 */
export function conflictStamp(job: GitConflictJob | null, conflicted: string[] | undefined, seen: string): string {
  return JSON.stringify([job?.step ?? null, job?.redoing ?? null, job?.resolved ?? [], conflicted ?? [], seen]);
}

/**
 * Why Conclude would be refused now, as the review read the files: markers
 * typed back into a resolved file. Null when it can go. The button used to
 * stay up and only the refusal said so.
 */
export function concludeRefusal(files: GitConflictFileReview[] | undefined): string | null {
  const marked = (files ?? []).filter((file) => file.markers).map((file) => file.path);
  return marked.length ? `Conflict markers are in ${marked.join(', ')} again: fix ${marked.length === 1 ? 'it' : 'them'} first.` : null;
}

/**
 * One resolved file, judged before the merge is concluded: what it changed
 * against this branch and against what is merged in, whether it is just one
 * side as it was, who decided (the tool by the proposal's side, or Claude, in
 * its own words) — and a way to send it alone back to Claude with a note.
 */
export function ResolvedFile({ file, incoming, onRedo }: { file: GitConflictFileReview; incoming: string; onRedo: (note: string) => Promise<boolean> }) {
  const [open, setOpen] = useState<'ours' | 'theirs' | null>(null);
  const [redo, setRedo] = useState(false);
  const [note, setNote] = useState('');
  const side = file.side === 'OURS' ? 'this branch' : file.side === 'THEIRS' ? incoming : null;
  const who = file.by === 'tool' ? `Kept ${side ?? 'one side'} as the proposal said` : side ? `Claude kept ${side}` : 'Claude merged it';
  const count = (lines: { added: number; removed: number } | null) => (lines ? `+${lines.added} −${lines.removed}` : '');
  const diff = open === 'ours' ? file.vsOurs : open === 'theirs' ? file.vsTheirs : null;
  return (
    <div className="git-merge-file">
      <div className="git-merge-file-head">
        <span className="git-merge-path">{file.path}</span>
        <span className="git-merge-chip is-accent">{who}</span>
        {file.sameAs && (
          <span className="git-merge-chip is-bad" title="Nothing of the other side is left in it. Fine if that was the decision; worth a look if both were meant to stay.">
            same as {file.sameAs === 'ours' ? 'this branch' : incoming}
          </span>
        )}
        {file.redone && <span className="git-merge-chip is-ok" title={file.redone}>redone</span>}
        {file.edited && (
          <span className={`git-merge-chip ${file.markers ? 'is-bad' : 'is-ok'}`} title={file.unstaged ? 'Changed since the resolution and not staged yet: Conclude stages it with the merge.' : 'Changed since the resolution: what is shown is the file as it is now.'}>
            {file.markers ? 'edited — markers in it' : file.unstaged ? 'edited by hand, not staged' : 'edited by hand'}
          </span>
        )}
      </div>
      {file.did && <p className="git-merge-what">{file.did}</p>}
      <div className="git-merge-actions">
        <button className="ghost-btn" onClick={() => setOpen(open === 'ours' ? null : 'ours')}>
          {open === 'ours' ? 'Hide' : `Against this branch ${count(file.lines.ours)}`}
        </button>
        <button className="ghost-btn" onClick={() => setOpen(open === 'theirs' ? null : 'theirs')}>
          {open === 'theirs' ? 'Hide' : `Against ${incoming} ${count(file.lines.theirs)}`}
        </button>
        <span className="git-merge-spacer" />
        <button className="ghost-btn" onClick={() => setRedo(!redo)}>
          {redo ? 'Never mind' : 'Send back to Claude…'}
        </button>
      </div>
      {open && (diff == null ? <p className="git-merge-hint">Git could not show it.</p> : diff.trim() === '' ? <p className="git-merge-hint">No difference: it is that side exactly.</p> : <Patch text={diff} />)}
      {open && file.truncated && <p className="git-merge-hint">Shortened: the whole diff is in the changes list.</p>}
      {redo && (
        <>
          <textarea className="git-merge-note" rows={2} placeholder="What is wrong with this file, and what it should be" value={note} onChange={(event) => setNote(event.target.value)} />
          <div className="git-merge-actions">
            <button
              className="primary-btn"
              disabled={!note.trim()}
              onClick={() =>
                void onRedo(note).then((ok) => {
                  if (!ok) return;
                  setNote('');
                  setRedo(false);
                })
              }
            >
              Redo this file
            </button>
            <span className="git-merge-hint">Only this file changes; it is staged again. If it goes wrong, it stays as it is.</span>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * New files Claude wrote while redoing one file: not part of the merge, not
 * the person's. Removed with one button (or one by one), or kept — never
 * removed or kept without asking.
 */
export function CreatedFiles({ created, run }: { created: string[]; run: (name: string, args?: unknown) => Promise<boolean> }) {
  return (
    <div className="git-merge-risks">
      Claude created {created.length === 1 ? 'a new file' : `${created.length} new files`} while redoing a file: {created.join(', ')}. {created.length === 1 ? 'It is' : 'They are'} not staged and not part of the merge.
      <div className="git-merge-actions">
        <button className="ghost-btn is-danger" onClick={() => void run('conflictsRemoveCreated', {})}>
          {created.length === 1 ? 'Remove it' : 'Remove them'}
        </button>
        <button className="ghost-btn" onClick={() => void run('conflictsKeepCreated')}>
          Keep {created.length === 1 ? 'it' : 'them'}
        </button>
      </div>
    </div>
  );
}

function useHeadCommit(root: string, wanted: boolean, stamp = '') {
  const [head, setHead] = useState<HeadCommit | null>(null);
  useEffect(() => {
    if (!wanted) {
      setHead(null);
      return;
    }
    let alive = true;
    window.api.git.call('head', root, {}).then((result) => {
      if (!alive) return;
      setHead(result?.ok ? (result as never) : null);
    });
    return () => {
      alive = false;
    };
  }, [root, wanted, stamp]);
  return head;
}

/**
 * Which commit is about to be rewritten.
 *
 * Amend is the one git verb in this panel that changes history rather than
 * adding to it, and until this said so the box gave no sign of which commit it
 * meant. Naming it — its subject, and when it was made — is the difference
 * between amending the commit you think you are amending and amending whatever
 * happens to be at the top.
 *
 * Its files used to be here too, as a strip of chips. They are in the list
 * above now, under "Already in the commit", where the rest of what the commit
 * will contain already is: one question, one place, one kind of row.
 */
function Amending({ head, targetName }: { head: HeadCommit | null; targetName: string | null }) {
  if (!head) return <p className="git-amending is-empty">Reading the last commit…</p>;

  const subject = head.message.split('\n')[0];
  const count = head.files.length;

  return (
    <div className="git-amending">
      <header>
        <span className="git-amending-label">Rewriting</span>
        <code>{head.sha.slice(0, 8)}</code>
        <span className="git-amending-subject" title={head.message}>{subject}</span>
        <small>{new Date(head.date).toLocaleString()}</small>
      </header>
      <p className="git-amending-note">
        {count === 0
          ? 'It has no files in it — an empty commit.'
          : `Its ${count === 1 ? 'one file is' : `${count} files are`} in the list above, under “Already in the commit”.`}{' '}
        Committing replaces it{targetName ? ` on ${targetName}` : ''}: anything staged joins it, and the message
        above becomes its message. If it has already been pushed, the push after it has to be forced.
      </p>
    </div>
  );
}

function FileRow({
  file,
  depth,
  showDir = true,
  onToggle,
  panelId,
  selected,
  inCommit = false,
}: {
  file: GitFile;
  depth: number;
  showDir?: boolean;
  onToggle(file: GitFile): void;
  panelId: string;
  selected?: boolean;
  /** Already in the commit an amend would rewrite: nothing about it can be staged. */
  inCommit?: boolean;
}) {
  const openFile = useStore((s) => s.openFile);
  const patch = useStore((s) => s.patchPanel);
  const gitDo = useStore((s) => s.gitDo);
  const root = useStore((s) => (s.panels[panelId] as { gitRoot?: string | null } | undefined)?.gitRoot ?? null);
  // Pressed twice: what is discarded was never committed, so nothing has a copy of it.
  const [discarding, setDiscarding] = useState(false);

  return (
    <div
      className={`git-row${selected ? ' is-selected' : ''}${file.untracked ? ' is-untracked' : ''}${inCommit ? ' is-in-commit' : ''}`}
      style={{ paddingLeft: 8 + depth * 16 }}
      // One click shows what changed; opening it to edit is the deliberate
      // second act, because most looks at a changed file are only looks.
      onClick={() => patch(panelId, { selectedPath: file.path })}
      onDoubleClick={() => openFile(panelId, file.absolute)}
    >
      {inCommit ? (
        // A mark, not a control: it is already in the commit, and a checkbox
        // here would offer to do something git has no way of doing.
        <span className="git-box is-fixed" title="Already in the commit being rewritten" aria-hidden="true" />
      ) : (
        <button
          className={`git-box${file.staged ? ' is-on' : file.partial ? ' is-partial' : ''}`}
          onClick={() => onToggle(file)}
          title={
            file.untracked
              ? 'Not in git at all — click to add it'
              : file.staged
                ? 'Staged — click to take it out'
                : 'Not staged — click to stage it'
          }
          aria-label={file.untracked ? 'Add to git' : 'Stage'}
        />
      )}
      <span
        className="git-letter"
        // Untracked takes its colour from the row instead, so that the letter and
        // the name are one mark rather than two, and so the light theme can pick
        // a tone that can actually be read on white.
        style={file.untracked ? undefined : { color: LETTER_COLOUR[file.letter] ?? 'var(--text-dim)' }}
        title={LETTER_MEANS[file.letter] ?? undefined}
      >
        {file.letter}
      </span>
      <span
        className={`git-file-name${file.letter === 'D' ? ' is-gone' : ''}`}
        title={file.from ? `${file.from} → ${file.path}` : file.path}
        // Back to the files, with this one open — the same tab, so nothing moves.
      >
        {showDir && file.dir ? `${file.dir}/` : ''}
        {file.name}
      </span>
      {(file.added !== null || file.removed !== null) && (
        <span className="git-numstat">
          {file.added ? <i className="is-add">+{file.added}</i> : null}
          {file.removed ? <i className="is-del">−{file.removed}</i> : null}
        </span>
      )}
      {!inCommit && root && (
        <button
          className={`git-discard${discarding ? ' is-armed' : ''}`}
          title={file.untracked ? 'Move this file to the Trash' : 'Discard the changes to this file, back to the last commit'}
          aria-label={`Discard changes to ${file.name}`}
          onBlur={() => setDiscarding(false)}
          onDoubleClick={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            if (!discarding) { setDiscarding(true); return; }
            setDiscarding(false);
            void gitDo(root, 'discard', { paths: [file.path] }, `Discarding ${file.name}`);
          }}
        >
          {discarding ? 'Discard?' : '↶'}
        </button>
      )}
    </div>
  );
}

/**
 * What changed inside one file.
 *
 * The patch is parsed rather than shown raw: a unified diff carries its own line
 * numbers in the hunk headers, and a diff without them is a diff you cannot talk
 * about with anyone. Colour marks the change; the numbers say where it is.
 */
function Diff({ root, panelId }: { root: string; panelId: string }) {
  const selected = useStore((s) => asFilePanel(s.panels[panelId])?.selectedPath ?? null);
  const file = useStore((s) => {
    const gitRoot = asFilePanel(s.panels[panelId])?.gitRoot;
    return gitRoot ? s.repos[gitRoot]?.files.find((entry) => entry.path === selected) : undefined;
  });
  const openFile = useStore((s) => s.openFile);
  const [patch, setPatch] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!selected) {
      setPatch(null);
      return;
    }
    let alive = true;
    setPatch(null);
    setError(null);
    window.api.git
      .call('diff', root, { file: selected, untracked: file?.untracked === true })
      .then((result) => {
        if (!alive) return;
        if (result.ok) setPatch(result.patch ?? '');
        else setError(result.error ?? 'Could not read the diff.');
      });
    return () => {
      alive = false;
    };
  // And its counts: a file edited again keeps its letters, and the patch shown was the one from before.
  }, [root, selected, file?.untracked, file?.index, file?.worktree, file?.added, file?.removed]);

  if (!selected) {
    return (
      <div className="git-diff is-empty">
        <p className="files-note">Pick a file to see what changed.</p>
      </div>
    );
  }

  return (
    <div className="git-diff">
      <div className="git-diff-head">
        <span className="git-diff-name" title={selected}>{selected}</span>
        <button className="link-btn" onClick={() => file && openFile(panelId, file.absolute)}>
          Open
        </button>
      </div>
      <div className="git-diff-body">
        {error && <p className="files-note">{error}</p>}
        {patch === null && !error && <p className="files-note">Reading…</p>}
        {patch !== null && patch.trim() === '' && <p className="files-note">No text changes.</p>}
        {patch ? <Patch text={patch} /> : null}
      </div>
    </div>
  );
}

/** A unified diff, with the line numbers its hunk headers already carry. */
function Patch({ text }: { text: string }) {
  const rows = useMemo(() => {
    const out: Array<{ kind: string; text: string; before: number | null; after: number | null }> = [];
    let before = 0;
    let after = 0;
    /*
     * Headers only before the first hunk.
     *
     * A file's headers all come before its first `@@`, and inside a hunk every
     * line is content with one marker character in front of it — so a deleted
     * line whose text is `-- ` arrives as `--- `, which the header pattern
     * matched. It was dropped without counting, and every "before" line number
     * under it was one out from there on.
     */
    let inHunk = false;
    const lines = text.split('\n');
    // A patch ends in a newline, and what follows it is not a line.
    if (lines[lines.length - 1] === '') lines.pop();
    for (const line of lines) {
      // `@@ -12,7 +12,9 @@` — where the next run of lines sits in each side.
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        before = Number(hunk[1]);
        after = Number(hunk[2]);
        inHunk = true;
        out.push({ kind: 'hunk', text: line, before: null, after: null });
        continue;
      }
      // The file headers say nothing the panel is not already showing.
      if (!inHunk && /^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode)/.test(line)) {
        continue;
      }
      // Before any hunk, what is left is git saying something — "Binary files a/x and b/x differ" — and not a line of the file.
      if (!inHunk) {
        if (line.trim()) out.push({ kind: 'note', text: line, before: null, after: null });
        continue;
      }
      // A new file's headers start again, so the next one's are skipped too.
      if (line.startsWith('diff --git ')) {
        inHunk = false;
        continue;
      }
      if (line.startsWith('+')) {
        out.push({ kind: 'add', text: line.slice(1), before: null, after });
        after += 1;
      } else if (line.startsWith('-')) {
        out.push({ kind: 'del', text: line.slice(1), before, after: null });
        before += 1;
      } else if (line.startsWith('\\')) {
        out.push({ kind: 'note', text: line.slice(1).trim(), before: null, after: null });
      } else {
        out.push({ kind: 'same', text: line.slice(1), before, after });
        before += 1;
        after += 1;
      }
    }
    return out;
  }, [text]);

  // A lockfile's diff is tens of thousands of lines; mounting all of them at
  // once froze the panel. The first stretch, and more on request.
  const [shown, setShown] = useState(2000);
  useEffect(() => setShown(2000), [text]);

  return (
    <div className="patch mono">
      {rows.slice(0, shown).map((row, index) => (
        <div key={index} className={`patch-line is-${row.kind}`}>
          <span className="patch-num">{row.before ?? ''}</span>
          <span className="patch-num">{row.after ?? ''}</span>
          <span className="patch-sign">{row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ''}</span>
          <span className="patch-text">{row.text || ' '}</span>
        </div>
      ))}
      {rows.length > shown && (
        <button className="ghost-btn tiny patch-more" onClick={() => setShown((n) => n + 5000)}>
          Show {(rows.length - shown).toLocaleString()} more lines
        </button>
      )}
    </div>
  );
}

/**
 * Making a branch, from wherever you are.
 *
 * It branches from the current one and checks it out, which is what `git
 * checkout -b` does and what anyone typing "new branch" means. The name is not
 * validated here — git's own refusal says exactly what is wrong with it, and
 * would say it better than a regex.
 */
function NewBranch({ root, from }: { root: string; from: string | null }) {
  const [naming, setNaming] = useState(false);
  const gitDo = useStore((s) => s.gitDo);

  if (!naming) {
    return (
      <div className="git-newbranch">
        <button className="ghost-btn" onClick={() => setNaming(true)}>
          + New branch
        </button>
      </div>
    );
  }

  return (
    <div className="git-newbranch">
      <input
        autoFocus
        placeholder="fix/something"
        onBlur={() => setNaming(false)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setNaming(false);
          if (event.key !== 'Enter') return;
          const name = (event.target as HTMLInputElement).value.trim();
          if (!name) return setNaming(false);
          setNaming(false);
          gitDo(root, 'createBranch', { name }, `Creating ${name}`);
        }}
      />
      <span className="form-hint">from {from ?? 'HEAD'} · ↵ to make it</span>
    </div>
  );
}

// --- History ---------------------------------------------------------------

/** One row of the graph is one commit, so both use the same height — 26px at the default text size. */
const BASE_ROW = 26;

function History({ panelId }: { panelId: string }) {
  const panel = useStore((s) => asFilePanel(s.panels[panelId]) ?? null);
  const root = panel?.gitRoot ?? '';
  const repo = useStore((s) => (root ? s.repos[root] : undefined));
  const patch = useStore((s) => s.patchPanel);
  const refreshRepo = useStore((s) => s.refreshRepo);

  /*
   * Asked once per folder, not once per answer.
   *
   * `repo` was in the dependencies and a read writes a new `repos[root]` twice,
   * so a repository whose answer is legitimately empty — one you have just
   * `git init`ed, which is exactly when you open this tab — re-fired the effect
   * that had just written it and spawned `git log` again, back to back, for as
   * long as the tab was on screen.
   */
  const askedGraph = useRef<string | null>(null);
  useEffect(() => {
    if (!root || !repo || repo.loading) return;
    if (repo.commits.length || askedGraph.current === root) return;
    askedGraph.current = root;
    refreshRepo(root, 'graph');
  }, [root, repo, refreshRepo]);

  // The row grows with the interface text, so chips never touch the next row.
  const scale = useStore((s) => s.settings.uiScale) || 1;

  if (!panel || !root) return null;
  const commits = repo?.commits ?? [];
  const ROW = Math.round(BASE_ROW * scale);
  /*
   * Lanes are drawn narrower when there are many: the gutter is as wide as the
   * widest point anywhere in the loaded history, and at 16px a lane a busy
   * history spent a third of a narrow pane on empty columns.
   */
  const lanes = Math.max(1, repo?.graphWidth ?? 1);
  const laneW = Math.max(8, Math.min(16, 112 / lanes));
  const width = lanes * laneW + 16;

  return (
    <div className="git-history">
      <div className="git-graph" style={{ minHeight: commits.length * ROW }}>
        {/* Never more than a third of the pane: in a narrow one the lanes beyond
            that are cut off rather than pushing every subject out of sight. */}
        <div className="git-lanes-clip" style={{ width: `min(${width}px, 35%)`, height: commits.length * ROW }}>
          <svg
            className="git-lanes"
            width={width}
            height={commits.length * ROW}
            fill="none"
            strokeWidth="1.8"
          >
            {commits.map((commit, index) => (
              <Lanes key={commit.sha} commit={commit} index={index} commits={commits} row={ROW} laneW={laneW} />
            ))}
          </svg>
        </div>

        {/* Full width, the graph drawn over the start of each row, so hover and
            selection reach the commit's own dot. */}
        <div className="git-commits">
          {commits.map((commit) => (
            <div
              key={commit.sha}
              style={{ height: ROW, paddingLeft: `calc(min(${width}px, 35%) + 10px)` }}
              className={`git-commit-row${panel.selectedSha === commit.sha ? ' is-selected' : ''}`}
              onClick={() => patch(panelId, { selectedSha: commit.sha })}
            >
              {commit.refs.map((ref) => (
                <span
                  key={ref.kind + ref.name}
                  className={`git-ref is-${ref.kind}${ref.head ? ' is-head' : ''}`}
                  title={`${ref.name} · ${ref.kind}`}
                >
                  {ref.name}
                </span>
              ))}
              <span className="git-subject">{commit.subject}</span>
              <span className="git-who">{commit.author}</span>
              <span className="git-sha">{commit.sha.slice(0, 7)}</span>
            </div>
          ))}
          {!commits.length && (
            <p className="empty-state">
              {repo?.loading || askedGraph.current !== root ? 'Reading history…' : 'No commits yet.'}
            </p>
          )}
        </div>
      </div>

      {panel.selectedSha && (
        <CommitDetail
          root={root}
          sha={panel.selectedSha}
          commit={commits.find((entry) => entry.sha === panel.selectedSha) ?? null}
        />
      )}
    </div>
  );
}

/** The lines and the dot for one commit, on the shared row rhythm. */
function Lanes({
  commit,
  index,
  commits,
  row: ROW,
  laneW,
}: {
  commit: GitCommit;
  index: number;
  commits: GitCommit[];
  row: number;
  laneW: number;
}) {
  const y = index * ROW + ROW / 2;
  const x = (lane: number) => 10 + lane * laneW;
  const rowOf = (sha: string) => commits.findIndex((other) => other.sha === sha);

  return (
    <g>
      {/* lanes that only pass this row keep their line unbroken */}
      {commit.through.map((lane) => (
        <line
          key={`t${lane.lane}`}
          x1={x(lane.lane)}
          y1={y - ROW / 2}
          x2={x(lane.lane)}
          y2={y + ROW / 2}
          style={{ stroke: laneInk(lane.lane) }}
        />
      ))}

      {commit.edges.map((edge) => {
        const target = rowOf(edge.sha);
        // A parent off the end of the page still gets a stub, so the line does
        // not simply stop in mid-air at the bottom of the list.
        const endY = target === -1 ? y + ROW : target * ROW + ROW / 2;
        return edge.from === edge.to ? (
          <line key={edge.sha + edge.to} x1={x(edge.from)} y1={y} x2={x(edge.to)} y2={endY} style={{ stroke: laneInk(edge.to) }} />
        ) : (
          <path
            key={edge.sha + edge.to}
            d={`M${x(edge.from)} ${y} C ${x(edge.from)} ${y + ROW * 0.6}, ${x(edge.to)} ${endY - ROW * 0.6}, ${x(edge.to)} ${endY}`}
            style={{ stroke: laneInk(edge.to) }}
          />
        );
      })}

      <circle
        cx={x(commit.lane)}
        cy={y}
        r={commit.merge ? 5 : 4}
        style={{ stroke: laneInk(commit.lane), fill: commit.merge ? laneInk(commit.lane) : 'var(--bg)' }}
      />
    </g>
  );
}

function CommitDetail({
  root,
  sha,
  commit,
}: {
  root: string;
  sha: string;
  commit: import('../global').GitCommit | null;
}) {
  // null while it is being read, so a commit with no file changes — a merge,
  // an empty commit — or a failed read does not say "Reading…" for ever.
  const [files, setFiles] = useState<Array<{ path: string; name: string; added: number | null; removed: number | null }> | null>(null);
  const [copied, setCopied] = useState(false);
  const gitDo = useStore((s) => s.gitDo);
  const refreshRepo = useStore((s) => s.refreshRepo);

  /*
   * The list belongs to the commit above it, or there is no list.
   *
   * It was never cleared when the sha changed and never set when a read failed,
   * so clicking from one commit to the next showed the first commit's files
   * under the second one's header — and permanently if the read failed, which
   * it does for a sha that went away in a force-push while the panel was open.
   * Revert sits on the same screen and acts on the header's commit, so reading
   * one commit's files and pressing it reverted a different one.
   */
  useEffect(() => {
    let alive = true;
    setFiles(null);
    window.api.git.call('commitFiles', root, { sha }).then((result) => {
      if (!alive) return;
      setFiles(result.ok ? ((result.value as never) ?? (result as { files?: never }).files ?? []) : []);
    });
    return () => {
      alive = false;
    };
  }, [root, sha]);

  /*
   * The whole message, subject and body.
   *
   * The detail showed a hash, a row of buttons and a list of files — everything
   * about a commit except the one part somebody opens a history to read. The
   * subject was in the row above, cut off at whatever width the pane happened to
   * be, inside a div that takes a click; the body was nowhere at all. So "the
   * commit message cannot be copied" was true, and the reason was that it was
   * not on screen.
   */
  const message = commit ? [commit.subject, commit.body].filter(Boolean).join('\n\n') : '';

  return (
    <div className="git-detail">
      <div className="git-detail-head">
        <span className="git-sha">{sha.slice(0, 7)}</span>
        <span style={{ flex: 1 }} />
        <button className="ghost-btn" onClick={() => gitDo(root, 'checkout', { ref: sha }, 'Checking out')}>
          Check out
        </button>
        <button className="ghost-btn" onClick={() => gitDo(root, 'revert', { sha }, 'Reverting')}>
          Revert
        </button>
        <button
          className="ghost-btn"
          onClick={() => {
            navigator.clipboard?.writeText(sha);
            refreshRepo(root, 'status');
          }}
        >
          Copy SHA
        </button>
      </div>
      {message && (
        <div className="git-detail-message">
          {/*
            Selectable, wrapped, and with a copy of its own beside it. A message
            can be worth taking whole — into a ticket, a changelog, a reply — and
            selecting it by hand out of a panel is a drag across a box that also
            scrolls.
          */}
          <pre>{message}</pre>
          <button
            className="ghost-btn tiny"
            title="Copy the whole message, subject and body"
            onClick={() => {
              navigator.clipboard?.writeText(message);
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1400);
            }}
          >
            {copied ? 'Copied' : 'Copy message'}
          </button>
        </div>
      )}
      <div className="git-detail-files">
        {(files ?? []).map((file) => (
          <div key={file.path} className="git-row">
            <span className="git-file-name" title={file.path}>{file.path}</span>
            <span className="git-numstat">
              {file.added ? <i className="is-add">+{file.added}</i> : null}
              {file.removed ? <i className="is-del">−{file.removed}</i> : null}
            </span>
          </div>
        ))}
        {files === null && <p className="files-note">Reading…</p>}
        {files !== null && !files.length && (
          <p className="files-note">No file changes{commit?.parents && commit.parents.length > 1 ? ' — a merge' : ''}.</p>
        )}
      </div>
    </div>
  );
}

// --- Branches --------------------------------------------------------------

/** A branch the menu asked to rename, picked up by the Branches view when it opens. */
let renameNext: string | null = null;

function Branches({ panelId }: { panelId: string }) {
  const panel = useStore((s) => asFilePanel(s.panels[panelId]) ?? null);
  const root = panel?.gitRoot ?? '';
  const repo = useStore((s) => (root ? s.repos[root] : undefined));
  const patch = useStore((s) => s.patchPanel);
  const gitDo = useStore((s) => s.gitDo);
  const refreshRepo = useStore((s) => s.refreshRepo);
  const [renaming, setRenaming] = useState<string | null>(() => {
    const name = renameNext;
    renameNext = null;
    return name;
  });

  // Same shape as the history tab above: no local branches exist until the first
  // commit, so an empty answer is an answer and must not ask again for ever.
  const askedRefs = useRef<string | null>(null);
  useEffect(() => {
    if (!root || !repo || repo.loading) return;
    if (repo.local.length || askedRefs.current === root) return;
    askedRefs.current = root;
    refreshRepo(root, 'refs');
  }, [root, repo, refreshRepo]);

  if (!panel || !root) return null;
  const current = repo?.current ?? null;
  const picked: GitBranch | null =
    repo?.local.find((branch) => branch.name === panel.selectedBranch) ?? null;

  return (
    <div className="git-branches">
      <div className="git-reflist">
        <NewBranch root={root} from={current} />
        <div className="git-caption">Local · {repo?.local.length ?? 0}</div>
        {repo?.local.map((branch) => (
          <div
            key={branch.name}
            className={`git-row${branch.name === panel.selectedBranch ? ' is-selected' : ''}`}
            onClick={() => patch(panelId, { selectedBranch: branch.name })}
          >
            <span className="git-tick">{branch.name === current ? '✓' : ''}</span>
            <span className="git-file-name">{branch.name}</span>
            {branch.ahead > 0 && <span className="git-ahead">↑{branch.ahead}</span>}
            {branch.behind > 0 && <span className="git-behind">↓{branch.behind}</span>}
            {branch.gone && <span className="git-gone">gone</span>}
            {!branch.upstream && <span className="git-gone">no remote</span>}
          </div>
        ))}

        <div className="git-caption">Remote · {repo?.remote.length ?? 0}</div>
        {repo?.remote.map((branch) => {
          // `origin/fix/x` becomes the local `fix/x`; a local branch of that name
          // already existing means there is nothing to bring across.
          const local = branch.name.replace(/^[^/]+\//, '');
          const haveIt = repo?.local.some((entry) => entry.name === local);
          return (
            <div key={branch.name} className="git-row is-quiet">
              <span className="git-tick" />
              <span className="git-file-name">{branch.name}</span>
              {!haveIt && (
                <button
                  className="link-btn"
                  title={`Check it out as ${local}, tracking ${branch.name}`}
                  onClick={() =>
                    gitDo(root, 'trackRemote', { remote: branch.name, local }, `Checking out ${local}`)
                  }
                >
                  Check out
                </button>
              )}
            </div>
          );
        })}

        {(repo?.tags.length ?? 0) > 0 && <div className="git-caption">Tags · {repo?.tags.length}</div>}
        {repo?.tags.slice(0, 20).map((tag) => (
          <div key={tag.name} className="git-row is-quiet">
            <span className="git-tick" />
            <span className="git-file-name" style={{ color: 'var(--warn)' }}>{tag.name}</span>
          </div>
        ))}

        {(repo?.stashes.length ?? 0) > 0 && <div className="git-caption">Stashes · {repo?.stashes.length}</div>}
        {repo?.stashes.map((stash) => (
          <div key={stash.ref} className="git-row is-quiet">
            <span className="git-tick" />
            <span className="git-file-name">{stash.subject}</span>
            <button className="link-btn" onClick={() => gitDo(root, 'stashPop', { ref: stash.ref }, 'Restoring')}>
              Pop
            </button>
          </div>
        ))}
      </div>

      <div className="git-branch-detail">
        {!picked ? (
          <p className="empty-state">Pick a branch.</p>
        ) : (
          <>
            {renaming === picked.name ? (
              <input
                className="git-branch-rename"
                autoFocus
                defaultValue={picked.name}
                aria-label={`New name for ${picked.name}`}
                onFocus={(event) => event.currentTarget.select()}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') setRenaming(null);
                  if (event.key !== 'Enter') return;
                  const next = event.currentTarget.value.trim();
                  setRenaming(null);
                  if (next && next !== picked.name) {
                    gitDo(root, 'renameBranch', { from: picked.name, to: next }, `Renaming ${picked.name}`);
                    patch(panelId, { selectedBranch: next });
                  }
                }}
                onBlur={() => setRenaming(null)}
              />
            ) : (
              <div className="git-branch-title">{picked.name}</div>
            )}
            <div className="form-hint">
              {picked.upstream ? `tracks ${picked.upstream}` : 'no upstream'}
            </div>
            <div className="git-standings">
              <div>
                <strong className="is-ahead">{picked.ahead}</strong>
                <span>commits it has that its remote does not</span>
              </div>
              <div>
                <strong className="is-behind">{picked.behind}</strong>
                <span>commits its remote has that it does not</span>
              </div>
            </div>
            <div className="git-branch-actions">
              <button
                className="primary-btn"
                disabled={picked.name === current}
                onClick={() => gitDo(root, 'checkout', { ref: picked.name }, `Checking out ${picked.name}`)}
              >
                Check out
              </button>
              {/* Both sides named. A bare "Merge" is the one everyone gets backwards. */}
              <button
                className="ghost-btn"
                disabled={picked.name === current}
                onClick={() => gitDo(root, 'merge', { ref: picked.name }, `Merging ${picked.name} into ${current}`)}
              >
                Merge into {current}
              </button>
              <button
                className="ghost-btn"
                disabled={picked.name === current}
                onClick={() => gitDo(root, 'rebase', { ref: picked.name }, `Rebasing ${current} onto ${picked.name}`)}
              >
                Rebase {current} onto it
              </button>
              <button
                className="ghost-btn"
                onClick={() => setRenaming(picked.name)}
              >
                Rename
              </button>
              <button
                className="ghost-btn is-danger"
                disabled={picked.name === current}
                onClick={() => gitDo(root, 'deleteBranch', { name: picked.name }, `Deleting ${picked.name}`)}
              >
                Delete
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
