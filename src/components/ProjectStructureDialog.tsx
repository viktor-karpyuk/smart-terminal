import { useEffect, useMemo, useState } from 'react';
import type { DirEntry, FolderMark, ProjectArtifact, ProjectConfig, ProjectFacet, ProjectLibrary, ProjectModule } from '../global';
import { MARK_COLOR, MARK_LABEL, setProjectConfig, useProjectStructure, type StructureSection } from '../lib/projectStructure';
import { useStore } from '../state/store';

/*
 * Project Structure (⌘;), as IntelliJ lays it out: Project Settings
 * (Project, Modules, Libraries, Facets, Artifacts) and Platform Settings
 * (SDKs, Global Libraries) down the left, then Problems; the page on the
 * right; Cancel, Apply and OK along the foot. Nothing is written until Apply
 * or OK — Cancel and Escape put everything back.
 *
 * What is read from the build is shown as the build says it: the modules each
 * pom names (beside the project too), the versions their properties and
 * parents fill in, which dependencies are other modules, the jars in the local
 * Maven repository. What is set here is this machine's: the SDKs, the language
 * levels, the folders marked, the files left out.
 */

type Sdk = { home: string; name: string; version?: string; vendor?: string; added?: boolean };

interface Project {
  modules: ProjectModule[];
  missing: Array<{ from: string; name: string; dir: string }>;
  libraries: ProjectLibrary[];
  facets: ProjectFacet[];
  artifacts: ProjectArtifact[];
}

/** What has been changed and not yet applied. A null in a map takes that entry away. */
type Draft = {
  name?: string | null;
  sdk?: string | null;
  languageLevel?: string | null;
  compilerOutput?: string | null;
  marks?: Record<string, FolderMark | null>;
  moduleSdk?: Record<string, string | null>;
  moduleLevel?: Record<string, string | null>;
  excludeFiles?: Record<string, string | null>;
};
type MapKey = 'marks' | 'moduleSdk' | 'moduleLevel' | 'excludeFiles';

const EMPTY_CONFIG: ProjectConfig = { sdk: null, languageLevel: null, name: null, marks: {}, moduleSdk: {}, moduleLevel: {}, excludeFiles: {}, compilerOutput: null };

function merged(config: ProjectConfig | undefined, draft: Draft): ProjectConfig {
  const base = { ...EMPTY_CONFIG, ...(config ?? {}) };
  const map = <T,>(own: Record<string, T> | undefined, change: Record<string, T | null> | undefined) => {
    const out: Record<string, T> = { ...(own ?? {}) };
    for (const [key, value] of Object.entries(change ?? {})) {
      if (value === null || value === undefined || value === '') delete out[key];
      else out[key] = value;
    }
    return out;
  };
  return {
    ...base,
    ...('name' in draft ? { name: draft.name ?? null } : {}),
    ...('sdk' in draft ? { sdk: draft.sdk ?? null } : {}),
    ...('languageLevel' in draft ? { languageLevel: draft.languageLevel ?? null } : {}),
    ...('compilerOutput' in draft ? { compilerOutput: draft.compilerOutput ?? null } : {}),
    marks: map(base.marks, draft.marks),
    moduleSdk: map(base.moduleSdk, draft.moduleSdk),
    moduleLevel: map(base.moduleLevel, draft.moduleLevel),
    excludeFiles: map(base.excludeFiles, draft.excludeFiles),
  };
}

function useSdks() {
  const [sdks, setSdks] = useState<Sdk[]>([]);
  const load = () =>
    void window.api.project.sdks().then((answer) => {
      const added = answer.added.map((one) => ({ ...one, added: true }));
      const detected = answer.detected.filter((one) => !added.some((a) => a.home === one.home));
      setSdks([...detected, ...added]);
    });
  useEffect(load, []);
  return { sdks, reload: load };
}

/** A path as a person reads it: under the home folder, from ~. */
function useShort() {
  const home = useStore((s) => s.homedir);
  return (full: string) => (home && full.startsWith(home) ? `~${full.slice(home.length)}` : full);
}

/** The major version a JDK is: "21.0.4" → 21, "1.8.0_402" → 8. */
function major(version: string | undefined | null): number | null {
  if (!version) return null;
  const parts = version.split(/[._+-]/).map(Number);
  if (parts[0] === 1 && parts[1]) return parts[1];
  return Number.isFinite(parts[0]) ? parts[0] : null;
}

function sdkLabel(sdk: Sdk | undefined, home: string | null) {
  if (!home) return null;
  if (!sdk) return home.split('/').slice(-3).join('/');
  return `${sdk.name}${sdk.version ? ` · ${sdk.version}` : ''}`;
}

function SdkSelect({ value, sdks, onChange, auto }: { value: string | null; sdks: Sdk[]; onChange(home: string | null): void; auto: string }) {
  return (
    <select className="ps-select" value={value ?? ''} onChange={(event) => onChange(event.target.value || null)}>
      <option value="">{auto}</option>
      {sdks.map((sdk) => (
        <option key={sdk.home} value={sdk.home}>
          {sdkLabel(sdk, sdk.home)}
          {sdk.vendor ? ` — ${sdk.vendor}` : ''}
        </option>
      ))}
      {value && !sdks.some((sdk) => sdk.home === value) && <option value={value}>{value}</option>}
    </select>
  );
}

/** IntelliJ names each level by what it brought, so the choice says what it allows. */
const LEVELS: Array<[string, string]> = [
  ['25', 'Compact source files, module imports'],
  ['24', 'Stream gatherers, flexible constructor bodies'],
  ['23', 'Primitive types in patterns, markdown doc comments'],
  ['22', 'Unnamed variables and patterns'],
  ['21', 'Record patterns, pattern matching for switch'],
  ['17', 'Sealed types, always-strict floating-point'],
  ['11', 'Local variable syntax for lambda parameters'],
  ['8', 'Lambdas, type annotations, etc.'],
];

