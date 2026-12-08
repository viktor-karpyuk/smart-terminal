/// <reference path="../global.d.ts" />
/**
 * The housekeeping panel's arithmetic, kept out of the component so it can be
 * tested without a window: which items the one big button takes, how a list is
 * filtered by age and weight, and how a number or an age reads.
 */

const DAY = 86_400_000;

/** Bytes for people: 1.4 GB, 812 MB, 3 KB. The same shape the main process uses. */
export function formatBytes(n: number | null | undefined): string {
  const value = Math.max(0, Number(n) || 0);
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size >= 100 ? Math.round(size) : size >= 10 ? size.toFixed(1) : size.toFixed(2)} ${units[unit]}`;
}

/** Whole days since a timestamp; null when there is none. */
export function idleDays(at: number | null | undefined, now = Date.now()): number | null {
  if (!Number.isFinite(at as number) || at === null || at === undefined) return null;
  return Math.max(0, Math.floor((now - at) / DAY));
}

/** "today", "3 days", "2 months" — how long something has been left. */
export function describeIdle(at: number | null | undefined, now = Date.now()): string {
  const days = idleDays(at, now);
  if (days === null) return '—';
  if (days === 0) return 'today';
  if (days === 1) return '1 day';
  if (days < 30) return `${days} days`;
  if (days < 365) {
    const months = Math.floor(days / 30);
    return months === 1 ? '1 month' : `${months} months`;
  }
  const years = Math.floor(days / 365);
  return years === 1 ? '1 year' : `${years} years`;
}

/**
 * What the one button removes: everything that comes back by itself, nothing
 * in the way, and not the newest downloaded update — that one is waiting to be
 * installed, and taking it means downloading it again.
 */
export function freeable(items: HousekeepingItem[]): HousekeepingItem[] {
  return items.filter((one) => one.reversible && one.blockers.length === 0 && !(one.kind === 'installer' && one.state === 'latest'));
}

export interface SessionFilter {
  /** Keep only sessions idle at least this many days; 0 keeps all. */
  olderThanDays: number;
  /** Keep only sessions at least this heavy; 0 keeps all. */
  minBytes: number;
  /** Include the ones still running (shown, never removable). */
  includeOpen: boolean;
  /** Words that must appear in the title, the folder or the account; empty keeps all. */
  query?: string;
  /** One account's sessions only; empty keeps all. */
  profile?: string;
  /** 'claude' or 'shell'; empty keeps all. */
  sessionKind?: string;
  /** Only sessions that kept a conversation or a copy (bytes > 0). */
  withConversation?: boolean;
  /** 'running' | 'ended' | 'any'; when set it overrides includeOpen. */
  status?: 'any' | 'running' | 'ended';
  /** Keep sessions active on or after this time (ms). */
  activeSince?: number | null;
  /** Keep sessions whose last activity is on or before this time (ms): inactive since then. */
  inactiveSince?: number | null;
}

/** The sessions a filter keeps, the order unchanged. An unknown age never passes an age filter. */
export function filterSessions(items: HousekeepingItem[], filter: SessionFilter, now = Date.now()): HousekeepingItem[] {
  const words = (filter.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter((one) => {
    if (one.kind !== 'session') return false;
    if (filter.status === 'running' && one.state !== 'open') return false;
    if (filter.status === 'ended' && one.state === 'open') return false;
    if (!filter.status && !filter.includeOpen && one.state === 'open') return false;
    if (filter.activeSince && (one.lastActivityAt === null || one.lastActivityAt < filter.activeSince)) return false;
    if (filter.inactiveSince && one.lastActivityAt !== null && one.lastActivityAt > filter.inactiveSince) return false;
    if (filter.minBytes > 0 && one.bytes < filter.minBytes) return false;
    if (filter.withConversation && one.bytes <= 0) return false;
    if (filter.profile && String(one.meta?.profile ?? '') !== filter.profile) return false;
    if (filter.sessionKind && String(one.meta?.sessionKind ?? '') !== filter.sessionKind) return false;
    if (words.length) {
      const hay = `${one.label} ${one.path ?? ''} ${String(one.meta?.profile ?? '')} ${one.detail ?? ''}`.toLowerCase();
      if (!words.every((w) => hay.includes(w))) return false;
    }
    if (filter.olderThanDays > 0) {
      const days = idleDays(one.lastActivityAt, now);
      if (days === null || days < filter.olderThanDays) return false;
    }
    return true;
  });
}

/** The accounts and kinds present among the sessions, for the filter's menus. */
export function sessionFacets(items: HousekeepingItem[]): { profiles: string[]; kinds: string[] } {
  const profiles = new Set<string>();
  const kinds = new Set<string>();
  for (const one of items) {
    if (one.kind !== 'session') continue;
    if (one.meta?.profile) profiles.add(String(one.meta.profile));
    if (one.meta?.sessionKind) kinds.add(String(one.meta.sessionKind));
  }
  return { profiles: [...profiles].sort(), kinds: [...kinds].sort() };
}

export interface WorktreeFilter {
  /** Keep only worktrees idle at least this many days; 0 keeps all. */
  olderThanDays: number;
  /** Keep only the finished ones: merged, or branch deleted on origin. */
  finishedOnly: boolean;
}

/** The worktree items a filter keeps. An unknown age never passes an age filter. */
export function filterWorktrees(items: HousekeepingItem[], filter: WorktreeFilter, now = Date.now()): HousekeepingItem[] {
  return items.filter((one) => {
    if (one.kind !== 'worktree') return false;
    if (filter.finishedOnly && !one.meta?.finished) return false;
    if (filter.olderThanDays > 0) {
      const days = idleDays(one.lastActivityAt, now);
      if (days === null || days < filter.olderThanDays) return false;
    }
    return true;
  });
}

export type HousekeepingTab = 'sessions' | 'worktrees' | 'app' | 'health' | 'log';

/** The tab a health metric belongs to, for a notification or a menu entry. */
export function tabFor(metric: string | null | undefined): HousekeepingTab {
  if (!metric) return 'health';
  if (metric.startsWith('worktrees') || metric === 'budget.worktrees.bytes') return 'worktrees';
  if (metric.startsWith('db.') || metric === 'budget.app.bytes') return 'app';
  return 'health';
}

/** Whether a string names a tab. */
export function isTab(value: unknown): value is HousekeepingTab {
  return value === 'sessions' || value === 'worktrees' || value === 'app' || value === 'health' || value === 'log';
}

/**
 * Which running Claude sessions to pause to get under the cap: minimized ones
 * only, the longest quiet first; never a visible one, never one mid-turn.
 */
export function pickToPause(sessions: { id: string; minimized: boolean; busy: boolean; lastActivityAt: number }[], count: number): string[] {
  return sessions
    .filter((s) => s.minimized && !s.busy)
    .sort((a, b) => a.lastActivityAt - b.lastActivityAt)
    .slice(0, Math.max(0, count))
    .map((s) => s.id);
}

/** The share of the machine the sessions get until somebody says otherwise. */
export const RESOURCE_DEFAULT_SHARE = 0.3;

/** That share of this machine, in whole cores and whole GB, and never less than one of either. */
export function defaultLimits(machine: { cores: number; memoryBytes: number }): { limitCores: number; limitMemoryGb: number } {
  return {
    limitCores: Math.max(1, Math.round(machine.cores * RESOURCE_DEFAULT_SHARE)),
    limitMemoryGb: Math.max(1, Math.round((machine.memoryBytes / 1024 ** 3) * RESOURCE_DEFAULT_SHARE)),
  };
}

/** What the main process measured of the sessions, against the limits set. See electron/resource-governor.js. */
export interface ResourceUsage {
  machine: { cores: number; memoryBytes: number };
  limits: { cores: number; memoryBytes: number };
  used: { cores: number; memoryBytes: number };
  over: { cores: boolean; memory: boolean };
  sessions: { ptyId: string; rss: number; cpu: number; held: boolean }[];
}

/**
 * What to do about a measurement that is over a limit.
 *
 * Memory: Claude sessions nobody is looking at and that are not mid-turn are
 * paused, the heaviest first, until what is left fits. CPU: every session
 * that is not on screen is held in the background — and stays held until the
 * load is well under the line (70%), not just under it, or holding and letting
 * go would alternate every few seconds. What is on screen is never chosen.
 */
export function governResources(
  usage: ResourceUsage,
  sessions: { id: string; ptyId: string | null; kind: string; running: boolean; visible: boolean; busy: boolean }[],
  holding: boolean,
): { pause: string[]; hold: string[]; holding: boolean; stuck: boolean } {
  const weight = new Map(usage.sessions.map((one) => [one.ptyId, one]));
  const pause: string[] = [];
  let stuck = false;
  if (usage.over.memory) {
    let excess = usage.used.memoryBytes - usage.limits.memoryBytes;
    const able = sessions
      .filter((s) => s.kind === 'claude' && s.running && !s.visible && !s.busy && s.ptyId && weight.has(s.ptyId))
      .sort((a, b) => (weight.get(b.ptyId as string)?.rss ?? 0) - (weight.get(a.ptyId as string)?.rss ?? 0));
    for (const one of able) {
      if (excess <= 0) break;
      pause.push(one.id);
      excess -= weight.get(one.ptyId as string)?.rss ?? 0;
    }
    stuck = excess > 0;
  }
  const limit = usage.limits.cores;
  const keep = Boolean(limit) && (usage.over.cores || (holding && usage.used.cores > limit * 0.7));
  const hold = keep
    ? sessions.filter((s) => s.running && !s.visible && s.ptyId && !pause.includes(s.id)).map((s) => s.ptyId as string)
    : [];
  return { pause, hold, holding: keep, stuck };
}

/** The items in one bucket, largest first. */
export function inBucket(items: HousekeepingItem[], bucket: HousekeepingBucket): HousekeepingItem[] {
  return items.filter((one) => one.bucket === bucket);
}

/** Sum of bytes over items — what a selection weighs. */
export function weigh(items: HousekeepingItem[]): number {
  return items.reduce((sum, one) => sum + one.bytes, 0);
}

/** The share of a disk in use, as a whole percentage; null when the disk did not say. */
export function diskUsedPercent(disk: { free: number | null; total: number | null }): number | null {
  if (!disk.total || disk.free === null) return null;
  return Math.round(((disk.total - disk.free) / disk.total) * 100);
}

/**
 * Items with a size that landed, by path, folded into the list without
 * reordering it. A partial size is a walk still going: the number is shown,
 * the row stays marked unmeasured.
 */
export function withSize(items: HousekeepingItem[], path: string, bytes: number, partial = false): HousekeepingItem[] {
  let changed = false;
  const next = items.map((one) => {
    if (one.path !== path) return one;
    changed = true;
    return { ...one, bytes, meta: { ...(one.meta ?? {}), sized: partial ? false : true, partial } };
  });
  return changed ? next : items;
}
