import { useStore } from '../state/store';

/*
 * The review plan's sessions that resolve a stuck pull request.
 *
 * The plan runs in the main process and cannot open a session; it says so with
 * a `plan-resolve` event, and the first window to claim it opens a Claude
 * session in the pull request's workshop, in the background, and hands it the
 * plan's brief. When the session has written how it went, the plan says
 * `plan-resolve-close` and the session is closed here.
 */
function signedInProfile(): string | undefined {
  const { profiles, settings, authByProfile } = useStore.getState();
  const usual = profiles.find((profile) => profile.id === settings.defaultProfileId) ?? profiles[0];
  if (usual && authByProfile[usual.id]?.loggedIn !== false) return usual.id;
  return profiles.find((profile) => authByProfile[profile.id]?.loggedIn)?.id ?? usual?.id;
}

export async function openPlanResolver(key: string): Promise<void> {
  const claim = await window.api.review.call('planResolveClaim', { key });
  if (!claim.ok || !claim.take || !claim.brief || !claim.cwd) return;
  const store = useStore.getState();
  const sessionId = await store.newSession({
    kind: 'claude',
    cwd: String(claim.cwd),
    title: String(claim.title ?? 'plan').slice(0, 28),
    profileId: signedInProfile(),
    focus: false,
  });
  if (!sessionId) return;
  const kept = await window.api.review.call('planResolveClaim', { key, sessionId });
  if (kept?.close) {
    await window.api.sessions.stop(sessionId).catch(() => undefined);
    return;
  }
  await window.api.analysis.handOver(sessionId, String(claim.brief));
}

export function watchPlanResolvers(): () => void {
  return window.api.review.onEvent((event) => {
    if (event.type === 'plan-resolve' && typeof event.key === 'string') {
      void openPlanResolver(event.key).catch(() => undefined);
    } else if (event.type === 'plan-resolve-close' && typeof event.sessionId === 'string') {
      const id = event.sessionId;
      if (useStore.getState().sessions[id]) void window.api.sessions.stop(id).catch(() => undefined);
    }
  });
}
