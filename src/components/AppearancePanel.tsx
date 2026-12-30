import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { DEFAULT_SETTINGS, cleanCodeStyle, sameKind, useStore } from '../state/store';
import { formatBytes } from '../lib/labels';
import { currentTerminalTheme } from '../state/store';
import { FOLLOW_APP, OVERRIDABLE, allPalettes, paletteById, type OverridableKey } from '../terminals/themes';
import { FEATURE_LABELS, type TerminalFeature } from '../terminals/features';
import { FileIcon, colourFor } from '../lib/fileIcons';
import {
  ACCENTS,
  CORNERS,
  INTERFACE_THEMES,
  TEXT_SCALES,
  activeTheme,
  type Corners,
  type InterfaceTheme,
} from '../lib/looks';
import { RESOURCE_DEFAULT_SHARE, defaultLimits } from '../lib/housekeeping';
import type { Settings } from '../state/types';
import { Storage } from './StorageSection';
import { CodeStyleSection, LanguagesSection } from './CodeStyleSection';
import { TransferSection } from './TransferSection';
import { TITLE_BAR_ITEMS } from '../lib/titleBarItems';

/**
 * Monospaced fonts worth offering. Only the ones actually installed are shown —
 * a list of names that silently fall back to Menlo is a list of lies.
 */
const FONT_CANDIDATES = [
  'JetBrains Mono',
  'SF Mono',
  'Menlo',
  'Fira Code',
  'Cascadia Code',
  'IBM Plex Mono',
  'Source Code Pro',
  'Geist Mono',
  'Monaspace Neon',
  'Iosevka',
  'Hack',
  'Roboto Mono',
  'Victor Mono',
  'Ubuntu Mono',
  'DejaVu Sans Mono',
  'Monaco',
  'Courier New',
];

/** What follows the chosen font, so a missing glyph still lands somewhere sane. */
const FALLBACK = '"SF Mono", Menlo, ui-monospace, monospace';

type Section = 'look' | 'terminal' | 'files' | 'code' | 'languages' | 'sessions' | 'resources' | 'conversations' | 'storage' | 'transfer';

const SECTIONS: Array<[Section, string, string]> = [
  ['look', 'Look', 'Theme, accent, text size'],
  ['terminal', 'Terminal', 'Font, cursor, colours'],
  ['files', 'Files', 'Icons and previews'],
  ['code', 'Code style', 'Colours, fonts, guides'],
  ['languages', 'Languages', 'What each language does'],
  ['sessions', 'Sessions', 'Naming, messages, monitor'],
  ['resources', 'Resources', 'CPU and memory limits'],
  ['conversations', 'Conversations', 'What is kept'],
  ['storage', 'Storage', 'Database size and tidying'],
  ['transfer', 'Move', 'To another computer'],
];

/** The section last looked at, so reopening the window goes back to it. */
let lastSection: Section = 'look';

/** Open Settings on a section, from somewhere that is about it. */
export function openSettingsOn(section: Section) {
  lastSection = section;
  useStore.getState().setAppearanceOpen(true);
}

/** Settings: how the app looks and how it behaves, one section at a time. */
export function AppearancePanel() {
  /** The × closes without saving: what was changed goes back. */
  const close = () => {
    discardPending();
    useStore.getState().setAppearanceOpen(false);
  };
  /** A click outside or Escape closes only when nothing is waiting to be saved. */
  const softClose = () => {
    if (hasPending()) {
      document.querySelector('.settings-foot')?.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-6px)' }, { transform: 'translateX(6px)' }, { transform: 'translateX(0)' }], { duration: 260 });
      return;
    }
    close();
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && softClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="modal-backdrop" onMouseDown={softClose}>
      <div className="modal settings" onMouseDown={(event) => event.stopPropagation()}>
        <header className="modal-header">
          <h2>Settings</h2>
          <div className="settings-head-actions">
            <button
              className="ghost-btn tiny settings-full"
              onClick={() => useStore.getState().openSettingsTab()}
              title="Full size: open Settings as a tab"
              aria-label="Open Settings as a tab"
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9" />
              </svg>
              <span>Full size</span>
            </button>
            <button className="ghost-btn tiny modal-close" onClick={close} aria-label="Close" title="Close; changes not saved go back">
              &times;
            </button>
          </div>
        </header>
        <SettingsBody />
      </div>
    </div>
  );
}

/** Settings as a tab: the whole section to itself. */
export function SettingsTab() {
  useEffect(
    () => () => {
      // Switching to another tab unmounts this too; only a closed tab gives its changes back.
      window.setTimeout(() => {
        const open = Object.values(useStore.getState().panels).some((panel) => panel.kind === 'settings');
        if (!open && !useStore.getState().appearanceOpen) discardPending();
      }, 0);
    },
    [],
  );
  return (
    <div className="settings-tab">
      <header className="settings-tab-head">
        <h2>Settings</h2>
        <span className="form-hint">Changes apply as you make them.</span>
      </header>
      <SettingsBody />
    </div>
  );
}

/*
 * Save, and everything else that is the window's rather than a section's.
 *
 * A change shows at once — that is how a colour is judged — but it is only
 * kept when saved: the settings as they were when the window opened are held
 * here, and closing without saving puts them back. Restore Defaults puts the
 * section in front back to how the app ships it. Export and Import carry the
 * shareable part as a file, so a team can start from one look.
 */
let baseline: Settings | null = null;
const pendingListeners = new Set<() => void>();
const notifyPending = () => pendingListeners.forEach((fn) => fn());

function beginEditing() {
  if (!baseline) baseline = useStore.getState().settings;
}
/** Only what this window edits: a sidebar dragged meanwhile is not a change to save or undo. */
function editable(settings: Settings): Partial<Settings> {
  const out: Record<string, unknown> = {};
  for (const key of new Set(Object.values(SECTION_KEYS).flat())) out[key] = (settings as unknown as Record<string, unknown>)[key];
  return out as Partial<Settings>;
}
function hasPending(): boolean {
  const now = useStore.getState().settings;
  return Boolean(baseline && baseline !== now && JSON.stringify(editable(baseline)) !== JSON.stringify(editable(now)));
}
function discardPending() {
  if (baseline && hasPending()) useStore.getState().updateSettings(editable(baseline));
  baseline = null;
  notifyPending();
}
/** Revert, staying in the window: what is there now is the new starting point. */
function revertPending() {
  if (baseline && hasPending()) useStore.getState().updateSettings(editable(baseline));
  baseline = useStore.getState().settings;
  notifyPending();
}
function savePending() {
  baseline = useStore.getState().settings;
  notifyPending();
}

/** What each section changes: what Restore Defaults puts back for it. */
const SECTION_KEYS: Record<Section, Array<keyof Settings>> = {
  look: ['theme', 'darkTheme', 'lightTheme', 'accent', 'uiScale', 'corners', 'titleBar'],
  terminal: ['fontFamily', 'fontSize', 'editorFontSize', 'cursorBlink', 'cursorStyle', 'terminalFontWeight', 'terminalLetterSpacing', 'terminalLineHeight', 'terminalPalette', 'terminalOverrides', 'terminalFeaturesOff'],
  files: ['fileIcons', 'folderColour', 'folderStyle', 'tree', 'previewScripts'],
  code: ['codeStyle', 'editorFontSize'],
  languages: ['languageConfig', 'languagesOff'],
  sessions: ['projectSessionMode', 'sessionHistoryReach', 'askSessionName', 'nameMaxChars', 'sessionMessaging', 'sessionSuggestions', 'sessionAlerts', 'tellSessions', 'autocompact', 'advisorProfileId'],
  resources: ['limitCores', 'limitMemoryGb', 'maxRunningClaude', 'pauseOnMinimize', 'scrollback', 'hibernateMinutes'],
  conversations: ['recordConversations', 'recordCommandOutput'],
  // Buttons only: nothing here is a setting to put back.
  storage: [],
  // A file going out and a file coming in: nothing to restore.
  transfer: [],
};