function LevelSelect({ value, onChange, auto }: { value: string | null; onChange(level: string | null): void; auto: string }) {
  return (
    <select className="ps-select" value={value ?? ''} onChange={(event) => onChange(event.target.value || null)}>
      <option value="">{auto}</option>
      {LEVELS.map(([level, what]) => (
        <option key={level} value={level}>
          {level} — {what}
        </option>
      ))}
    </select>
  );
}

const MODULE_ICON = (
  <svg className="ps-ico" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
    <path d="M1.8 4.2h4.4l1.3 1.5h6.7v7.6H1.8z" />
    <rect x="9.6" y="9.2" width="4.6" height="4.6" rx="0.8" fill="#4f7fd6" stroke="none" />
  </svg>
);
const LIB_ICON = (
  <svg className="ps-ico" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
    <rect x="2" y="3" width="3" height="10.5" rx="0.6" />
    <rect x="6" y="3" width="3" height="10.5" rx="0.6" />
    <path d="m10.4 3.6 2.8-.7 2 10.1-2.8.7z" />
  </svg>
);
const FOLDER_ICON = (color?: string) => (
  <svg className="ps-ico" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke={color ?? 'currentColor'} strokeWidth="1.3">
    <path d="M1.8 4.2h4.4l1.3 1.5h6.7v7.6H1.8z" fill={color ? `${color}33` : 'none'} />
  </svg>
);

/* ---------- Project ---------- */

function ProjectPage({ root, project, config, sdks, change, go }: PageProps & { go(section: StructureSection): void }) {
  const asked = [...new Set(project.modules.map((m) => m.javaVersion).filter(Boolean))] as string[];
  const boot = [...new Set(project.modules.map((m) => m.springBoot).filter(Boolean))] as string[];
  const withCode = project.modules.filter((m) => m.packaging !== 'pom').length;
  return (
    <div className="ps-page">
      <h3>Project</h3>
      <p className="ps-hint">Default settings for all modules. Configure them for each module on its page as needed.</p>
      <div className="ps-grid">
        <label>Name:</label>
        <input value={config.name ?? root.split('/').pop() ?? ''} onChange={(event) => change({ name: event.target.value })} />
        <label>SDK:</label>
        <div className="ps-row">
          <SdkSelect value={config.sdk} sdks={sdks} auto="Chosen per module, by the Java version it asks for" onChange={(sdk) => change({ sdk })} />
          <button className="ghost-btn" onClick={() => go('sdks')}>
            Edit
          </button>
        </div>
        <label>Language level:</label>
        <LevelSelect value={config.languageLevel} onChange={(languageLevel) => change({ languageLevel })} auto={`SDK default${asked.length ? ` — the build asks for ${asked.join(', ')}` : ''}`} />
        <label>Compiler output:</label>
        <div className="ps-row">
          <input value={config.compilerOutput ?? ''} placeholder="Each module's target/ — Maven decides" onChange={(event) => change({ compilerOutput: event.target.value })} />
          <button
            className="ghost-btn ps-pick"
            title="Choose a folder"
            onClick={() => void window.api.project.pick(root).then((choice) => choice?.directory && change({ compilerOutput: choice.path }))}
          >
            {FOLDER_ICON()}
          </button>
        </div>
        <span />
        <p className="ps-hint">Used for module subdirectories, Production and Test directories for the corresponding sources. A Maven build writes to each module's own target/ whatever this says.</p>
      </div>
      <div className="ps-cards">
        <div className="ps-card">
          <b>{project.modules.length}</b>
          <span>modules</span>
          <small>{withCode} with code · {project.modules.length - withCode} aggregators</small>
        </div>
        <div className="ps-card">
          <b>{project.libraries.length}</b>
          <span>libraries</span>
          <small>{project.libraries.filter((lib) => lib.files && !lib.files.classes.exists).length} not downloaded yet</small>
        </div>
        <div className="ps-card">
          <b>{asked.length ? asked.join(' · ') : '—'}</b>
          <span>Java asked for</span>
          <small>{boot.length ? `Spring Boot ${boot.join(', ')}` : 'no Spring Boot parent'}</small>
        </div>
      </div>
      <div className="ps-grid">
        <label>Root:</label>
        <span className="ps-path">{root}</span>
      </div>
    </div>
  );
}

/* ---------- Modules ---------- */

interface PageProps {
  root: string;
  project: Project;
  config: ProjectConfig;
  sdks: Sdk[];
  change(patch: Draft): void;
  changeIn(key: MapKey, entries: Record<string, string | null>): void;
}

const ORDER: FolderMark[] = ['sources', 'tests', 'resources', 'test-resources', 'excluded'];
const GROUP_LABEL: Record<FolderMark, string> = {
  sources: 'Source Folders',
  tests: 'Test Source Folders',
  resources: 'Resource Folders',
  'test-resources': 'Test Resource Folders',
  excluded: 'Excluded Folders',
};
const SHORT_LABEL: Record<FolderMark, string> = { sources: 'Sources', tests: 'Tests', resources: 'Resources', 'test-resources': 'Test Resources', excluded: 'Excluded' };

/** A module's folders, marked: what the build lays out, and what was marked by hand on top. */
function marksOf(module: ProjectModule, modules: ProjectModule[], config: ProjectConfig) {
  const prefix = module.relative === '.' ? '' : `${module.relative}/`;
  const out: Record<string, { mark: FolderMark; own: boolean }> = {};
  for (const [rel, mark] of Object.entries(module.roots)) out[rel] = { mark, own: false };
  for (const [rel, mark] of Object.entries(config.marks)) {
    if (!rel.startsWith(prefix)) continue;
    // The project's own folder holds the other modules' folders too: theirs are not its.
    if (prefix === '' && modules.some((m) => m.relative !== '.' && rel.startsWith(`${m.relative}/`))) continue;
    out[rel.slice(prefix.length)] = { mark, own: true };
  }
  return out;
}

