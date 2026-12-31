import { useEffect, useState } from 'react';
import { useStore } from '../state/store';
import { formatBytes } from '../lib/labels';
import type { Settings } from '../state/types';
import type { SetupInventory, SetupItem, SetupKept, SetupPreview, SetupProgress, SetupReport, SetupSection, SetupServer } from '../global';
import { Group, Toggle } from './AppearancePanel';

/**
 * Moving to another computer.
 *
 * One file holds what makes this app yours — the accounts, the repositories
 * and where they were cloned from, the Code Reviewer with its tokens and
 * rules, the Jenkins servers, the database connections, the saved forwards —
 * sealed with a passphrase, because the keychain those secrets live under
 * here does not leave this machine. Opening it elsewhere clones the
 * repositories again and adds the rest; it never replaces what is already
 * there.
 *
 * The file itself never reaches this page: the passphrase goes one way, and
 * names and counts come back.
 */

const MIN_PASSPHRASE = 8;

const PARTS: Array<{ id: SetupSection; label: string; hint: string }> = [
  { id: 'accounts', label: 'Accounts', hint: 'Each one signs in to Claude again on the other computer.' },
  { id: 'repos', label: 'Repositories', hint: 'The folders you have worked in, cloned again from where they came from.' },
  { id: 'review', label: 'Code Reviewer', hint: 'Its repositories with their tokens, its settings and its guidelines.' },
  { id: 'jenkins', label: 'Jenkins servers', hint: 'With their tokens.' },
  { id: 'databases', label: 'Database connections', hint: 'With their passwords.' },
  { id: 'forwards', label: 'Port forwards', hint: 'Groups and profiles included. They arrive switched off.' },
  { id: 'settings', label: 'Settings', hint: 'Look, terminal, files and sessions.' },
];

const LABEL: Record<SetupSection, string> = {
  accounts: 'Accounts',
  files: 'Files',
  repos: 'Repositories',
  review: 'Code Reviewer',
  jenkins: 'Jenkins servers',
  databases: 'Database connections',
  forwards: 'Port forwards',
  settings: 'Settings',
};

const ORDER: SetupSection[] = ['accounts', 'files', 'repos', 'review', 'jenkins', 'databases', 'forwards', 'settings'];

export function TransferSection() {
  // Asked once per visit: whether the company's server is there to keep the file, and whether it already holds one.
  const [server, setServer] = useState<SetupServer | null>(null);
  const refresh = () => window.api.setup.server().then(setServer, () => setServer(null));
  useEffect(() => {
    refresh();
  }, []);
  return (
    <>
      <ExportGroup server={server} onKept={refresh} />
      <ImportGroup server={server} />
    </>
  );
}

function whenKept(kept: SetupKept) {
  return `${new Date(kept.updatedAt).toLocaleString()}${kept.device ? `, from ${kept.device}` : ''}`;
}

function count(inventory: SetupInventory | null, id: SetupSection): string {
  if (!inventory) return '';
  const n = id === 'accounts' ? inventory.accounts : id === 'review' ? inventory.review : id === 'jenkins' ? inventory.jenkins : id === 'databases' ? inventory.databases : id === 'forwards' ? inventory.forwards : null;
  return n === null ? '' : ` — ${n}`;
}

