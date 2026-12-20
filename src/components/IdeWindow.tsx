import { useEffect, useRef, useState } from 'react';
import { allTabs } from '../state/layout';
import { moveBackToWorkbench, useStore } from '../state/store';
import { FilesPanel } from './FilesPanel';
import { Popover } from './Popover';
import { ProjectBranchWidget } from './ProjectBranches';
import { UsageGauge } from './UsageGauge';
import { repoColour } from '../lib/projectGit';
import { openProjectStructure } from '../lib/projectStructure';
import { dirtyTotal } from '../lib/dirtyIndex';

/*
 * A project in a window of its own, the way IntelliJ opens one: its name and
 * branch across the top, the project — tree, editor, tool windows — filling
 * the rest, and the open file's place and format along the foot. Nothing of the
 * workbench around it: no sessions sidebar, no splits, no dock of things set
 * aside. Its terminal and its tools are the project's own, as they were in the
 * tab it came from, and it goes back to being that tab with one click.
 */

/** The one folder panel an IDE window is showing. */
function useIdePanelId(): string | null {
  return useStore((s) => allTabs(s.layout).find((id) => s.panels[id]?.kind === 'files') ?? null);
}

function projectName(root: string) {
  return root.split('/').filter(Boolean).pop() ?? root;
}

/** IntelliJ's square of initials: the first letter of the first word and of the last. */
function initials(name: string) {
  const words = name.split(/[-_.\s]+/).filter(Boolean);
  if (!words.length) return '?';
  return (words.length === 1 ? words[0].slice(0, 2) : words[0][0] + words[words.length - 1][0]).toUpperCase();
}

export function IdeWindow() {
  const panelId = useIdePanelId();
  const ready = useStore((s) => s.ready);
  const root = useStore((s) => {
    const panel = panelId ? s.panels[panelId] : null;
    return panel?.kind === 'files' ? panel.root : null;
  });

  useEffect(() => {
    if (root) document.title = projectName(root);
  }, [root]);

  return (
    <>
      <IdeTitleBar panelId={panelId} root={root} />
      <main className="ide-body">
        {!ready ? (
          <div className="boot">Starting…</div>
        ) : panelId ? (
          <div className="ide-project">
            <FilesPanel key={panelId} panelId={panelId} />
          </div>
        ) : (
          <div className="ide-empty">
            <p>This window's project went back to Smart Terminal.</p>
          </div>
        )}
      </main>
      <IdeStatusBar panelId={panelId} root={root} />
    </>
  );
}