function ModulesPage(props: PageProps & { picked: string | null; pick(relative: string): void }) {
  const { root, project, config, sdks, changeIn, picked, pick } = props;
  const [filter, setFilter] = useState('');
  const [tab, setTab] = useState<'sources' | 'paths' | 'dependencies'>('sources');
  const modules = project.modules;
  const module = modules.find((m) => m.relative === picked) ?? modules.find((m) => m.packaging !== 'pom') ?? modules[0];
  const shown = modules.filter((m) => !filter || m.name.toLowerCase().includes(filter.toLowerCase()));
  if (!module) return <div className="ps-page ps-hint">No pom.xml in this folder, or named by one.</div>;
  return (
    <div className="ps-split">
      <div className="ps-list">
        <input className="ps-filter" placeholder="Filter modules" value={filter} onChange={(event) => setFilter(event.target.value)} />
        <div className="ps-list-count">{shown.length === modules.length ? `${modules.length} modules` : `${shown.length} of ${modules.length}`}</div>
        {shown.map((m) => (
          <button key={m.relative} className={`ps-item is-two${m.relative === module.relative ? ' is-on' : ''}`} onClick={() => pick(m.relative)} title={m.dir}>
            {MODULE_ICON}
            <span className="ps-two">
              <span className="ps-ellipsis">{m.name}</span>
              <small>{m.packaging === 'pom' ? 'aggregator' : m.packaging}{m.version ? ` · ${m.version}` : ''}</small>
            </span>
          </button>
        ))}
        {!shown.length && <p className="ps-hint ps-pad">No module matches.</p>}
      </div>
      <div className="ps-detail">
        <ModuleHeader module={module} />
        <div className="ps-tabs">
          {(['sources', 'paths', 'dependencies'] as const).map((one) => (
            <button key={one} className={tab === one ? 'is-on' : ''} onClick={() => setTab(one)}>
              {one === 'sources' ? 'Sources' : one === 'paths' ? 'Paths' : 'Dependencies'}
              {one === 'dependencies' && <small> {module.libraries?.length ?? module.dependencies.length}</small>}
            </button>
          ))}
        </div>
        {tab === 'sources' && <SourcesTab {...props} module={module} />}
        {tab === 'paths' && <PathsTab module={module} config={config} />}
        {tab === 'dependencies' && <DependenciesTab module={module} modules={modules} config={config} sdks={sdks} changeIn={changeIn} pick={pick} />}
        <span hidden>{root}</span>
      </div>
    </div>
  );
}

/** Who the module is, at a glance: its name, its coordinates, and what it is built with. */
function ModuleHeader({ module }: { module: ProjectModule }) {
  const short = useShort();
  return (
    <div className="ps-module-head">
      <div className="ps-module-title">
        {MODULE_ICON}
        <h3>{module.name}</h3>
        {module.displayName && module.displayName !== module.name && <span className="ps-hint">{module.displayName}</span>}
      </div>
      <div className="ps-badges">
        <span className="ps-tag">{module.packaging === 'pom' ? 'aggregator' : module.packaging}</span>
        {module.version && <span className="ps-tag">{/^\d/.test(module.version) ? `v${module.version}` : module.version}</span>}
        {module.javaVersion && <span className="ps-tag is-java">Java {module.javaVersion}</span>}
        {module.springBoot && <span className="ps-tag is-boot">Spring Boot {module.springBoot}</span>}
        <span className="ps-coords" title="groupId:artifactId">{module.groupId}:{module.artifactId}</span>
      </div>
      <span className="ps-path" title={module.dir}>{short(module.dir)}</span>
    </div>
  );
}