function ExportGroup({ server, onKept }: { server: SetupServer | null; onKept(): void }) {
  const [inventory, setInventory] = useState<SetupInventory | null>(null);
  const [parts, setParts] = useState<Set<SetupSection>>(() => new Set(PARTS.map((part) => part.id)));
  const [files, setFiles] = useState<Set<string>>(() => new Set());
  const [passphrase, setPassphrase] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ name: string; kept: boolean; left: Array<{ section: string; name: string; reason: string }> } | null>(null);

  useEffect(() => {
    let live = true;
    window.api.setup.inventory().then((found) => live && setInventory(found));
    return () => {
      live = false;
    };
  }, []);

  const flip = <T,>(set: Set<T>, value: T, on: boolean) => {
    const next = new Set(set);
    if (on) next.add(value);
    else next.delete(value);
    return next;
  };

  const short = passphrase.length < MIN_PASSPHRASE;
  const differs = passphrase !== again;
  const nothing = parts.size === 0 && files.size === 0;

  const save = async (where: 'file' | 'server') => {
    setBusy(true);
    setError(null);
    setDone(null);
    const options = {
      passphrase,
      sections: [...parts, ...(files.size ? (['files'] as SetupSection[]) : [])],
      files: [...files],
      settings: parts.has('settings') ? useStore.getState().settings : null,
    };
    const answer = where === 'server' ? await window.api.setup.keep(options) : await window.api.setup.export(options);
    setBusy(false);
    if (!answer.ok) return setError(answer.error);
    // Cancelled at the save dialog: nothing was made.
    if (!('name' in answer)) return;
    setPassphrase('');
    setAgain('');
    setDone({ name: answer.name, kept: where === 'server', left: answer.left });
    if (where === 'server') onKept();
  };

  const [removing, setRemoving] = useState(false);
  const remove = async () => {
    if (!removing) return setRemoving(true);
    setRemoving(false);
    const answer = await window.api.setup.unkeep();
    if (!answer.ok) return setError(answer.error);
    setDone(null);
    onKept();
  };

  return (
    <Group
      title="Take your setup to another computer"
      hint="One file with what makes this app yours, sealed with a passphrase you choose. Open it from Settings on the other computer and it clones your repositories and adds the rest."
    >
      {PARTS.map((part) => (
        <Toggle
          key={part.id}
          label={
            <>
              {part.label}
              <em className="share">{count(inventory, part.id)}</em>
            </>
          }
          hint={part.hint}
          checked={parts.has(part.id)}
          onChange={(on) => setParts(flip(parts, part.id, on))}
        />
      ))}

      {inventory && inventory.files.length > 0 && (
        <div className="transfer-files">
          <p className="form-hint">
            Files from your home folder that the rest leans on — cloning over SSH needs the key. Nothing is ticked for you: a
            private key in this file is as safe as the passphrase you give it.
          </p>
          {inventory.files.map((file) => (
            <label key={file.path} className="transfer-file">
              <input type="checkbox" checked={files.has(file.path)} onChange={(event) => setFiles(flip(files, file.path, event.target.checked))} />
              <code>{file.path}</code>
              <small>{formatBytes(file.bytes)}</small>
            </label>
          ))}
        </div>
      )}

      <div className="transfer-pass">
        <input
          className="settings-input"
          type="password"
          placeholder="Passphrase"
          autoComplete="new-password"
          value={passphrase}
          onChange={(event) => setPassphrase(event.target.value)}
        />
        <input
          className="settings-input"
          type="password"
          placeholder="Again"
          autoComplete="new-password"
          value={again}
          onChange={(event) => setAgain(event.target.value)}
        />
        <button className="primary-btn" disabled={busy || short || differs || nothing} onClick={() => save('file')}>
          {busy ? 'Sealing…' : 'Export…'}
        </button>
        {server?.signedIn && (
          <button className="ghost-btn" disabled={busy || short || differs || nothing} onClick={() => save('server')}>
            Keep on {server.server}
          </button>
        )}
      </div>
      <p className="form-hint">
        {passphrase && short
          ? `At least ${MIN_PASSPHRASE} characters.`
          : again && differs
            ? 'The two do not match.'
            : 'There is no way back into the file without the passphrase. Tell it to the other computer some other way than the file travels.'}
      </p>
      {error && <p className="form-hint transfer-error">{error}</p>}
      {done && (
        <p className="form-hint transfer-done">
          {done.kept ? 'Kept on' : 'Saved as'} <code>{done.name}</code>.
          {done.left.map((one) => (
            <span key={`${one.section}:${one.name}`} className="transfer-left">
              {one.name}: {one.reason}.
            </span>
          ))}
        </p>
      )}
      {server?.signedIn && (
        <p className="form-hint">
          {server.kept ? (
            <>
              A setup is kept on <code>{server.server}</code> since {whenKept(server.kept)}. Keeping another replaces it.{' '}
              <button className={`ghost-btn tiny${removing ? ' is-danger' : ''}`} onClick={remove}>
                {removing ? 'Sure? Remove' : 'Remove it'}
              </button>
            </>
          ) : (
            <>
              Kept on <code>{server.server}</code>, it is there when you sign in on another computer. It is sealed here first: the
              server stores it and cannot read it.
            </>
          )}
          {server.error ? <span className="transfer-left">{server.error}</span> : null}
        </p>
      )}
    </Group>
  );
}