function IdeTitleBar({ panelId, root }: { panelId: string | null; root: string | null }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const chip = useRef<HTMLButtonElement>(null);
  const setAppearanceOpen = useStore((s) => s.setAppearanceOpen);
  const profileId = useStore((s) => s.settings.defaultProfileId ?? s.profiles[0]?.id ?? null);
  const name = root ? projectName(root) : '';

  const back = async () => {
    setMenuOpen(false);
    const answer = await moveBackToWorkbench();
    if (!answer.ok) setProblem(answer.error ?? 'It could not be moved back.');
  };

  return (
    <header className={`ide-titlebar${window.api.platform === 'darwin' ? ' is-mac' : ''}`}>
      <div className="ide-titlebar-left">
        {root && (
          <button ref={chip} className={`ide-project-chip${menuOpen ? ' is-open' : ''}`} onClick={() => setMenuOpen((open) => !open)} title={root}>
            <span className="ide-project-badge" style={{ background: repoColour(name) }}>
              {initials(name)}
            </span>
            <span className="ide-project-name">{name}</span>
            <span className="git-branch-caret">⌄</span>
          </button>
        )}
        {panelId && <ProjectBranchWidget panelId={panelId} />}
        {menuOpen && root && (
          <Popover anchorEl={chip.current} onClose={() => setMenuOpen(false)}>
            <div className="ide-project-menu">
              <button className="menu-item" onClick={() => void back()}>
                <span>Move Back to Smart Terminal</span>
                <kbd>⌥⌘E</kbd>
              </button>
              <button
                className="menu-item"
                onClick={() => {
                  setMenuOpen(false);
                  openProjectStructure(root, 'project');
                }}
              >
                <span>Project Structure…</span>
                <kbd>⌘;</kbd>
              </button>
              <button
                className="menu-item"
                onClick={() => {
                  setMenuOpen(false);
                  window.api.files.reveal(root);
                }}
              >
                <span>Reveal in Finder</span>
              </button>
            </div>
          </Popover>
        )}
        {problem && <span className="ide-problem" title={problem}>{problem}</span>}
      </div>
      <div className="ide-titlebar-right">
        {profileId && <UsageGauge profileId={profileId} />}
        <button className="ide-title-btn" title="Search Everywhere (double ⇧)" aria-label="Search everywhere" onClick={() => window.dispatchEvent(new Event('st:search-everywhere'))}>
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <circle cx="7" cy="7" r="4.5" />
            <path d="m10.5 10.5 3.5 3.5" />
          </svg>
        </button>
        <button className="ide-title-btn" title="Move Back to Smart Terminal (⌥⌘E)" aria-label="Move back to Smart Terminal" onClick={() => void back()}>
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            <rect x="4.5" y="2.5" width="9.5" height="9" rx="1.2" />
            <path d="M2 6v7.5h7.5M2 13.5 7 8.5" />
          </svg>
        </button>
        <button className="ide-title-btn" title="Settings" aria-label="Settings" onClick={() => setAppearanceOpen(true)}>
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
            <circle cx="8" cy="8" r="2.2" />
            <path d="M8 1.8v1.8M8 12.4v1.8M1.8 8h1.8M12.4 8h1.8M3.6 3.6l1.3 1.3M11.1 11.1l1.3 1.3M3.6 12.4l1.3-1.3M11.1 4.9l1.3-1.3" />
          </svg>
        </button>
      </div>
    </header>
  );
}

/** How the open file is written: its line ends, and what it indents with. */
function formatOf(text: string) {
  const lineEnd = /\r\n/.test(text) ? 'CRLF' : 'LF';
  const lines = text.split(/\r?\n/, 400);
  if (lines.some((line) => line.startsWith('\t'))) return { lineEnd, indent: 'Tab' };
  const widths = lines.map((line) => /^( +)\S/.exec(line)?.[1].length ?? 0).filter((n) => n > 0);
  const smallest = widths.length ? Math.min(...widths) : 4;
  return { lineEnd, indent: `${smallest === 2 || smallest === 4 || smallest === 8 ? smallest : 4} spaces` };
}

function IdeStatusBar({ panelId, root }: { panelId: string | null; root: string | null }) {
  const active = useStore((s) => {
    const panel = panelId ? s.panels[panelId] : null;
    return panel?.kind === 'files' ? panel.active : null;
  });
  const buffer = useStore((s) => (active ? s.buffers[active] : undefined));
  const unsaved = useStore((s) => dirtyTotal(s.buffers));
  const format = buffer && !buffer.loading ? formatOf(buffer.text) : null;
  const crumbs = root && active && active.startsWith(`${root}/`) ? [projectName(root), ...active.slice(root.length + 1).split('/')] : active ? [active.split('/').pop() ?? active] : root ? [projectName(root)] : [];

  return (
    <footer className="ide-statusbar">
      <span className="ide-crumbs">
        {crumbs.map((crumb, index) => (
          <span key={`${index}:${crumb}`} className={index === crumbs.length - 1 ? 'is-last' : undefined}>
            {index > 0 && <i>›</i>}
            {crumb}
          </span>
        ))}
      </span>
      <span style={{ flex: 1 }} />
      {unsaved > 0 && <span className="ide-status-unsaved">{unsaved} unsaved</span>}
      {format && (
        <>
          <span>{format.lineEnd}</span>
          <span>UTF-8</span>
          <span>{format.indent}</span>
        </>
      )}
      {buffer?.readOnly && <span>read-only</span>}
    </footer>
  );
}