/** Not shared with a team: this machine's limits, its profiles, where its sidebar is. */
const MACHINE_KEYS = new Set<keyof Settings>(['codeAssistance', 'limitCores', 'limitMemoryGb', 'maxRunningClaude', 'defaultProfileId', 'advisorProfileId', 'sidebarVisible', 'sidebarWidth']);

function restoreDefaults(section: Section) {
  const settings = useStore.getState().settings;
  const patch: Partial<Settings> = {};
  for (const key of SECTION_KEYS[section]) {
    if (!(key in DEFAULT_SETTINGS)) continue;
    (patch as Record<string, unknown>)[key] = (DEFAULT_SETTINGS as unknown as Record<string, unknown>)[key];
  }
  // Themes someone made stay: defaults are about what is chosen, not what exists.
  if (patch.codeStyle) patch.codeStyle = { ...DEFAULT_SETTINGS.codeStyle, custom: settings.codeStyle.custom };
  useStore.getState().updateSettings(patch);
}

function exportSettings() {
  const settings = useStore.getState().settings as unknown as Record<string, unknown>;
  const shared: Record<string, unknown> = {};
  for (const key of Object.keys(DEFAULT_SETTINGS)) if (!MACHINE_KEYS.has(key as keyof Settings) && key in settings) shared[key] = settings[key];
  const file = { smartTerminalSettings: 1, exportedAt: new Date().toISOString(), settings: shared };
  const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'smart-terminal-settings.json';
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** Only keys the app knows, each of the kind it expects; the rest of the file is ignored. Says how many were taken. */
export function settingsFromFile(text: string): { patch: Partial<Settings>; count: number } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: 'That file is not JSON.' };
  }
  const body = parsed && typeof parsed === 'object' ? ((parsed as { settings?: unknown }).settings ?? parsed) : null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'No settings in that file.' };
  const patch: Record<string, unknown> = {};
  const defaults = DEFAULT_SETTINGS as unknown as Record<string, unknown>;
  // Only what the Settings window shows and can revert: the rest is this machine's, or the app's own bookkeeping.
  const editableKeys = new Set<string>(Object.values(SECTION_KEYS).flat());
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (!(key in defaults) || MACHINE_KEYS.has(key as keyof Settings) || !editableKeys.has(key)) continue;
    if (!sameKind(defaults[key], value)) continue;
    patch[key] = key === 'codeStyle' ? cleanCodeStyle(value) : value;
  }
  const count = Object.keys(patch).length;
  if (!count) return { error: 'Nothing in that file is a Smart Terminal setting.' };
  return { patch: patch as Partial<Settings>, count };
}

function SettingsFoot({ section }: { section: Section }) {
  const settings = useStore((s) => s.settings);
  const [, bump] = useState(0);
  const [note, setNote] = useState<{ text: string; good: boolean } | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const fn = () => bump((n) => n + 1);
    pendingListeners.add(fn);
    return () => void pendingListeners.delete(fn);
  }, []);
  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(null), 3500);
    return () => window.clearTimeout(timer);
  }, [note]);
  void settings;
  const pending = hasPending();
  const label = SECTIONS.find(([id]) => id === section)?.[1] ?? 'this section';
  return (
    <footer className={`settings-foot${pending ? ' is-pending' : ''}`}>
      <button className="ghost-btn" onClick={() => restoreDefaults(section)} title={`Put ${label} back as the app ships it. Save to keep it.`}>
        Restore Defaults
      </button>
      <span className="settings-foot-sep" />
      <button className="ghost-btn" onClick={exportSettings} title="Save these settings to a file, for the rest of the team">
        Export…
      </button>
      <button className="ghost-btn" onClick={() => picker.current?.click()} title="Take the settings in a file someone exported">
        Import…
      </button>
      <input
        ref={picker}
        type="file"
        accept=".json,application/json"
        hidden
        onChange={async (event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (!file) return;
          const answer = settingsFromFile(await file.text());
          if ('error' in answer) {
            setNote({ text: answer.error, good: false });
            return;
          }
          useStore.getState().updateSettings(answer.patch);
          setNote({ text: `Imported ${answer.count} settings from ${file.name}. Save to keep them.`, good: true });
        }}
      />
      <span className={`settings-foot-note${note && !note.good ? ' is-bad' : ''}`}>{note?.text ?? (pending ? 'Unsaved changes: they show now, and go back if you close without saving.' : 'All changes saved.')}</span>
      <button className="ghost-btn" disabled={!pending} onClick={() => revertPending()} title="Back to how it was before these changes">
        Revert
      </button>
      <button
        className="primary-btn"
        disabled={!pending}
        onClick={() => {
          savePending();
          setNote({ text: 'Saved.', good: true });
        }}
      >
        Save
      </button>
    </footer>
  );
}

function SettingsBody() {
  const [section, setSection] = useState<Section>(lastSection);
  const bodyRef = useRef<HTMLDivElement>(null);
  useState(() => beginEditing());

  useEffect(() => {
    lastSection = section;
    bodyRef.current?.scrollTo({ top: 0 });
  }, [section]);

  return (
        <div className="modal-body settings-body">
          <nav className="profile-nav settings-nav">
            {SECTIONS.map(([id, label, hint]) => (
              <button
                key={id}
                className={`profile-nav-item${section === id ? ' is-selected' : ''}`}
                onClick={() => setSection(id)}
              >
                <span className="settings-nav-text">
                  <span>{label}</span>
                  <small>{hint}</small>
                </span>
              </button>
            ))}
          </nav>

          <div className="settings-page" ref={bodyRef}>
            {section === 'look' && <LookSection />}
            {section === 'terminal' && <TerminalSection />}
            {section === 'files' && <FilesSection />}
            {section === 'code' && <CodeStyleSection />}
            {section === 'languages' && <LanguagesSection />}
            {section === 'sessions' && <SessionsSection />}
            {section === 'resources' && <ResourcesSection />}
            {section === 'conversations' && <ConversationsSection />}
            {section === 'transfer' && <TransferSection />}
            {section === 'storage' && <Storage />}
          </div>
          <SettingsFoot section={section} />
        </div>
  );
}

/* ---------- pieces every section is made of ---------- */

export function Group({ title, hint, children }: { title: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <section className="settings-group">
      <h3>{title}</h3>
      {hint && <p className="form-hint">{hint}</p>}
      {children}
    </section>
  );
}

/** A setting on one row: what it is on the left, the control on the right. */
export function Row({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="settings-row">
      <div className="settings-row-text">
        <span>{label}</span>
        {hint && <small>{hint}</small>}
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  );
}

/** An on/off setting, drawn as a switch like every other one in the app. */
export function Toggle({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: ReactNode;
  hint?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange(on: boolean): void;
}) {
  return (
    <label className={`settings-row is-toggle${disabled ? ' is-disabled' : ''}`}>
      <div className="settings-row-text">
        <span>{label}</span>
        {hint && <small>{hint}</small>}
      </div>
      <span className="checkbox">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
        />
      </span>
    </label>
  );
}