type Chosen = { name: string; createdAt: string; app: string; platform: string };

function ImportGroup({ server }: { server: SetupServer | null }) {
  const [file, setFile] = useState<Chosen | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [preview, setPreview] = useState<SetupPreview | null>(null);
  const [parts, setParts] = useState<Set<SetupSection>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<SetupProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<SetupReport | null>(null);

  useEffect(() => window.api.setup.onProgress(setProgress), []);
  // A file that was read and not used is not kept waiting behind a closed window.
  useEffect(() => () => window.api.setup.forget(), []);

  const reset = () => {
    setFile(null);
    setPassphrase('');
    setPreview(null);
    setProgress(null);
    setError(null);
  };

  const choose = async (from: 'file' | 'server' = 'file') => {
    reset();
    setReport(null);
    const answer = from === 'server' ? await window.api.setup.fetch() : await window.api.setup.pick();
    if (!answer.ok) return setError(answer.error);
    if (!('name' in answer)) return;
    setFile({ name: answer.name, createdAt: answer.createdAt, app: answer.app, platform: answer.platform });
  };

  const unlock = async () => {
    setBusy(true);
    setError(null);
    const answer = await window.api.setup.unlock(passphrase);
    setBusy(false);
    setPassphrase('');
    if (!answer.ok) return setError(answer.error);
    setPreview(answer.preview);
    setParts(new Set(ORDER.filter((id) => answer.preview[id]?.length)));
  };

  const bring = async () => {
    setBusy(true);
    setError(null);
    const answer = await window.api.setup.apply([...parts]);
    setBusy(false);
    if (!answer.ok) return setError(answer.error);
    if (answer.settings) useStore.getState().updateSettings(knownSettings(answer.settings));
    // Accounts that arrived are accounts the rest of the app should know about now, not at the next launch.
    useStore.setState({ profiles: await window.api.profiles.list() });
    reset();
    setReport(answer.result);
  };

  const when = (iso: string) => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
  };

  return (
    <Group
      title="Bring a setup here"
      hint="Open a setup file made on another computer. It only adds: whatever is already here under the same name is left exactly as it is."
    >
      {!file && (
        <div className="settings-foot transfer-start">
          <button className="ghost-btn" onClick={() => choose('file')}>
            Choose a setup file…
          </button>
          {server?.signedIn && server.kept && (
            <button className="primary-btn" onClick={() => choose('server')}>
              Bring it from {server.server}
            </button>
          )}
        </div>
      )}

      {file && !preview && (
        <>
          <p className="form-hint">
            <code>{file.name}</code> — made {when(file.createdAt)}
            {file.platform ? ` on ${platformName(file.platform)}` : ''}.
          </p>
          <div className="transfer-pass">
            <input
              className="settings-input"
              type="password"
              placeholder="Its passphrase"
              autoComplete="off"
              autoFocus
              value={passphrase}
              onChange={(event) => setPassphrase(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && passphrase && !busy) unlock();
              }}
            />
            <button className="primary-btn" disabled={busy || !passphrase} onClick={unlock}>
              {busy ? 'Opening…' : 'Open'}
            </button>
            <button className="ghost-btn" disabled={busy} onClick={reset}>
              Cancel
            </button>
          </div>
        </>
      )}

      {file && preview && (
        <>
          {ORDER.filter((id) => preview[id]?.length).map((id) => (
            <PreviewPart
              key={id}
              id={id}
              items={preview[id] ?? []}
              checked={parts.has(id)}
              disabled={busy}
              onChange={(on) => {
                const next = new Set(parts);
                if (on) next.add(id);
                else next.delete(id);
                setParts(next);
              }}
            />
          ))}
          <div className="transfer-pass">
            <button className="primary-btn" disabled={busy || parts.size === 0} onClick={bring}>
              {busy ? progressWords(progress) : 'Import'}
            </button>
            <button className="ghost-btn" disabled={busy} onClick={reset}>
              Cancel
            </button>
          </div>
        </>
      )}

      {error && <p className="form-hint transfer-error">{error}</p>}
      {report && <Report report={report} />}
    </Group>
  );
}