function SourcesTab({ project, config, changeIn, module }: PageProps & { module: ProjectModule }) {
  const [selected, setSelected] = useState<string | null>(null);
  const marks = marksOf(module, project.modules, config);
  const prefix = module.relative === '.' ? '' : `${module.relative}/`;
  const setMark = (relative: string, mark: FolderMark | null) => changeIn('marks', { [`${prefix}${relative}`]: mark });
  const level = config.moduleLevel[module.relative] ?? null;
  return (
    <div className="ps-sources">
      <div className="ps-grid is-tight">
        <label>Language level:</label>
        <LevelSelect value={level} onChange={(next) => changeIn('moduleLevel', { [module.relative]: next })} auto={`Project default${config.languageLevel ? ` (${config.languageLevel})` : module.javaVersion ? ` — the pom asks for ${module.javaVersion}` : ''}`} />
      </div>
      <div className="ps-markbar">
        <span>{selected ? <>Mark <b>{selected}</b> as:</> : 'Mark as:'}</span>
        {ORDER.map((mark) => (
          <button
            key={mark}
            disabled={!selected}
            className={selected && marks[selected]?.mark === mark ? 'is-on' : ''}
            title={selected ? `Mark ${selected} as ${MARK_LABEL[mark]}` : 'Pick a folder in the tree first'}
            onClick={() => selected && setMark(selected, marks[selected]?.mark === mark && marks[selected]?.own ? null : mark)}
          >
            {FOLDER_ICON(MARK_COLOR[mark])}
            {SHORT_LABEL[mark]}
          </button>
        ))}
      </div>
      <div className="ps-roots-split">
        <div className="ps-content-tree">
          <FolderRow dir={module.dir} relative="" depth={0} marks={marks} selected={selected} onSelect={setSelected} rootLabel={useShort()(module.dir)} />
          {!selected && <p className="ps-hint ps-tree-hint">Pick a folder, then mark it above.</p>}
        </div>
        <div className="ps-root-groups">
          <div className="ps-root-head" title={module.dir}>
            /…/{module.dir.split('/').pop()}
          </div>
          {!Object.keys(marks).length && <p className="ps-hint">Nothing marked. Maven's own folders (src/main/java and the rest) appear here once they exist.</p>}
          {ORDER.map((mark) => {
            const here = Object.entries(marks).filter(([, one]) => one.mark === mark).sort(([a], [b]) => a.localeCompare(b));
            if (!here.length) return null;
            return (
              <div key={mark} className="ps-root-group">
                <b style={{ color: MARK_COLOR[mark] }}>{GROUP_LABEL[mark]}</b>
                {here.map(([rel, one]) => (
                  <div key={rel} className={`ps-root-item${selected === rel ? ' is-on' : ''}`} onClick={() => setSelected(rel)}>
                    <span style={{ color: MARK_COLOR[mark] }}>{rel}</span>
                    {one.own ? (
                      <button className="ps-x" title="Unmark: back to what the build says" onClick={(event) => {
                        event.stopPropagation();
                        setMark(rel, null);
                      }}>
                        ×
                      </button>
                    ) : (
                      <small title="Laid out by Maven">build</small>
                    )}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      </div>
      <div className="ps-grid is-tight">
        <label>Exclude files:</label>
        <input
          value={config.excludeFiles[module.relative] ?? ''}
          placeholder="*.log;tmp*"
          onChange={(event) => changeIn('excludeFiles', { [module.relative]: event.target.value })}
        />
        <span />
        <p className="ps-hint ps-under">Use ; to separate name patterns, * for any number of symbols, ? for one. Left out of search.</p>
      </div>
    </div>
  );
}

/** One folder of a module's content root, its sub-folders read when it is opened. */
function FolderRow({ dir, relative, depth, marks, selected, onSelect, rootLabel }: { dir: string; relative: string; depth: number; marks: Record<string, { mark: FolderMark }>; selected: string | null; onSelect(relative: string): void; rootLabel?: string }) {
  const [open, setOpen] = useState(depth === 0);
  const [children, setChildren] = useState<DirEntry[] | null>(null);
  useEffect(() => {
    if (!open || children) return;
    void window.api.files.list(dir).then((answer) => setChildren((answer.entries ?? []).filter((entry) => entry.isDirectory && entry.name !== '.git').sort((a, b) => a.name.localeCompare(b.name))));
  }, [open, dir, children]);
  const mark = relative ? marks[relative]?.mark : undefined;
  return (
    <>
      <div
        className={`ps-tree-row${selected === relative && relative ? ' is-on' : ''}`}
        style={{ paddingLeft: 6 + depth * 14 }}
        onClick={() => relative && onSelect(relative)}
        onDoubleClick={() => setOpen((was) => !was)}
      >
        <span className={`ps-caret${open ? ' is-open' : ''}`} onClick={(event) => {
          event.stopPropagation();
          setOpen((was) => !was);
        }}>
          ›
        </span>
        {FOLDER_ICON(mark ? MARK_COLOR[mark] : undefined)}
        <span style={mark ? { color: MARK_COLOR[mark] } : undefined}>{rootLabel ?? dir.split('/').pop()}</span>
      </div>
      {open && depth === 0 && children && !children.length && (
        <p className="ps-hint ps-tree-hint" style={{ paddingLeft: 26 }}>No folders in it yet.</p>
      )}
      {open &&
        children?.map((entry) => (
          <FolderRow key={entry.path} dir={entry.path} relative={relative ? `${relative}/${entry.name}` : entry.name} depth={depth + 1} marks={marks} selected={selected} onSelect={onSelect} />
        ))}
    </>
  );
}

function PathsTab({ module, config }: { module: ProjectModule; config: ProjectConfig }) {
  if (!module.output) return <p className="ps-hint ps-pad">An aggregator: it builds nothing of its own, only the modules it lists.</p>;
  return (
    <div className="ps-pad">
      <h4>Compiler Output</h4>
      <label className="ps-radio">
        <input type="radio" checked readOnly /> Use module compile output path, as the Maven build lays it out
      </label>
      <div className="ps-grid">
        <label>Output path:</label>
        <span className="ps-path">{module.dir}/{module.output.classes}</span>
        <label>Test output path:</label>
        <span className="ps-path">{module.dir}/{module.output.testClasses}</span>
        <label>Artifact:</label>
        <span className="ps-path">{module.dir}/{module.output.artifact}</span>
      </div>
      <label className="ps-radio">
        <input type="checkbox" checked readOnly /> Exclude output paths <span className="ps-hint">— target/ is never searched</span>
      </label>
      {config.compilerOutput && <p className="ps-hint">The project's compiler output ({config.compilerOutput}) is IntelliJ's; Maven writes here.</p>}
    </div>
  );
}

function DependenciesTab({ module, modules, config, sdks, changeIn, pick }: { module: ProjectModule; modules: ProjectModule[]; config: ProjectConfig; sdks: Sdk[]; changeIn: PageProps['changeIn']; pick(relative: string): void }) {
  const [filter, setFilter] = useState('');
  const deps = (module.libraries ?? module.dependencies.map((dep) => ({ ...dep, managedBy: null, module: null })))
    .filter((dep) => !filter || `${dep.groupId}:${dep.artifactId}`.toLowerCase().includes(filter.toLowerCase()))
    // Other modules first, as IntelliJ lists them, then the libraries by name.
    .sort((a, b) => Number(Boolean(b.module)) - Number(Boolean(a.module)) || a.artifactId.localeCompare(b.artifactId));
  const scopes = deps.reduce<Record<string, number>>((acc, dep) => ({ ...acc, [dep.scope]: (acc[dep.scope] ?? 0) + 1 }), {});
  return (
    <div className="ps-pad">
      <div className="ps-grid is-tight">
        <label>Module SDK:</label>
        <SdkSelect
          value={config.moduleSdk[module.relative] ?? null}
          sdks={sdks}
          auto={config.sdk ? 'Project SDK' : `Chosen by the Java version it asks for${module.javaVersion ? ` (${module.javaVersion})` : ''}`}
          onChange={(home) => changeIn('moduleSdk', { [module.relative]: home })}
        />
      </div>
      <div className="ps-row ps-dep-tools">
        <input className="ps-filter" placeholder="Filter dependencies" value={filter} onChange={(event) => setFilter(event.target.value)} />
        <span className="ps-hint">
          {Object.entries(scopes).map(([scope, n]) => `${n} ${scope}`).join(' · ')}
        </span>
      </div>
      <div className="ps-deps">
        <div className="ps-dep is-head">
          <span>Dependency</span>
          <span>Version</span>
          <span>Scope</span>
        </div>
        {deps.map((dep) => {
          const target = dep.module ? modules.find((m) => m.relative === dep.module) : null;
          return (
            <div key={`${dep.groupId}:${dep.artifactId}`} className={`ps-dep${target ? ' is-module' : ''}`} onDoubleClick={() => target && pick(target.relative)}>
              <span className="ps-dep-name">
                {target ? MODULE_ICON : LIB_ICON}
                {target ? (
                  <button className="link-btn" onClick={() => pick(target.relative)} title="Open this module">
                    {dep.artifactId}
                  </button>
                ) : (
                  <b>{dep.artifactId}</b>
                )}
                <span className="ps-hint">{dep.groupId}</span>
              </span>
              <span className="ps-path" title={dep.managedBy ? `Managed by ${dep.managedBy}` : undefined}>
                {dep.version ?? (dep.managedBy ? '' : '—')}
                {dep.managedBy && <em className="ps-managed">{dep.version ? ' · ' : ''}managed by {dep.managedBy}</em>}
              </span>
              <span className={`ps-scope is-${dep.scope}`}>{dep.scope}</span>
            </div>
          );
        })}
        {!deps.length && <p className="ps-hint">{filter ? 'Nothing matches.' : 'No dependencies declared in this pom.xml.'}</p>}
      </div>
    </div>
  );
}

/* ---------- Libraries ---------- */

function LibrariesPage({ project, pickModule }: { project: Project; pickModule(relative: string): void }) {
  const [filter, setFilter] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const shown = project.libraries.filter((lib) => !filter || lib.key.toLowerCase().includes(filter.toLowerCase()));
  const lib = project.libraries.find((one) => one.key === picked) ?? shown[0];
  const versions = useMemo(() => {
    const by = new Map<string, Set<string>>();
    for (const one of project.libraries) if (one.version) by.set(`${one.groupId}:${one.artifactId}`, (by.get(`${one.groupId}:${one.artifactId}`) ?? new Set()).add(one.version));
    return by;
  }, [project.libraries]);
  return (
    <div className="ps-split">
      <div className="ps-list">
        <input className="ps-filter" placeholder={`Filter ${project.libraries.length} libraries`} value={filter} onChange={(event) => setFilter(event.target.value)} />
        {shown.map((one) => {
          const absent = one.files && !one.files.classes.exists;
          const clash = (versions.get(`${one.groupId}:${one.artifactId}`)?.size ?? 0) > 1;
          return (
            <button key={one.key} className={`ps-item is-two${one.key === lib?.key ? ' is-on' : ''}${absent ? ' is-absent' : ''}`} onClick={() => setPicked(one.key)} title={`Maven: ${one.key}`}>
              {LIB_ICON}
              <span className="ps-two">
                <span className="ps-ellipsis">
                  {one.artifactId} <em>{one.version ?? (one.managedBy ? 'managed' : '?')}</em>
                </span>
                <small className="ps-ellipsis">{one.groupId}</small>
              </span>
              {clash && <small className="ps-warn" title="Another version of it is used too">≠</small>}
              {absent && <small title="Not in the local Maven repository yet">↓</small>}
            </button>
          );
        })}
      </div>
      {lib ? (
        <div className="ps-detail">
          <div className="ps-grid is-tight">
            <label>Name:</label>
            <input value={`Maven: ${lib.key}`} readOnly />
          </div>
          <div className="ps-lib-files">
            {(['classes', 'sources', 'javadoc'] as const).map((kind) => {
              const file = lib.files?.[kind];
              return (
                <div key={kind} className="ps-lib-group">
                  <b>{kind === 'classes' ? 'Classes' : kind === 'sources' ? 'Sources' : 'JavaDocs'}</b>
                  {file ? (
                    <span className={`ps-path${file.exists ? '' : ' is-missing'}`} title={file.exists ? file.path : `Not in the local repository: ${file.path}`}>
                      {file.path}
                    </span>
                  ) : (
                    <span className="ps-hint">Its version is not known, so its files cannot be found.</span>
                  )}
                </div>
              );
            })}
          </div>
          <div className="ps-grid">
            <label>Version:</label>
            <span>
              {lib.version ?? (lib.managedBy ? 'set by the parent' : 'unknown')}
              {lib.managedBy && <span className="ps-hint"> · managed by {lib.managedBy}</span>}
            </span>
            <label>Scope:</label>
            <span>{lib.scopes.join(', ')}</span>
            <label>Used by:</label>
            <span className="ps-chips">
              {lib.modules.map((relative) => (
                <button key={relative} className="ps-chip" onClick={() => pickModule(relative)}>
                  {project.modules.find((m) => m.relative === relative)?.name ?? relative}
                </button>
              ))}
            </span>
            {(versions.get(`${lib.groupId}:${lib.artifactId}`)?.size ?? 0) > 1 && (
              <>
                <label>Also as:</label>
                <span className="ps-warn">{[...(versions.get(`${lib.groupId}:${lib.artifactId}`) ?? [])].filter((v) => v !== lib.version).join(', ')}</span>
              </>
            )}
          </div>
          <p className="ps-hint">What the poms declare. What these bring in turn, Maven resolves when it builds.</p>
        </div>
      ) : (
        <div className="ps-page ps-hint">No libraries declared.</div>
      )}
    </div>
  );
}

/* ---------- Facets ---------- */

function FacetsPage({ project, pickModule }: { project: Project; pickModule(relative: string): void }) {
  const kinds: Array<ProjectFacet['kind']> = ['Spring', 'Web', 'JPA'];
  const [picked, setPicked] = useState<string | null>(null);
  const nameOf = (relative: string) => project.modules.find((m) => m.relative === relative)?.name ?? relative;
  const facet = project.facets.find((one) => `${one.kind}:${one.module}` === picked) ?? null;
  return (
    <div className="ps-split">
      <div className="ps-list">
        {kinds.map((kind) => {
          const here = project.facets.filter((one) => one.kind === kind);
          if (!here.length) return null;
          return (
            <div key={kind}>
              <div className="ps-list-head">{kind}</div>
              {here.map((one) => (
                <button key={`${kind}:${one.module}`} className={`ps-item is-nested${picked === `${kind}:${one.module}` ? ' is-on' : ''}`} onClick={() => setPicked(`${kind}:${one.module}`)}>
                  {MODULE_ICON}
                  <span>
                    {kind} ({nameOf(one.module)})
                  </span>
                </button>
              ))}
            </div>
          );
        })}
        {!project.facets.length && <p className="ps-hint ps-pad">No Spring, Web or JPA module found.</p>}
        <div className="ps-list-head">Detection</div>
        <p className="ps-hint ps-pad">Found from what each module depends on: Spring from org.springframework, Web from spring-boot-starter-web or a war, JPA from spring-boot-starter-data-jpa or Hibernate.</p>
      </div>
      <div className="ps-detail">
        {facet ? (
          <div className="ps-grid">
            <label>Facet:</label>
            <span>{facet.kind}</span>
            <label>Module:</label>
            <button className="link-btn ps-left" onClick={() => pickModule(facet.module)}>
              {nameOf(facet.module)}
            </button>
          </div>
        ) : (
          <p className="ps-hint">Pick a facet to see where it comes from.</p>
        )}
      </div>
    </div>
  );
}

/* ---------- Artifacts ---------- */

function ArtifactsPage({ project }: { project: Project }) {
  const [picked, setPicked] = useState<string | null>(null);
  const artifact = project.artifacts.find((one) => one.module === picked) ?? project.artifacts[0];
  return (
    <div className="ps-split">
      <div className="ps-list">
        {project.artifacts.map((one) => (
          <button key={one.module} className={`ps-item${one.module === artifact?.module ? ' is-on' : ''}`} onClick={() => setPicked(one.module)}>
            {LIB_ICON}
            <span className="ps-ellipsis">{one.name}</span>
            <small className={one.built ? 'ps-ok' : undefined}>{one.built ? 'built' : '—'}</small>
          </button>
        ))}
        {!project.artifacts.length && <p className="ps-hint ps-pad">No module builds a jar or a war.</p>}
      </div>
      <div className="ps-detail">
        {artifact && (
          <div className="ps-grid">
            <label>Name:</label>
            <span>{artifact.name}</span>
            <label>Output:</label>
            <span className="ps-path">{artifact.path}</span>
            <label>State:</label>
            <span>
              {artifact.built
                ? `Built ${artifact.builtAt ? new Date(artifact.builtAt).toLocaleString() : ''} · ${artifact.size ? `${(artifact.size / 1024 / 1024).toFixed(1)} MB` : ''}`
                : 'Not built yet — run package from the Build tool window.'}
            </span>
            {artifact.built && (
              <>
                <span />
                <button className="ghost-btn ps-left" onClick={() => window.api.files.reveal(artifact.path)}>
                  Reveal in Finder
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------- SDKs ---------- */

function SdksPage({ sdks, reload, project, config, change }: { sdks: Sdk[]; reload(): void; project: Project; config: ProjectConfig; change(patch: Draft): void }) {
  const [picked, setPicked] = useState<string | null>(config.sdk);
  const [problem, setProblem] = useState<string | null>(null);
  const sdk = sdks.find((one) => one.home === picked) ?? sdks[0];
  const asked = [...new Set(project.modules.map((m) => m.javaVersion).filter(Boolean))] as string[];
  const add = async () => {
    const choice = await window.api.project.pick('/Library/Java/JavaVirtualMachines');
    if (!choice) return;
    // A macOS bundle is picked by its folder; the home is inside it.
    const home = /\.jdk$/.test(choice.path) ? `${choice.path}/Contents/Home` : choice.path;
    const answer = await window.api.project.addSdk(home);
    if (!answer.ok) setProblem(answer.error ?? 'That is not a JDK.');
    else {
      setProblem(null);
      setPicked(home);
      reload();
    }
  };
  return (
    <div className="ps-split">
      <div className="ps-list">
        <div className="ps-list-tools">
          <button className="ghost-btn tiny" onClick={() => void add()} title="Add a JDK from a folder">
            + Add JDK…
          </button>
        </div>
        {sdks.map((one) => (
          <button key={one.home} className={`ps-item${one.home === sdk?.home ? ' is-on' : ''}`} onClick={() => setPicked(one.home)} title={one.home}>
            {FOLDER_ICON('#c9a24a')}
            <span className="ps-ellipsis">{one.name}</span>
            {config.sdk === one.home && <small>project</small>}
          </button>
        ))}
      </div>
      <div className="ps-detail">
        {sdk ? (
          <div className="ps-grid">
            <label>Name:</label>
            <span>{sdk.name}</span>
            <label>Version:</label>
            <span>
              {sdk.version ?? '—'}
              {sdk.vendor ? <span className="ps-hint"> · {sdk.vendor}</span> : null}
            </span>
            <label>JDK home path:</label>
            <span className="ps-path">{sdk.home}</span>
            <label>Found:</label>
            <span>{sdk.added ? 'Added here' : 'On its own (java_home, SDKMAN, mise or JAVA_HOME)'}</span>
            <span />
            <div className="ps-row">
              <button className="ghost-btn" disabled={config.sdk === sdk.home} onClick={() => change({ sdk: sdk.home })}>
                {config.sdk === sdk.home ? 'The project SDK' : 'Use as project SDK'}
              </button>
              {sdk.added && (
                <button className="ghost-btn" onClick={() => void window.api.project.removeSdk(sdk.home).then(reload)}>
                  Remove
                </button>
              )}
            </div>
          </div>
        ) : (
          <p className="ps-hint">No JDK found on this machine. Add one with + Add JDK….</p>
        )}
        {asked.length > 0 && (
          <p className="ps-hint">
            The build asks for Java {asked.join(', ')}:{' '}
            {asked
              .map((version) => {
                const match = sdks.find((one) => major(one.version) === Number(version));
                return `${version} → ${match ? match.name : 'no JDK of that version here'}`;
              })
              .join(' · ')}
          </p>
        )}
        {problem && <p className="ps-problem">{problem}</p>}
      </div>
    </div>
  );
}

function GlobalLibrariesPage() {
  return (
    <div className="ps-page">
      <h3>Global Libraries</h3>
      <p className="ps-hint">None. Every library comes from the modules' pom.xml files, through Maven — see Libraries. A jar shared by every project, outside any build, is not something a Maven project needs.</p>
    </div>
  );
}

/* ---------- Problems ---------- */

interface Problem {
  kind: 'error' | 'warning';
  text: string;
  where?: { section: StructureSection; module?: string };
}

function problemsOf(project: Project, sdks: Sdk[]): Problem[] {
  const out: Problem[] = [];
  for (const one of project.missing) out.push({ kind: 'error', text: `Module "${one.name}" listed in ${one.from === '.' ? 'the project pom' : one.from} has no pom.xml at ${one.dir}`, where: { section: 'modules', module: one.from } });
  const asked = [...new Set(project.modules.map((m) => m.javaVersion).filter(Boolean))] as string[];
  for (const version of asked) {
    if (sdks.length && !sdks.some((one) => major(one.version) === Number(version))) {
      const users = project.modules.filter((m) => m.javaVersion === version).map((m) => m.name);
      out.push({ kind: 'error', text: `Java ${version} is asked for by ${users.slice(0, 4).join(', ')}${users.length > 4 ? ` and ${users.length - 4} more` : ''}, and no JDK ${version} is on this machine`, where: { section: 'sdks' } });
    }
  }
  const by = new Map<string, ProjectLibrary[]>();
  for (const lib of project.libraries) by.set(`${lib.groupId}:${lib.artifactId}`, [...(by.get(`${lib.groupId}:${lib.artifactId}`) ?? []), lib]);
  for (let [key, list] of by) { // eslint-disable-line prefer-const
    // A version a parent or a BOM decides is not a second version; only ones written down can disagree.
    const written = list.filter((lib) => lib.version);
    if (new Set(written.map((lib) => lib.version)).size < 2) continue;
    list = written;
    out.push({ kind: 'warning', text: `${key} is used in ${list.length} versions: ${list.map((lib) => `${lib.version ?? '?'} (${lib.modules.length} module${lib.modules.length === 1 ? '' : 's'})`).join(', ')}`, where: { section: 'libraries' } });
  }
  const unknown = project.libraries.filter((lib) => (!lib.version && !lib.managedBy) || (lib.version && /\$\{/.test(lib.version)));
  if (unknown.length) out.push({ kind: 'warning', text: `${unknown.length} librar${unknown.length === 1 ? 'y has' : 'ies have'} a version this cannot work out (a BOM import, or a property defined elsewhere): ${unknown.slice(0, 3).map((lib) => lib.artifactId).join(', ')}${unknown.length > 3 ? '…' : ''}`, where: { section: 'libraries' } });
  const absent = project.libraries.filter((lib) => lib.files && !lib.files.classes.exists);
  if (absent.length) out.push({ kind: 'warning', text: `${absent.length} librar${absent.length === 1 ? 'y is' : 'ies are'} not in the local Maven repository yet — a build downloads them`, where: { section: 'libraries' } });
  const names = new Map<string, number>();
  for (const m of project.modules) names.set(m.name, (names.get(m.name) ?? 0) + 1);
  for (const [name, n] of names) if (n > 1) out.push({ kind: 'error', text: `${n} modules are called ${name}`, where: { section: 'modules' } });
  return out;
}

function ProblemsPage({ problems, go, pickModule }: { problems: Problem[]; go(section: StructureSection): void; pickModule(relative: string): void }) {
  return (
    <div className="ps-page">
      <h3>Problems</h3>
      {problems.length === 0 ? (
        <p className="ps-hint">No problems found in the project's structure.</p>
      ) : (
        <div className="ps-problems">
          {problems.map((one, index) => (
            <button
              key={index}
              className={`ps-problem-row is-${one.kind}`}
              onClick={() => {
                if (!one.where) return;
                if (one.where.module) pickModule(one.where.module);
                else go(one.where.section);
              }}
            >
              <span className="ps-problem-dot" />
              <span>{one.text}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/* ---------- The window ---------- */

const NAV: Array<{ title?: string; items: Array<[StructureSection, string]> }> = [
  { title: 'Project Settings', items: [['project', 'Project'], ['modules', 'Modules'], ['libraries', 'Libraries'], ['facets', 'Facets'], ['artifacts', 'Artifacts']] },
  { title: 'Platform Settings', items: [['sdks', 'SDKs'], ['global', 'Global Libraries']] },
  { items: [['problems', 'Problems']] },
];

function isEmptyDraft(draft: Draft) {
  return !Object.values(draft).some((value) => (value && typeof value === 'object' ? Object.keys(value).length > 0 : value !== undefined));
}

export function ProjectStructureDialog() {
  const open = useProjectStructure((s) => s.open);
  const saved = useProjectStructure((s) => (open ? s.byRoot[open.root] : undefined));
  // null while the build is being read: "no pom.xml" is said only once it is known.
  const [project, setProject] = useState<Project | null>(null);
  const [draft, setDraft] = useState<Draft>({});
  const [history, setHistory] = useState<{ list: StructureSection[]; at: number }>({ list: [], at: -1 });
  const [pickedModule, setPickedModule] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const { sdks, reload } = useSdks();
  const section = open?.section ?? 'project';

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setProject(null);
    setDraft({});
    setPickedModule(null);
    setHistory({ list: [open.section], at: 0 });
    void window.api.project.modules(open.root).then((answer) => {
      if (!alive) return;
      setProject({ modules: [...(answer.modules ?? [])].sort((a, b) => a.name.localeCompare(b.name)), missing: answer.missing ?? [], libraries: answer.libraries ?? [], facets: answer.facets ?? [], artifacts: answer.artifacts ?? [] });
    });
    return () => {
      alive = false;
    };
  }, [open?.root]); // eslint-disable-line react-hooks/exhaustive-deps

  const close = () => useProjectStructure.setState({ open: null });
  const apply = async () => {
    if (!open || isEmptyDraft(draft)) return true;
    setSaving(true);
    const answer = await setProjectConfig(open.root, draft as Partial<ProjectConfig>);
    setSaving(false);
    if (answer.ok) setDraft({});
    return answer.ok;
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  if (!open) return null;
  const config = merged(saved, draft);
  const go = (next: StructureSection) => {
    useProjectStructure.setState({ open: { ...open, section: next } });
    setHistory((prev) => ({ list: [...prev.list.slice(0, prev.at + 1), next], at: prev.at + 1 }));
  };
  const step = (by: -1 | 1) => {
    const at = history.at + by;
    if (at < 0 || at >= history.list.length) return;
    setHistory({ ...history, at });
    useProjectStructure.setState({ open: { ...open, section: history.list[at] } });
  };
  const pickModule = (relative: string) => {
    setPickedModule(relative);
    if (section !== 'modules') go('modules');
  };
  const change = (patch: Draft) => setDraft((prev) => ({ ...prev, ...patch }));
  const changeIn = (key: MapKey, entries: Record<string, string | null>) => setDraft((prev) => ({ ...prev, [key]: { ...(prev[key] ?? {}), ...entries } }));
  const problems = project ? problemsOf(project, sdks) : [];
  const props: PageProps | null = project ? { root: open.root, project, config, sdks, change, changeIn } : null;
  const dirty = !isEmptyDraft(draft);

  return (
    <div className="modal-backdrop" onMouseDown={close}>
      <div className="modal ps-modal" onMouseDown={(event) => event.stopPropagation()}>
        <header className="ps-titlebar">
          <span>Project Structure</span>
          <span className="ps-hint">{config.name ?? open.root.split('/').pop()}</span>
        </header>
        <div className="ps-body">
          <nav className="ps-nav">
            <div className="ps-nav-arrows">
              <button disabled={history.at <= 0} onClick={() => step(-1)} title="Back" aria-label="Back">
                ←
              </button>
              <button disabled={history.at >= history.list.length - 1} onClick={() => step(1)} title="Forward" aria-label="Forward">
                →
              </button>
            </div>
            {NAV.map((group, index) => (
              <div key={index} className={group.title ? undefined : 'ps-nav-last'}>
                {group.title && <div className="ps-nav-title">{group.title}</div>}
                {group.items.map(([id, label]) => (
                  <button key={id} className={section === id ? 'is-on' : ''} onClick={() => go(id)}>
                    {label}
                    {id === 'problems' && problems.length > 0 && <span className={`ps-badge${problems.some((one) => one.kind === 'error') ? ' is-error' : ''}`}>{problems.length}</span>}
                  </button>
                ))}
              </div>
            ))}
          </nav>
          <div className="ps-content">
            {!props ? (
              <div className="ps-page ps-hint">Reading the build…</div>
            ) : section === 'project' ? (
              <ProjectPage {...props} go={go} />
            ) : section === 'modules' ? (
              <ModulesPage {...props} picked={pickedModule} pick={setPickedModule} />
            ) : section === 'libraries' ? (
              <LibrariesPage project={props.project} pickModule={pickModule} />
            ) : section === 'facets' ? (
              <FacetsPage project={props.project} pickModule={pickModule} />
            ) : section === 'artifacts' ? (
              <ArtifactsPage project={props.project} />
            ) : section === 'sdks' ? (
              <SdksPage sdks={sdks} reload={reload} project={props.project} config={config} change={change} />
            ) : section === 'global' ? (
              <GlobalLibrariesPage />
            ) : (
              <ProblemsPage problems={problems} go={go} pickModule={pickModule} />
            )}
          </div>
        </div>
        <footer className="ps-foot">
          <button className="ps-help" title="Kept on this machine. Applied to runs, the debugger and search; the pom.xml files are never changed." aria-label="Help">
            ?
          </button>
          {dirty && <span className="ps-hint">Changes not applied yet</span>}
          <span style={{ flex: 1 }} />
          <button className="ghost-btn" onClick={close}>
            Cancel
          </button>
          <button className="ghost-btn" disabled={!dirty || saving} onClick={() => void apply()}>
            Apply
          </button>
          <button className="primary-btn" disabled={saving} onClick={() => void apply().then((ok) => ok && close())}>
            OK
          </button>
        </footer>
      </div>
    </div>
  );
}