export function Segmented<T extends string | number>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: ReadonlyArray<readonly [T, ReactNode]>;
  onChange(value: T): void;
}) {
  return (
    <div className="segmented">
      {options.map(([option, label]) => (
        <button
          key={String(option)}
          className={value === option ? 'is-on' : ''}
          onClick={() => onChange(option)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/** What the sessions may take of the machine, and what is given back when they are not being looked at. */
function ResourcesSection() {
  const settings = useStore((s) => s.settings);
  const updateSettings = useStore((s) => s.updateSettings);
  return (
    <>
      <ResourceLimits />
      <Group title="Memory">
        <Row
          label="Let hidden panels go"
          hint="An extension's panel behind another tab — Services, Kubernetes, the Code Reviewer — is a process of its own, 90 to 170 MB. After this long out of sight it is let go, and drawn again where it was when you look at it. Databases is always kept, for its open transactions."
        >
          <Segmented
            value={settings.hibernateMinutes ?? 5}
            options={[[2, '2 min'], [5, '5 min'], [15, '15 min'], [60, '1 hour'], [0, 'Never']]}
            onChange={(hibernateMinutes) => updateSettings({ hibernateMinutes })}
          />
        </Row>
        <Toggle
          label="Pause Claude sessions when minimized"
          hint="A minimized tab gives its process back and comes back on the same conversation when restored. One mid-turn finishes first. A group can say otherwise from its own menu."
          checked={settings.pauseOnMinimize}
          onChange={(pauseOnMinimize) => updateSettings({ pauseOnMinimize })}
        />
        <Row
          label="Running Claude sessions, at most"
          hint={settings.maxRunningClaude ? `Past ${settings.maxRunningClaude}, minimized ones are paused, the longest quiet first. A visible one is never paused.` : 'No cap. Set one and the health job says when it is crossed.'}
        >
          <Slider
            value={settings.maxRunningClaude}
            min={0}
            max={40}
            step={1}
            format={(v) => (v ? `${v}` : 'no cap')}
            onChange={(maxRunningClaude) => updateSettings({ maxRunningClaude })}
          />
        </Row>
        <Row
          label="Scrollback"
          hint={`For new sessions. About ${(settings.scrollback * 0.0026).toFixed(0)} MB in each one that fills it; a Claude session's transcript is kept in full regardless.`}
        >
          <Slider
            value={settings.scrollback}
            min={1000}
            max={50000}
            step={1000}
            format={(v) => `${(v / 1000).toFixed(0)}k lines`}
            onChange={(scrollback) => updateSettings({ scrollback })}
          />
        </Row>
      </Group>
    </>
  );
}

/**
 * A limit drawn the way a container runtime draws its own: the name and the
 * value on one line, and under them a track the width of the page with a tick
 * at every step and the scale written beneath it.
 *
 * The far end of the track is the whole machine, which is no limit at all:
 * that is said beside the value, and stored as none.
 */
function ScaleSlider({
  label,
  value,
  max,
  unit,
  ticks,
  marks,
  hint,
  onChange,
}: {
  label: string;
  /** 0 is no limit, shown at the far end. */
  value: number;
  max: number;
  /** Written after a number: '' for cores, ' GB' for memory. */
  unit: string;
  /** Where a tick is drawn, and which of them carry a number. */
  ticks: number[];
  marks: number[];
  hint?: ReactNode;
  onChange(value: number): void;
}) {
  const shown = value && value < max ? value : max;
  const at = (n: number) => (max > 1 ? (n - 1) / (max - 1) : 0);
  // The thumb's centre travels the track less its own width; ticks and numbers follow it, not the box.
  const place = (n: number) => `calc(var(--scale-thumb) / 2 + ${at(n)} * (100% - var(--scale-thumb)))`;
  return (
    <div className="scale">
      <div className="scale-head">
        <span>{label}:</span> <strong>{shown}{unit}</strong>
        {shown === max && <em>the whole machine — no limit</em>}
      </div>
      <div className="scale-track" style={{ ['--scale-at' as string]: at(shown) }}>
        <div className="scale-ticks" aria-hidden="true">
          {ticks.map((n) => (
            <i key={n} className={n <= shown ? 'is-in' : ''} style={{ left: place(n) }} />
          ))}
        </div>
        <input
          type="range"
          aria-label={label}
          aria-valuetext={shown === max ? `${shown}${unit}, no limit` : `${shown}${unit}`}
          min={1}
          max={max}
          step={1}
          value={shown}
          onChange={(event) => {
            const next = Number(event.target.value);
            onChange(next >= max ? 0 : next);
          }}
        />
      </div>
      <div className="scale-marks" aria-hidden="true">
        {marks.map((n) => (
          <span key={n} className={n <= shown ? 'is-in' : ''} style={{ left: place(n) }}>{n}{unit}</span>
        ))}
      </div>
      {hint && <small className="scale-hint">{hint}</small>}
    </div>
  );
}

/** 1, 2, 4, 8… and the last: the scale under a slider of cores. */
function powersUpTo(max: number): number[] {
  const out: number[] = [];
  for (let n = 1; n < max; n *= 2) out.push(n);
  // The one before the end is dropped when it would sit on top of it.
  if (out.length > 1 && max - out[out.length - 1] < max / 8) out.pop();
  return [...out, max];
}

/** The first, the quarters and the last: the scale under a slider of memory. */
function quartersOf(max: number): number[] {
  if (max <= 8) return Array.from({ length: max }, (_, index) => index + 1);
  return [...new Set([1, Math.round(max / 4), Math.round(max / 2), Math.round((max * 3) / 4), max])];
}

/**
 * How much of the machine the sessions may take: so many cores, so much
 * memory, set and drawn the way a container runtime's resources are.
 */
function ResourceLimits() {
  const settings = useStore((s) => s.settings);
  const updateSettings = useStore((s) => s.updateSettings);
  const usage = useStore((s) => s.resourceUsage);
  const [machine, setMachine] = useState<{ cores: number; memoryBytes: number } | null>(null);
  useEffect(() => {
    let alive = true;
    void window.api.resources.machine().then((found) => alive && setMachine(found));
    return () => { alive = false; };
  }, []);
  if (!machine) return null;
  const totalGb = Math.max(1, Math.round(machine.memoryBytes / 1024 ** 3));
  const cores = Math.max(0, settings.limitCores ?? 0);
  const memory = Math.max(0, settings.limitMemoryGb ?? 0);
  const share = defaultLimits(machine);
  const isDefault = cores === share.limitCores && memory === share.limitMemoryGb;
  const step = totalGb > 16 ? Math.max(1, Math.round(totalGb / 8)) : 1;
  const memoryTicks = [...new Set([1, ...Array.from({ length: Math.floor(totalGb / step) }, (_, index) => (index + 1) * step), totalGb])];
  return (
    <Group title="Resource allocation">
      <ScaleSlider
        label="CPU limit"
        value={cores}
        max={machine.cores}
        unit=""
        ticks={Array.from({ length: machine.cores }, (_, index) => index + 1)}
        marks={powersUpTo(machine.cores)}
        hint={
          <>
            {cores
              ? 'Past it, sessions that are not on screen are moved to the system\'s background priority until the load is back under.'
              : 'The sessions may use every core.'}
            {usage && <> In use now: <b className={usage.over.cores ? 'is-over' : ''}>{usage.used.cores.toFixed(1)}</b>.</>}
          </>
        }
        onChange={(limitCores) => updateSettings({ limitCores })}
      />
      <ScaleSlider
        label="Memory limit"
        value={memory}
        max={totalGb}
        unit=" GB"
        ticks={memoryTicks}
        marks={quartersOf(totalGb)}
        hint={
          <>
            {memory
              ? 'Past it, Claude sessions that are not on screen are paused, the heaviest first; each comes back on the same conversation.'
              : 'The sessions may use all the memory.'}
            {usage && <> In use now: <b className={usage.over.memory ? 'is-over' : ''}>{(usage.used.memoryBytes / 1024 ** 3).toFixed(1)} GB</b>.</>}
          </>
        }
        onChange={(limitMemoryGb) => updateSettings({ limitMemoryGb })}
      />
      <p className="settings-note">
        {isDefault ? (
          <>This is the default: {Math.round(RESOURCE_DEFAULT_SHARE * 100)}% of this machine. </>
        ) : (
          <>
            <button className="link-btn" onClick={() => updateSettings(share)}>
              Back to the default
            </button>{' '}
            ({Math.round(RESOURCE_DEFAULT_SHARE * 100)}% of this machine: {share.limitCores} core{share.limitCores === 1 ? '' : 's'}, {share.limitMemoryGb} GB).{' '}
          </>
        )}
        A session on screen is never slowed or paused. These are not a container's hard limits — the sessions are ordinary
        processes of yours — so a single program on screen can still go past them.
      </p>
    </Group>
  );
}

export function Slider({
  value,
  min,
  max,
  step,
  format,
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  format(value: number): string;
  onChange(value: number): void;
}) {
  return (
    <div className="settings-slider">
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
      />
      <output>{format(value)}</output>
    </div>
  );
}

export function useSettings() {
  return [useStore((s) => s.settings), useStore((s) => s.updateSettings)] as const;
}

/* ---------- Look ---------- */

function LookSection() {
  const [settings, updateSettings] = useSettings();
  const active = activeTheme(settings);
  const following = settings.theme === 'system';

  // A colour picker reports every step of a drag. Each one would rebuild every
  // extension panel, so the accent is applied once the hand stops moving.
  const [draftAccent, setDraftAccent] = useState<string | null>(null);
  useEffect(() => {
    if (draftAccent === null) return;
    const timer = window.setTimeout(() => updateSettings({ accent: draftAccent }), 150);
    return () => window.clearTimeout(timer);
  }, [draftAccent, updateSettings]);
  const accent = draftAccent ?? settings.accent;
  const customAccent = accent && !ACCENTS.some(([colour]) => colour === accent) ? accent : null;

  const pick = (theme: InterfaceTheme) =>
    updateSettings(
      theme.mode === 'dark'
        ? { darkTheme: theme.id, ...(following ? {} : { theme: 'dark' as const }) }
        : { lightTheme: theme.id, ...(following ? {} : { theme: 'light' as const }) },
    );

  return (
    <>
      <Group
        title="Theme"
        hint={
          following
            ? 'Following the system: your dark theme at night, your light theme by day, moving between them when macOS does.'
            : 'Pick one of each. Choosing a theme switches to it; Match system lets the app move between the two.'
        }
      >
        <Segmented
          value={settings.theme}
          options={[
            ['system', 'Match system'],
            ['light', 'Light'],
            ['dark', 'Dark'],
          ]}
          onChange={(theme) => updateSettings({ theme })}
        />
        {(['dark', 'light'] as const).map((mode) => (
          <div key={mode} className="theme-set">
            <span className="cap-label">{mode === 'dark' ? 'Dark theme' : 'Light theme'}</span>
            <div className="theme-grid">
              {INTERFACE_THEMES.filter((theme) => theme.mode === mode).map((theme) => (
                <ThemeCard
                  key={theme.id}
                  theme={theme}
                  chosen={(mode === 'dark' ? settings.darkTheme : settings.lightTheme) === theme.id}
                  inUse={active.id === theme.id}
                  onPick={() => pick(theme)}
                />
              ))}
            </div>
          </div>
        ))}
      </Group>

      <Group
        title="Accent"
        hint="The colour of what is selected, focused or waiting on you. It is nudged lighter or darker where it would be hard to read, so one choice works on every theme."
      >
        <div className="group-swatches accent-swatches">
          <button
            className={`swatch is-theme${accent ? '' : ' is-selected'}`}
            style={{ background: active.tokens.accent }}
            title={`The theme's own (${active.name})`}
            aria-label="the theme's own accent"
            onClick={() => {
              setDraftAccent(null);
              updateSettings({ accent: null });
            }}
          />
          {ACCENTS.map(([colour, label]) => (
            <button
              key={colour}
              className={`swatch${accent === colour ? ' is-selected' : ''}`}
              style={{ background: colour }}
              aria-label={label}
              title={label}
              onClick={() => {
                setDraftAccent(null);
                updateSettings({ accent: colour });
              }}
            />
          ))}
          <label
            className={`swatch is-custom${customAccent ? ' is-selected' : ''}`}
            style={customAccent ? { background: customAccent } : undefined}
            title="Any colour"
          >
            <input
              type="color"
              value={normalise(accent ?? active.tokens.accent)}
              onChange={(event) => setDraftAccent(event.target.value)}
            />
          </label>
        </div>
      </Group>

      <Group title="Title bar" hint="Which readings it shows. Right-click them in the title bar for the same switches.">
        {TITLE_BAR_ITEMS.map(([key, label, what]) => (
          <Toggle
            key={key}
            label={label}
            hint={what.charAt(0).toUpperCase() + what.slice(1) + '.'}
            checked={settings.titleBar[key] !== false}
            onChange={(on) => updateSettings({ titleBar: { ...settings.titleBar, [key]: on } })}
          />
        ))}
      </Group>

      <Group title="Layout">
        <Row label="Interface text" hint="Menus, tabs, the sidebar. Terminals have their own size.">
          <Segmented
            value={settings.uiScale}
            options={TEXT_SCALES}
            onChange={(uiScale) => updateSettings({ uiScale })}
          />
        </Row>
        <Row label="Corners" hint="Panels, buttons, menus and this window.">
          <Segmented
            value={settings.corners}
            options={(Object.keys(CORNERS) as Corners[]).map(
              (key) =>
                [
                  key,
                  <span className="corner-option" key={key}>
                    <i style={{ borderTopLeftRadius: CORNERS[key].lg }} />
                    {CORNERS[key].label}
                  </span>,
                ] as const,
            )}
            onChange={(corners) => updateSettings({ corners })}
          />
        </Row>
      </Group>

      <div className="settings-foot">
        <button
          className="link-btn"
          onClick={() => {
            setDraftAccent(null);
            updateSettings({
              theme: 'system',
              darkTheme: 'intellij-dark',
              lightTheme: 'paper',
              accent: null,
              uiScale: 1,
              corners: 'soft',
            });
          }}
        >
          Back to how it came
        </button>
      </div>
    </>
  );
}

/** A theme, drawn as a small picture of the app wearing it. */
function ThemeCard({
  theme,
  chosen,
  inUse,
  onPick,
}: {
  theme: InterfaceTheme;
  chosen: boolean;
  inUse: boolean;
  onPick(): void;
}) {
  const t = theme.tokens;
  const term = paletteById(theme.palette)?.theme ?? {};
  return (
    <button
      className={`theme-card${chosen ? ' is-selected' : ''}${inUse ? ' is-in-use' : ''}`}
      onClick={onPick}
      title={theme.name}
    >
      <span className="theme-mock" style={{ background: t.bg, borderColor: t.border }}>
        <span className="theme-mock-side" style={{ background: t['bg-panel'], borderColor: t.border }}>
          <i style={{ background: t.accent }} />
          <i style={{ background: t['text-faint'] }} />
          <i style={{ background: t['text-faint'] }} />
        </span>
        <span className="theme-mock-main" style={{ background: term.background }}>
          <span className="theme-mock-tab" style={{ background: t.accent }} />
          <i style={{ background: term.green, width: '38%' }} />
          <i style={{ background: term.foreground, width: '70%' }} />
          <i style={{ background: term.blue, width: '52%' }} />
          <i style={{ background: term.magenta, width: '28%' }} />
        </span>
      </span>
      <span className="theme-card-name">
        <span>{theme.name}</span>
        {inUse ? <em>in use</em> : chosen && <em className="is-waiting">for {theme.mode}</em>}
      </span>
    </button>
  );
}

/* ---------- Terminal ---------- */

function TerminalSection() {
  const [settings, updateSettings] = useSettings();
  const theme = currentTerminalTheme(settings);
  const installed = useInstalledFonts();
  const primary = firstFamily(settings.fontFamily);
  const [custom, setCustom] = useState(false);
  const known = installed.includes(primary);
  // What the terminals are really drawn in: the first font of the stack this
  // machine has. The default asks for JetBrains Mono, which many never install.
  const drawnIn = families(settings.fontFamily).find((family) => installed.includes(family));

  const override = (key: OverridableKey, value: string | null) => {
    const next = { ...settings.terminalOverrides };
    if (value) next[key] = value;
    else delete next[key];
    updateSettings({ terminalOverrides: next });
  };

  const setFont = (name: string) => {
    const clean = name.trim().replace(/["']/g, '');
    if (!clean) return;
    updateSettings({ fontFamily: `"${clean}", ${FALLBACK}` });
  };

  // Read so the palettes an extension brings are drawn the moment it is switched on.
  useStore((s) => s.extensions.terminal);
  const bold = { '300': 500, '400': 600, '500': 700 }[settings.terminalFontWeight];
  const followName = paletteById(activeTheme(settings).palette)?.name ?? '';

  return (
    <>
      <div
        className="term-preview"
        style={{
          background: theme.background,
          color: theme.foreground,
          fontFamily: settings.fontFamily,
          fontSize: settings.fontSize,
          lineHeight: settings.terminalLineHeight,
          letterSpacing: settings.terminalLetterSpacing,
          fontWeight: Number(settings.terminalFontWeight),
        }}
      >
        <div>
          <span style={{ color: theme.green }}>viktor@mac</span>
          <span> ~/dev/smart-terminal </span>
          <span style={{ color: theme.blue }}>%</span> claude
        </div>
        <div style={{ color: theme.magenta }}>
          ● <span style={{ fontWeight: bold }}>Reading</span> src/state/store.ts
        </div>
        <div>
          <span style={{ color: theme.yellow }}>warning</span> 2 files changed,{' '}
          <span style={{ color: theme.red }}>1 failing</span>
          <span style={{ color: theme.brightBlack }}> {'-> => != 0O1lI'}</span>
        </div>
        <div>
          <span style={{ background: theme.selectionBackground }}>selected text</span>{' '}
          <Cursor
            style={settings.cursorStyle}
            colour={theme.cursor ?? theme.foreground ?? '#fff'}
            blink={settings.cursorBlink}
          />
        </div>
      </div>

      <Group title="Font">
        <Row
          label="Typeface"
          hint={
            known
              ? undefined
              : drawnIn
                ? `${primary} is not installed, so ${drawnIn} is drawn instead.`
                : `${primary} is not installed.`
          }
        >
          {custom ? (
            <input
              className="settings-input"
              autoFocus
              defaultValue={primary}
              placeholder="Any installed font"
              onKeyDown={(event) => {
                if (event.key === 'Enter') (event.target as HTMLInputElement).blur();
                if (event.key === 'Escape') {
                  // This box's Escape, not the Settings window's.
                  event.stopPropagation();
                  event.nativeEvent.stopImmediatePropagation();
                  setCustom(false);
                }
              }}
              onBlur={(event) => {
                setFont(event.target.value);
                setCustom(false);
              }}
            />
          ) : (
            <select
              value={known ? primary : '__custom'}
              className={known ? undefined : 'is-missing'}
              onChange={(event) =>
                event.target.value === '__other' ? setCustom(true) : setFont(event.target.value)
              }
            >
              {!known && <option value="__custom">{primary} (not installed)</option>}
              {installed.map((font) => (
                <option key={font} value={font}>
                  {font}
                </option>
              ))}
              <option value="__other">Another font…</option>
            </select>
          )}
        </Row>
        <Row label="Size">
          <Slider
            value={settings.fontSize}
            min={9}
            max={22}
            step={1}
            format={(v) => `${v}px`}
            onChange={(fontSize) => updateSettings({ fontSize })}
          />
        </Row>
        <Row label="Line height">
          <Slider
            value={settings.terminalLineHeight}
            min={1}
            max={1.8}
            step={0.05}
            format={(v) => v.toFixed(2)}
            onChange={(terminalLineHeight) => updateSettings({ terminalLineHeight })}
          />
        </Row>
        <Row label="Letter spacing">
          <Slider
            value={settings.terminalLetterSpacing}
            min={0}
            max={3}
            step={0.5}
            format={(v) => `${v}px`}
            onChange={(terminalLetterSpacing) => updateSettings({ terminalLetterSpacing })}
          />
        </Row>
        <Row label="Weight">
          <Segmented
            value={settings.terminalFontWeight}
            options={[
              ['300', 'Light'],
              ['400', 'Regular'],
              ['500', 'Medium'],
            ]}
            onChange={(terminalFontWeight) => updateSettings({ terminalFontWeight })}
          />
        </Row>
        {/*
          The editors' own size, beside the terminals' rather than in a section
          of its own: they are the same question asked about the two places text
          appears, and somebody setting one is the person most likely to want the
          other.
        */}
        <Row label="Editor size" hint="⌘+ and ⌘− change whichever you are in.">
          <Slider
            value={settings.editorFontSize}
            min={9}
            max={24}
            step={0.5}
            format={(v) => `${v}px`}
            onChange={(editorFontSize) => updateSettings({ editorFontSize })}
          />
        </Row>
      </Group>

      <Group title="Cursor">
        <Row label="Shape">
          <Segmented
            value={settings.cursorStyle}
            options={[
              ['bar', <CursorOption key="bar" style="bar" label="Bar" />],
              ['block', <CursorOption key="block" style="block" label="Block" />],
              ['underline', <CursorOption key="underline" style="underline" label="Line" />],
            ]}
            onChange={(cursorStyle) => updateSettings({ cursorStyle })}
          />
        </Row>
        <Toggle
          label="Blinking"
          checked={settings.cursorBlink}
          onChange={(cursorBlink) => updateSettings({ cursorBlink })}
        />
      </Group>

      <Group
        title="Colours"
        hint="Kept separate from the interface, so a light window around a dark terminal is a choice you can make. Following the interface uses the palette made for your theme."
      >
        <div className="palette-grid">
          <PaletteChip
            name={`Follow the interface${followName ? ` · ${followName}` : ''}`}
            selected={settings.terminalPalette === FOLLOW_APP}
            swatches={swatchesOf(paletteById(activeTheme(settings).palette)?.theme ?? {})}
            onSelect={() => updateSettings({ terminalPalette: FOLLOW_APP })}
          />
          {[...allPalettes()]
            .sort((a, b) => (a.mode === b.mode ? 0 : a.mode === 'dark' ? -1 : 1))
            .map((palette) => (
              <PaletteChip
                key={palette.id}
                name={palette.name}
                selected={settings.terminalPalette === palette.id}
                swatches={swatchesOf(palette.theme)}
                onSelect={() => updateSettings({ terminalPalette: palette.id })}
              />
            ))}
        </div>

        <div className="overrides">
          {OVERRIDABLE.map(({ key, label }) => {
            const own = settings.terminalOverrides[key];
            return (
              <label className="override" key={key}>
                <input
                  type="color"
                  value={normalise(own ?? (theme as Record<string, string>)[key] ?? '#000000')}
                  onChange={(event) => override(key, event.target.value)}
                />
                <span>{label}</span>
                {own && (
                  <button className="link-btn" onClick={() => override(key, null)}>
                    reset
                  </button>
                )}
              </label>
            );
          })}
        </div>
      </Group>

      <TerminalExtensionGroup />
    </>
  );
}

/**
 * The Terminal extension's parts, each with a switch of its own.
 *
 * The extension decides what is offered; this decides, per person, what of
 * that is wanted — copy-on-select is a habit some people have and others find
 * maddening, and nobody should have to give up the rest to be rid of it.
 * Without the extension the group says where to get it rather than vanishing,
 * so the terminal's improvements can be found from the place people look.
 */
function TerminalExtensionGroup() {
  const [settings, updateSettings] = useSettings();
  const contributed = useStore((s) => s.extensions.terminal);
  const offered = (contributed?.features ?? []) as TerminalFeature[];
  const openExtensions = useStore((s) => s.openExtensions);
  const off = settings.terminalFeaturesOff ?? [];

  if (!offered.length) {
    return (
      <Group title="Terminal extension">
        <p className="form-hint">
          Copy on select, clickable file paths, a terminal that keeps up with fast output and
          remembers its screen across restarts come with the Terminal extension.{' '}
          <button className="link-btn" onClick={openExtensions}>
            Open Extensions
          </button>
        </p>
      </Group>
    );
  }

  return (
    <Group title="Terminal extension" hint="What the Terminal extension adds. Each part can be turned off on its own.">
      {offered.map((name) => (
        <Toggle
          key={name}
          label={FEATURE_LABELS[name].title}
          hint={FEATURE_LABELS[name].detail}
          checked={!off.includes(name)}
          onChange={(on) =>
            updateSettings({ terminalFeaturesOff: on ? off.filter((one) => one !== name) : [...off, name] })
          }
        />
      ))}
    </Group>
  );
}

function Cursor({ style, colour, blink }: { style: Settings['cursorStyle']; colour: string; blink?: boolean }) {
  return (
    <i
      className={`cursor-glyph is-${style}${blink ? ' is-blinking' : ''}`}
      style={{ ['--cursor' as string]: colour }}
    />
  );
}

function CursorOption({ style, label }: { style: Settings['cursorStyle']; label: string }) {
  return (
    <span className="cursor-option">
      <Cursor style={style} colour="currentColor" />
      {label}
    </span>
  );
}

function swatchesOf(theme: { background?: string; foreground?: string; blue?: string; green?: string; magenta?: string }) {
  return [theme.background, theme.foreground, theme.blue, theme.green, theme.magenta].filter(
    (colour): colour is string => Boolean(colour),
  );
}

/** The families in a font stack, in the order they are tried. */
function families(stack: string) {
  return stack.split(',').map((family) => family.trim().replace(/["']/g, '')).filter(Boolean);
}

/** The first family in a font stack, which is the one the person chose. */
function firstFamily(stack: string) {
  return families(stack)[0] ?? '';
}

/**
 * Which of the candidate fonts this machine actually has.
 *
 * A missing font does not fail — the browser quietly draws the fallback — so the
 * only way to tell is to measure: text asked for in "X, monospace" that comes
 * out exactly as wide as plain monospace, and the same again against serif, was
 * never drawn in X.
 */
export function useInstalledFonts(): string[] {
  return useMemo(() => {
    const context = document.createElement('canvas').getContext('2d');
    if (!context) return FONT_CANDIDATES;
    const sample = 'mmmmmmmmmmlli10OO@@WW';
    const width = (family: string) => {
      context.font = `72px ${family}`;
      return context.measureText(sample).width;
    };
    const bases = ['monospace', 'serif'].map((base) => [base, width(base)] as const);
    return FONT_CANDIDATES.filter((font) =>
      bases.some(([base, baseWidth]) => width(`"${font}", ${base}`) !== baseWidth),
    );
  }, []);
}

/* ---------- Files ---------- */

function FilesSection() {
  const [settings, updateSettings] = useSettings();
  return (
    <>
      <Group
        title="File icons"
        hint={
          <>
            <strong>By kind</strong> tints each file by what it is, so a folder reads as groups rather than as
            forty separate names; <strong>Outline</strong> is the plainer, quieter version of the same shapes.
          </>
        }
      >
        <Segmented
          value={settings.fileIcons}
          options={[
            ['colour', 'By kind'],
            ['outline', 'Outline'],
            ['solid', 'Solid'],
            ['none', 'None'],
          ]}
          onChange={(fileIcons) => updateSettings({ fileIcons })}
        />
        <Row label="Folder colour" hint="Folders keep it in every icon style.">
          <div className="group-swatches">
            {[
              ['#7aa2f7', 'blue'],
              ['#e0af68', 'amber'],
              ['#9ece6a', 'green'],
              ['#bb9af7', 'violet'],
              ['#7dcfff', 'cyan'],
              ['#7b849c', 'grey'],
            ].map(([colour, label]) => (
              <button
                key={colour}
                className={`swatch${settings.folderColour === colour ? ' is-selected' : ''}`}
                style={{ background: colour }}
                aria-label={label}
                title={label}
                onClick={() => updateSettings({ folderColour: colour })}
              />
            ))}
            <button
              className={`swatch is-none${settings.folderColour === 'match' ? ' is-selected' : ''}`}
              title="Match the files — no colour of their own"
              aria-label="match the files"
              onClick={() => updateSettings({ folderColour: 'match' })}
            />
          </div>
        </Row>
        <Row label="Open folders">
          <Segmented
            value={settings.folderStyle}
            options={[
              ['open-shut', 'Show as open'],
              ['plain', 'Always the same'],
            ]}
            onChange={(folderStyle) => updateSettings({ folderStyle })}
          />
        </Row>

        <div className="icon-preview">
          <span className="icon-preview-item">
            <FileIcon
              name="src"
              isDirectory
              open
              style={settings.fileIcons}
              folderColour={settings.folderColour}
              folderStyle={settings.folderStyle}
            />
            <span>src</span>
          </span>
          <span className="icon-preview-item">
            <FileIcon
              name="electron"
              isDirectory
              style={settings.fileIcons}
              folderColour={settings.folderColour}
              folderStyle={settings.folderStyle}
            />
            <span>electron</span>
          </span>
          {['store.ts', 'styles.css', 'main.js', 'package.json', 'README.md', 'schema.sql', 'icon.png'].map((name) => (
            <span key={name} className="icon-preview-item">
              <FileIcon
                name={name}
                isDirectory={false}
                style={settings.fileIcons}
                folderColour={settings.folderColour}
                folderStyle={settings.folderStyle}
              />
              <span style={settings.fileIcons === 'colour' ? { color: colourFor(name, false, 'colour') } : undefined}>
                {name}
              </span>
            </span>
          ))}
        </div>
      </Group>

      <TreeLookGroup />

      {/*
        The one preview decision worth a switch. Off, a page is drawn and can do
        nothing; on, it behaves as it would in a browser. Neither setting lets it
        reach the disk or the app — the frame has no origin of its own — so what
        is being chosen is behaviour against reach.
      */}
      <Group title="Previews">
        <Toggle
          label="Let previewed web pages run their own scripts"
          hint="A page's own arrows, tabs and slides only work with this on. It also lets the page talk to the network, which is why it is off until you say so. Each preview can be run once from its own footer without changing this."
          checked={settings.previewScripts}
          onChange={(previewScripts) => updateSettings({ previewScripts })}
        />
      </Group>
    </>
  );
}

/**
 * The project tree, as the person likes to read it: how big, how tight, what
 * colour the names and their details are, whether modules stand out, and what
 * each row shows. A small tree beside the controls shows it as it will be.
 */
function TreeLookGroup() {
  const [settings, updateSettings] = useSettings();
  const tree = settings.tree;
  const set = (patch: Partial<typeof tree>) => updateSettings({ tree: { ...tree, ...patch } });
  const colours = (key: 'nameColour' | 'detailColour', options: Array<[string, string]>) => (
    <div className="group-swatches">
      <button
        className={`swatch is-none${tree[key] === null ? ' is-selected' : ''}`}
        title="The theme's own"
        aria-label="the theme's own"
        onClick={() => set({ [key]: null })}
      />
      {options.map(([colour, label]) => (
        <button key={colour} className={`swatch${tree[key] === colour ? ' is-selected' : ''}`} style={{ background: colour }} title={label} aria-label={label} onClick={() => set({ [key]: colour })} />
      ))}
      <label className="swatch-custom" title="Any colour">
        <input type="color" value={tree[key] ?? '#dfe1e5'} onChange={(event) => set({ [key]: event.target.value })} />
      </label>
    </div>
  );
  return (
    <Group title="Project tree" hint="Files, Packages and Project: how they read. Changes show at once, here and in every folder.">
      <Row label="Text size">
        <Segmented value={tree.fontSize} options={[['small', 'Small'], ['default', 'Default'], ['large', 'Large'], ['larger', 'Larger']]} onChange={(fontSize) => set({ fontSize })} />
      </Row>
      <Row label="Density" hint="How much room each row has.">
        <Segmented value={tree.density} options={[['compact', 'Compact'], ['normal', 'Normal'], ['comfortable', 'Comfortable']]} onChange={(density) => set({ density })} />
      </Row>
      <Row label="Icon size">
        <Segmented value={tree.iconSize} options={[['small', 'Small'], ['default', 'Default'], ['large', 'Large']]} onChange={(iconSize) => set({ iconSize })} />
      </Row>
      <Row label="Names" hint="Changed files keep git's colours.">
        {colours('nameColour', [['#dfe1e5', 'bright'], ['#bcbec4', 'soft'], ['#a9b7c6', 'Darcula'], ['#c8d0e0', 'cool']])}
      </Row>
      <Row label="Details" hint={'The grey beside a name: "Maven · v.2.1", "sources".'}>
        {colours('detailColour', [['#6f737a', 'faint'], ['#8c9099', 'grey'], ['#a8abb2', 'light'], ['#7aa2f7', 'blue']])}
      </Row>
      <Toggle label="Modules in bold" hint="As IntelliJ's Project view draws them." checked={tree.moduleBold} onChange={(moduleBold) => set({ moduleBold })} />
      <Toggle label="Show details beside names" hint="Maven and its version, sources or resources, counts." checked={tree.showDetail} onChange={(showDetail) => set({ showDetail })} />
      <Toggle label="Show each module's folder" hint="~/dev/shop/agent-ms beside agent-ms, in the Project view." checked={tree.showPath} onChange={(showPath) => set({ showPath })} />
      <Row label="Check for incoming commits" hint="A quiet fetch of every repository of the project, so the blue arrow shows new code waiting upstream. It never asks for a password.">
        <Segmented
          value={String(settings.gitAutoFetchMinutes ?? 5)}
          options={[['0', 'Never'], ['5', 'Every 5 min'], ['15', '15 min'], ['30', '30 min']]}
          onChange={(minutes) => updateSettings({ gitAutoFetchMinutes: Number(minutes) })}
        />
      </Row>

      <div className="tree-preview" aria-hidden="true">
        {[
          { depth: 0, name: 'agent-ms', hint: 'Maven · v.2.1', where: '~/dev/shop/agent-ms', module: true, open: true },
          { depth: 1, name: 'src/main/java', hint: 'sources', folder: true },
          { depth: 1, name: 'src/main/resources', hint: 'resources', folder: true, open: true },
          { depth: 2, name: 'application.yml' },
          { depth: 2, name: 'logback.xml' },
          { depth: 1, name: 'pom.xml' },
          { depth: 0, name: 'billing-ms', hint: 'Maven · v.2.1', where: '~/dev/shop/billing-ms', module: true },
        ].map((row) => (
          <div key={row.name + row.depth} className={`files-row is-view-row${row.module ? ' is-module' : ''}`} style={{ paddingLeft: 6 + row.depth * 12 }}>
            <span className={`files-chevron${row.open ? ' is-open' : ''}`}>{row.module || row.folder ? '›' : ''}</span>
            <FileIcon name={row.name} isDirectory={Boolean(row.module || row.folder)} open={row.open} style={settings.fileIcons === 'none' ? 'colour' : settings.fileIcons} folderColour={row.module ? '#d9534f' : settings.folderColour} folderStyle={settings.folderStyle} size={13} />
            <span className={`files-name${row.module || row.folder ? '' : ' is-file'}`}>{row.name}</span>
            {row.hint && <span className="files-hint">{row.hint}</span>}
            {row.module && tree.showPath && <span className="files-hint files-where">{row.where}</span>}
          </div>
        ))}
      </div>
    </Group>
  );
}

/* ---------- Sessions ---------- */

function SessionsSection() {
  const [settings, updateSettings] = useSettings();
  const profiles = useStore((s) => s.profiles);
  return (
    <>
      <Group title="New sessions">
        <Toggle
          label="Ask what to call a new session"
          hint="Otherwise the app names it. Its name is still offered as the suggestion."
          checked={settings.askSessionName}
          onChange={(askSessionName) => updateSettings({ askSessionName })}
        />
      </Group>

      <Group title="Project session" hint="The session at the right of a project — a normal session that knows what is open in the IDE and can read the other sessions' history.">
        <Row label="How it works" hint={settings.projectSessionMode === 'agent' ? 'Acts on its own within the project, keeps going until done, and is told when a build fails. Pushing or publishing still asks.' : 'Does what it is asked, and asks before anything beyond it.'}>
          <Segmented value={settings.projectSessionMode ?? 'onDemand'} options={[['onDemand', 'On demand'], ['agent', 'Agent']]} onChange={(projectSessionMode) => updateSettings({ projectSessionMode })} />
        </Row>
        <Row label="History it can read" hint="What every session sees with history_sessions, history_search and history_read. All of it stays on this machine.">
          <Segmented value={settings.sessionHistoryReach ?? 'project'} options={[['project', "This project's sessions"], ['all', 'Every session']]} onChange={(sessionHistoryReach) => updateSettings({ sessionHistoryReach })} />
        </Row>
      </Group>

      <Group title="Names">
        <Row
          label="Longest name shown"
          hint="Sessions, folders, extensions and clusters, on tabs and in the sidebar. A longer name is cut with …, and hovering it shows the whole of it."
        >
          <Slider
            value={settings.nameMaxChars}
            min={8}
            max={60}
            step={1}
            format={(v) => `${v} characters`}
            onChange={(nameMaxChars) => updateSettings({ nameMaxChars })}
          />
        </Row>
      </Group>

      <Group
        title="Sessions talking to each other"
        hint={
          <>
            A message arrives in the other session as a note saying who sent it, once that session is next
            waiting at its prompt — never while it is working. <strong>Its group</strong> keeps that to sessions
            in the same group; a session in no group reaches nobody. <strong>Every session</strong> opens it to
            everything running. Takes effect at once.
          </>
        }
      >
        <Row label="How far a session can reach">
          <Segmented
            value={settings.sessionMessaging}
            options={[
              ['group', 'Its group'],
              ['all', 'Every session'],
              ['off', 'Off'],
            ]}
            onChange={(sessionMessaging) => updateSettings({ sessionMessaging })}
          />
        </Row>
      </Group>

      <Group
        title="Session monitor"
        hint="Every session is read continuously from the conversation Claude Code already writes to disk — no requests, no tokens, whether or not these are on."
      >
        <Toggle
          label="Mark a session on its tab when it needs a look"
          hint="One that has filled its window, compacted itself, or started paying twice for the same context comes and tells you."
          checked={settings.sessionAlerts}
          onChange={(sessionAlerts) => updateSettings({ sessionAlerts })}
        />
        <Toggle
          label="Say what to do about it"
          hint="Each finding comes with the thing that usually fixes it."
          checked={settings.sessionSuggestions}
          onChange={(sessionSuggestions) => updateSettings({ sessionSuggestions })}
        />
        <Toggle
          label="Let the monitor warn a session in its own conversation"
          hint="The one part that acts rather than reports: a single note at the worst grade of finding, at most twice an hour, when the session is next waiting."
          checked={settings.tellSessions}
          onChange={(tellSessions) => updateSettings({ tellSessions })}
        />
        <Row
          label="Second opinion runs on"
          hint="One short request, given the measurements only. An account of its own keeps it off the work's allowance."
        >
          <select
            value={settings.advisorProfileId ?? ''}
            onChange={(event) => updateSettings({ advisorProfileId: event.target.value || null })}
          >
            <option value="">Whichever the app would use</option>
            {profiles.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name}
              </option>
            ))}
          </select>
        </Row>
      </Group>

      <Group title="Context">
        <Row
          label="Compact by itself at"
          hint="Smaller compacts sooner and more often; larger keeps more. Applies to sessions started from now on."
        >
          <select value={settings.autocompact} onChange={(event) => updateSettings({ autocompact: event.target.value })}>
            <option value="">Claude decides</option>
            <option value="auto">Automatic</option>
            <option value="100k">100k tokens</option>
            <option value="200k">200k tokens</option>
            <option value="400k">400k tokens</option>
            <option value="800k">800k tokens</option>
          </select>
        </Row>
      </Group>
    </>
  );
}

/* ---------- Conversations ---------- */

/**
 * The recording switch, with what it is costing right now beside it. A warning
 * about growth is abstract; a number you can watch is not.
 */
function ConversationsSection() {
  const [settings, updateSettings] = useSettings();
  const [stats, setStats] = useState<{
    onDisk: number;
    entries: number;
    sessions: number;
    recording: number;
    textBytes: number;
    commandBytes: number;
    snapshotBytes: number;
    retention: { ok: boolean; removed?: number; copies?: number; error?: string; at: number; days: number } | null;
    retentionRunning: boolean;
    compactOnQuit: boolean;
  } | null>(null);
  const retentionDays = settings.conversationRetentionDays ?? null;
  const preset = retentionDays === null ? 'forever' : [30, 60, 90, 180].includes(retentionDays) ? String(retentionDays) : 'custom';
  const [custom, setCustom] = useState(preset === 'custom' ? String(retentionDays) : '');
  const [customOpen, setCustomOpen] = useState(preset === 'custom');
  const [confirming, setConfirming] = useState(false);

  const load = () => window.api.history.storage().then(setStats);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, 15000);
    return () => window.clearInterval(timer);
  }, []);

  const heavy = (stats?.onDisk ?? 0) > 500 * 1024 * 1024;
  const commandShare =
    stats && stats.textBytes > 0 ? Math.round((100 * stats.commandBytes) / stats.textBytes) : null;

  return (
    <Group
      title="Conversations"
      hint="What you asked, what Claude answered, and every command it ran with what came back — kept so a session can be read and searched from History long after its tab is gone. Single sessions can opt out from their right-click menu."
    >
      <Toggle
        label="Keep a copy of every conversation"
        checked={settings.recordConversations}
        onChange={(recordConversations) => updateSettings({ recordConversations })}
      />
      <Toggle
        label={
          <>
            Include what commands printed
            {commandShare !== null && <em className="share"> — {commandShare}% of what is kept</em>}
          </>
        }
        hint="Command output is nearly all of it: turning this off keeps the thread readable at a fraction of the space."
        disabled={!settings.recordConversations}
        checked={settings.recordCommandOutput}
        onChange={(recordCommandOutput) => updateSettings({ recordCommandOutput })}
      />

      <div className="retention">
        <div className="retention-head">
          <span className="retention-label">Keep conversations for</span>
          <div className="segmented" role="radiogroup" aria-label="Keep conversations for">
            {(['30', '60', '90', '180'] as const).map((days) => (
              <button
                key={days}
                role="radio"
                aria-checked={preset === days && !customOpen}
                className={preset === days && !customOpen ? 'is-on' : ''}
                onClick={() => {
                  setCustomOpen(false);
                  updateSettings({ conversationRetentionDays: Number(days) });
                }}
              >
                {days} days
              </button>
            ))}
            <button
              role="radio"
              aria-checked={customOpen || preset === 'custom'}
              className={customOpen || preset === 'custom' ? 'is-on' : ''}
              onClick={() => setCustomOpen(true)}
            >
              Custom
            </button>
            <button
              role="radio"
              aria-checked={preset === 'forever' && !customOpen}
              className={preset === 'forever' && !customOpen ? 'is-on' : ''}
              onClick={() => {
                setCustomOpen(false);
                updateSettings({ conversationRetentionDays: null });
              }}
            >
              Forever
            </button>
          </div>
        </div>
        {customOpen && (
          <div className="retention-custom">
            <input
              type="number"
              min={1}
              max={3650}
              value={custom}
              placeholder="days"
              autoFocus
              onChange={(event) => setCustom(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') (event.target as HTMLInputElement).blur();
              }}
              onBlur={() => {
                const days = Math.round(Number(custom));
                if (Number.isFinite(days) && days >= 1 && days <= 3650) updateSettings({ conversationRetentionDays: days });
              }}
            />
            <span>days</span>
          </div>
        )}
        <p className="form-hint">
          {retentionDays === null
            ? 'Everything is kept. With a limit, what is older — the conversation, its search entries and its saved copy — is removed in the background, and again every six hours; a session still open keeps its copy.'
            : `Older than ${retentionDays} days is removed in the background, and again every six hours; a session still open keeps its copy.`}
          {stats?.retentionRunning && ' Removing now…'}
          {!stats?.retentionRunning && stats?.retention?.ok &&
            ` Last pass ${new Date(stats.retention.at).toLocaleString()}: ${stats.retention.removed ?? 0} entries and ${stats.retention.copies ?? 0} saved copies removed.`}
          {!stats?.retentionRunning && stats?.retention && !stats.retention.ok && ` The last pass failed: ${stats.retention.error}.`}
          {stats?.compactOnQuit && ' The database file shrinks the next time the app quits (once, a few seconds).'}
        </p>
      </div>

      <div className={`storage${heavy ? ' is-heavy' : ''}`}>
        <div className="storage-figure">
          <strong>{formatBytes((stats?.onDisk ?? 0) + (stats?.snapshotBytes ?? 0))}</strong>
          <small>
            {stats
              ? `${formatBytes(stats.onDisk)} database · ${formatBytes(stats.snapshotBytes)} saved copies · ${stats.recording} recording`
              : 'measuring…'}
          </small>
        </div>
        <button
          className={`ghost-btn tiny${confirming ? ' is-danger' : ''}`}
          disabled={!stats?.entries}
          onClick={async () => {
            if (!confirming) {
              setConfirming(true);
              return;
            }
            await window.api.history.forgetAllTranscripts();
            setConfirming(false);
            load();
          }}
        >
          {confirming ? 'Sure? Delete' : 'Delete stored'}
        </button>
      </div>
      <p className="form-hint">
        Roughly 2&nbsp;bytes per character kept. Deleting frees the space at once; the session index and the
        ability to continue a past conversation are untouched.
      </p>
    </Group>
  );
}

function PaletteChip({
  name,
  selected,
  swatches,
  onSelect,
}: {
  name: string;
  selected: boolean;
  swatches: string[];
  onSelect(): void;
}) {
  return (
    <button className={`palette${selected ? ' is-selected' : ''}`} onClick={onSelect} title={name}>
      <span className="palette-swatches">
        {swatches.map((colour, i) => (
          <i key={i} style={{ background: colour }} />
        ))}
      </span>
      <span className="palette-name">{name}</span>
    </button>
  );
}

/** <input type="color"> only understands #rrggbb. */
function normalise(value: string) {
  return /^#[0-9a-f]{6}$/i.test(value) ? value : '#000000';
}
