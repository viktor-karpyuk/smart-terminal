import { create } from 'zustand';
import type { FolderMark, ProjectConfig } from '../global';

/*
 * Project Structure on the renderer's side: each folder's configuration, read
 * once and kept, and the window that edits it, opened from anywhere (⌘;).
 */

export type StructureSection = 'project' | 'modules' | 'libraries' | 'facets' | 'artifacts' | 'sdks' | 'global' | 'problems';

interface State {
  byRoot: Record<string, ProjectConfig>;
  open: { root: string; section: StructureSection } | null;
}

export const useProjectStructure = create<State>(() => ({ byRoot: {}, open: null }));

const loading = new Set<string>();
export function loadProjectConfig(root: string) {
  if (!root || loading.has(root) || useProjectStructure.getState().byRoot[root]) return;
  loading.add(root);
  void window.api.project.get(root).then((answer) => {
    loading.delete(root);
    if (answer.ok) useProjectStructure.setState((s) => ({ byRoot: { ...s.byRoot, [root]: answer.config } }));
  });
}

export async function setProjectConfig(root: string, patch: Partial<ProjectConfig>) {
  const answer = await window.api.project.set(root, patch);
  if (answer.ok) useProjectStructure.setState((s) => ({ byRoot: { ...s.byRoot, [root]: answer.config } }));
  return answer;
}

export function markFolder(root: string, path: string, mark: FolderMark | null) {
  const relative = path === root ? '.' : path.slice(root.length + 1);
  return setProjectConfig(root, { marks: { [relative]: mark } as unknown as Record<string, FolderMark> });
}

/** The mark of a folder under `root`, if one was set. */
export function useFolderMark(root: string, path: string): FolderMark | null {
  const config = useProjectStructure((s) => s.byRoot[root]);
  if (root && !config) loadProjectConfig(root);
  if (!config || !path.startsWith(`${root}/`)) return null;
  return config.marks[path.slice(root.length + 1)] ?? null;
}

/** Folders excluded under `root`, as globs a search leaves out. */
export function excludedGlobs(root: string): string[] {
  const config = useProjectStructure.getState().byRoot[root];
  if (!config) return [];
  const folders = Object.entries(config.marks)
    .filter(([, mark]) => mark === 'excluded')
    .map(([relative]) => `${relative}/**`);
  // A module's "Exclude files": its name patterns, anywhere under it.
  const files = Object.entries(config.excludeFiles ?? {}).flatMap(([module, patterns]) =>
    patterns
      .split(';')
      .map((one) => one.trim())
      .filter(Boolean)
      .map((pattern) => (module === '.' ? `**/${pattern}` : `${module}/**/${pattern}`)),
  );
  return [...folders, ...files];
}

export function openProjectStructure(root: string, section: StructureSection = 'project') {
  loadProjectConfig(root);
  useProjectStructure.setState({ open: { root, section } });
}

export const MARK_LABEL: Record<FolderMark, string> = {
  sources: 'Sources Root',
  tests: 'Test Sources Root',
  resources: 'Resources Root',
  'test-resources': 'Test Resources Root',
  excluded: 'Excluded',
};
export const MARK_COLOR: Record<FolderMark, string> = {
  sources: '#6aa1f0',
  tests: '#5fb865',
  resources: '#c9a24a',
  'test-resources': '#7fbf6a',
  excluded: '#d0884f',
};

/**
 * Open as Project: a section on the build file's folder, in the language's
 * Project view, which imports what the build lists — the pom's ../ modules too.
 * Opening the folder itself, as before, is the other way in.
 */
export async function openAsProject(buildFile: string, leafId?: string) {
  const { useStore } = await import('../state/store');
  const store = useStore.getState();
  const root = buildFile.slice(0, buildFile.lastIndexOf('/'));
  const views = store.extensions.workbench?.views ?? [];
  const project = views.find((view) => view.id === 'project') ?? views[0];
  const id = store.openFilePanel({ leafId, side: 'center', root });
  if (id) store.patchPanel(id, { projectFile: buildFile, explorerView: project?.id ?? 'files', sideView: 'explorer', treeHidden: false });
  void window.api.project.remember(buildFile, root.split('/').pop() ?? null);
  return id;
}

/** The same, into a panel that is already there (one still choosing its folder). */
export async function openProjectInPanel(panelId: string, buildFile: string) {
  const { useStore } = await import('../state/store');
  const store = useStore.getState();
  const root = buildFile.slice(0, buildFile.lastIndexOf('/'));
  const views = store.extensions.workbench?.views ?? [];
  const project = views.find((view) => view.id === 'project') ?? views[0];
  store.setPanelRoot(panelId, root);
  store.patchPanel(panelId, { projectFile: buildFile, explorerView: project?.id ?? 'files', sideView: 'explorer', treeHidden: false });
  void window.api.project.remember(buildFile, root.split('/').pop() ?? null);
}

/**
 * Open Project…: a folder or its build file picked. A pom.xml or build.gradle opens as that
 * project; a folder with a build file as its project, without one as a folder.
 */
export async function pickAndOpenProject(panelId: string | null, homedir: string) {
  const choice = await window.api.project.pick(homedir);
  if (!choice) return null;
  if (!choice.directory) {
    const name = choice.path.split(/[\\/]/).pop() ?? '';
    if (!isBuildFile(name)) return `${name} is not a build file: pick a pom.xml, a build.gradle or a folder.`;
    if (panelId) await openProjectInPanel(panelId, choice.path);
    else await openAsProject(choice.path);
    return null;
  }
  const picked = choice.path;
  const { file } = await window.api.project.buildFileIn(picked);
  const { useStore } = await import('../state/store');
  if (file) {
    if (panelId) await openProjectInPanel(panelId, file);
    else await openAsProject(file);
  } else if (panelId) useStore.getState().setPanelRoot(panelId, picked);
  else useStore.getState().openFilePanel({ root: picked });
  return file ? null : 'No pom.xml or Gradle build there: opened as a folder.';
}

export function isBuildFile(name: string) {
  return /^(pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?)$/.test(name);
}
