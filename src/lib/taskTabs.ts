import { create } from 'zustand';

/** What a session's tab says about the Timelogbook task it was started for. */
export interface TaskTab {
  sessionId: string;
  key: string;
  title: string;
  priority: { code?: string; label?: string } | null;
  status: { label?: string; category?: string } | null;
  type: { code?: string; label?: string } | null;
  stage: 'started' | 'pr' | 'merged' | string;
  pr: { number?: number | null; url?: string | null; state?: string } | null;
  branch: string;
  minutes: number;
  suggest: { label?: string; stage?: string } | null;
}

/**
 * The sessions working on a task, by session: read from the Tasks service and
 * read again whenever it says a task started, moved or followed its pull
 * request. Kept apart from the main store, so a change here only re-renders the
 * tabs it concerns.
 */
export const useTaskTabs = create<{ bySession: Record<string, TaskTab> }>(() => ({ bySession: {} }));

let started = false;
let pending: number | null = null;

function read() {
  if (pending !== null) return;
  pending = window.setTimeout(async () => {
    pending = null;
    try {
      const answer = (await window.api.taskBoard.call('tabs', {})) as { ok?: boolean; tabs?: TaskTab[] };
      if (answer.ok === false) return;
      const bySession: Record<string, TaskTab> = {};
      for (const tab of answer.tabs ?? []) bySession[tab.sessionId] = tab;
      const before = useTaskTabs.getState().bySession;
      if (JSON.stringify(before) !== JSON.stringify(bySession)) useTaskTabs.setState({ bySession });
    } catch {
      /* Tasks not running: no tab says anything */
    }
  }, 150);
}

/** Start following the Tasks service, once per window. */
export function followTaskTabs() {
  if (started || !window.api?.taskBoard) return;
  started = true;
  read();
  window.api.taskBoard.onEvent(() => read());
  // A session that ended stops being a task's: asked again now and then, not on every change of the store.
  window.setInterval(read, 30_000);
}