function PreviewPart({
  id,
  items,
  checked,
  disabled,
  onChange,
}: {
  id: SetupSection;
  items: SetupItem[];
  checked: boolean;
  disabled: boolean;
  onChange(on: boolean): void;
}) {
  const here = items.filter((item) => item.exists).length;
  return (
    <div className="transfer-part">
      <Toggle
        label={
          <>
            {LABEL[id]}
            <em className="share"> — {items.length}</em>
          </>
        }
        hint={here ? `${here} already here, left as ${here === 1 ? 'it is' : 'they are'}.` : undefined}
        checked={checked}
        disabled={disabled}
        onChange={onChange}
      />
      <ul className="transfer-list">
        {items.map((item) => (
          <li key={`${item.name}|${item.detail}`} className={item.exists ? 'is-here' : ''}>
            <span>{item.name}</span>
            <small>{item.exists ? 'already here' : item.detail}</small>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Report({ report }: { report: SetupReport }) {
  const parts = ORDER.filter((id) => report[id]);
  if (!parts.length) return <p className="form-hint">Nothing was imported.</p>;
  return (
    <div className="transfer-report">
      {parts.map((id) => {
        const part = report[id]!;
        return (
          <div key={id}>
            <strong>{LABEL[id]}</strong>
            <small>
              {part.added.length} added
              {part.skipped.length ? ` · ${part.skipped.length} already here` : ''}
              {part.failed.length ? ` · ${part.failed.length} not brought` : ''}
            </small>
            {part.failed.map((one) => (
              <p key={one.name} className="form-hint transfer-error">
                {one.name}: {one.reason}
              </p>
            ))}
          </div>
        );
      })}
      {report.accounts?.added.length ? (
        <p className="form-hint">Each account that arrived needs to sign in to Claude once on this computer.</p>
      ) : null}
      {report.review?.added.length ? (
        <p className="form-hint">Automatic reviews and announcements arrived switched off, so two computers do not answer the same pull request. Turn them on in the Code Reviewer when this is the one doing it.</p>
      ) : null}
    </div>
  );
}

function progressWords(step: SetupProgress | null) {
  if (!step) return 'Importing…';
  if (step.section === 'repos' && step.total) return `Cloning ${Math.min(step.done + 1, step.total)} of ${step.total}…`;
  return `${LABEL[step.section] ?? 'Importing'}…`;
}

function platformName(platform: string) {
  return platform === 'darwin' ? 'a Mac' : platform === 'linux' ? 'Linux' : platform === 'win32' ? 'Windows' : platform;
}

/**
 * Only settings this version knows, each of the kind it expects: a file from
 * another version, or one made by hand, changes nothing it should not.
 */
function knownSettings(incoming: Record<string, unknown>): Partial<Settings> {
  const current = useStore.getState().settings as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (!(key in current) || value === null || value === undefined) continue;
    const mine = current[key];
    if (mine !== null && mine !== undefined && (typeof mine !== typeof value || Array.isArray(mine) !== Array.isArray(value))) continue;
    out[key] = value;
  }
  return out as Partial<Settings>;
}
