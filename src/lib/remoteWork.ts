import { useStore } from '../state/store';

/*
 * Sessions another of the person's computers asked this one to open: work
 * sent here, or a session handed over.
 *
 * The request arrives in the main process, which cannot open a session; it
 * says there is one to open with a `remote-work` event, and the first window
 * to claim it opens a Claude session in the folder made for that work — in the
 * background, since nobody may be at this computer — and says which session
 * it is. What the session is told is the main process's to say, once it knows
 * the session exists. A session handed over resumes its conversation.
 */
export async function openRemoteWork(id: string): Promise<void> {
  const claim = await window.api.remoteWork.call('claim', { id });
  if (!claim.ok || !claim.take || !claim.cwd) return;
  const store = useStore.getState();
  const known = store.profiles.some((profile) => profile.id === claim.profileId);
  const sessionId = await store.newSession({
    kind: 'claude',
    cwd: String(claim.cwd),
    title: String(claim.title ?? 'work').slice(0, 28),
    // The account its conversation was filed under, so resuming finds it.
    profileId: known ? String(claim.profileId) : undefined,
    resumeSessionId: claim.resume ? String(claim.resume) : undefined,
    focus: false,
  });
  // Not opened: the claim is left to run out, and the other computer is told nothing opened.
  if (!sessionId) return;
  await window.api.remoteWork.call('claim', { id, sessionId });
}

export function watchRemoteWork(): () => void {
  return window.api.remoteWork.onEvent((event) => {
    if (event.type === 'open' && typeof event.id === 'string') void openRemoteWork(event.id).catch(() => undefined);
    // What another computer has to say — it took work, it finished, it needs an answer — on screen where no permission is needed.
    else if (event.type === 'notice') useStore.getState().pushCiNotice({ title: event.title, body: event.body });
  });
}

/**
 * Hand a session over to another computer, and say how that went: it is on
 * its way out of this window, so what is said has to be said where it stays.
 */
export async function handOverSession(sessionId: string, computer: { key: string; label: string }): Promise<void> {
  const say = (title: string, body: string) => useStore.getState().pushCiNotice({ title, body });
  const answer = await window.api.remoteWork.call('handOver', { to: computer.key, sessionId }).catch((error: unknown) => ({ ok: false, error: String(error) }));
  if (!answer.ok) return say(`Not handed over to ${computer.label}`, String(answer.error ?? 'It did not say why.'));
  const job = answer.job ?? {};
  if (job.state === 'working') return say(`Handed over to ${computer.label}`, `${job.title ?? 'The session'} goes on there. It is closed here; its conversation stays in History.`);
  say(`Not handed over to ${computer.label}`, String(job.summary || 'That computer did not take it.'));
}
