import { useStore } from '../state/store';

/*
 * IntelliJ's two arrows beside a repository: a blue one coming in for the
 * commits waiting upstream — new code, a merged pull request — and a green
 * one going out for the commits here that the remote does not have yet.
 * Nothing at all when the branch is level with its upstream.
 */

function Arrow({ way }: { way: 'in' | 'out' }) {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {way === 'in' ? <path d="M9.5 2.5 3 9M3 4.2V9h4.8" /> : <path d="M2.5 9.5 9 3M4.2 3H9v4.8" />}
    </svg>
  );
}

export function SyncCounts({ incoming, outgoing, what = 'this repository' }: { incoming: number; outgoing: number; what?: string }) {
  if (!incoming && !outgoing) return null;
  return (
    <span className="repo-sync">
      {incoming > 0 && (
        <span className="repo-sync-in" title={`${incoming} incoming commit${incoming === 1 ? '' : 's'} to pull into ${what}`}>
          <Arrow way="in" />
          {incoming}
        </span>
      )}
      {outgoing > 0 && (
        <span className="repo-sync-out" title={`${outgoing} outgoing commit${outgoing === 1 ? '' : 's'} in ${what} to push`}>
          <Arrow way="out" />
          {outgoing}
        </span>
      )}
    </span>
  );
}

/** The arrows for one checkout, read from the state the Git panel keeps of it. */
export function RepoSync({ root }: { root: string }) {
  const behind = useStore((s) => s.repos[root]?.behind ?? 0);
  const ahead = useStore((s) => s.repos[root]?.ahead ?? 0);
  const name = root.split('/').filter(Boolean).pop() ?? root;
  return <SyncCounts incoming={behind} outgoing={ahead} what={name} />;
}
