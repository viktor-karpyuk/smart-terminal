'use strict';

/**
 * What a window of another computer adds to the app's page, from its preload:
 *
 * - the strip that says which computer it is and whether it is connected, and
 *   that opens the list of sessions that computer's own windows have, to bring
 *   them here (they go on running there, as tabs of this window);
 * - a folder picker that walks that computer's folders, in place of the native
 *   one, which would open on a screen nobody is looking at.
 *
 * Plain DOM, styled with the page's own colours, so the page itself is the
 * app's and needs no change for any of it.
 */

const css = `
.strm-strip { position: fixed; left: 50%; bottom: 30px; transform: translateX(-50%); z-index: 2147483646; display: flex; align-items: center; gap: 8px;
  font: 500 11px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; letter-spacing: .02em; padding: 5px 6px 5px 10px; border-radius: 999px;
  background: rgba(76,141,255,.16); color: #9fc2ff; border: 1px solid rgba(76,141,255,.35); backdrop-filter: blur(6px); }
.strm-strip.off { background: rgba(255,170,60,.16); color: #ffc884; border-color: rgba(255,170,60,.4); }
.strm-strip button { font: inherit; color: inherit; background: rgba(255,255,255,.06); border: 1px solid rgba(255,255,255,.12); border-radius: 999px; padding: 3px 8px; cursor: pointer; }
.strm-strip button:hover { background: rgba(255,255,255,.12); }
.strm-pop { position: fixed; left: 50%; bottom: 62px; transform: translateX(-50%); z-index: 2147483646; width: min(520px, calc(100vw - 40px)); max-height: min(60vh, 520px);
  display: grid; grid-template-rows: auto 1fr auto; background: var(--bg-panel, #1b1d24); color: var(--text, #e6e6e6); border: 1px solid var(--border, #333);
  border-radius: 12px; box-shadow: 0 18px 50px rgba(0,0,0,.45); font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; overflow: hidden; }
.strm-pop header { padding: 12px 14px 8px; display: grid; gap: 2px; }
.strm-pop header b { font-weight: 600; }
.strm-pop header span { font-size: 11.5px; color: var(--text-dim, #9aa); }
.strm-pop .list { overflow: auto; padding: 0 6px; }
.strm-pop label { display: flex; align-items: center; gap: 10px; padding: 7px 8px; border-radius: 7px; cursor: pointer; }
.strm-pop label:hover { background: var(--bg-elevated, rgba(255,255,255,.05)); }
.strm-pop label { justify-content: flex-start; width: auto; margin: 0; }
.strm-pop input[type=checkbox], .strm-picker input[type=checkbox] { appearance: auto; width: 15px; height: 15px; min-width: 0; flex: none; margin: 0; padding: 0; accent-color: var(--accent, #4c8dff); }
.strm-pop label .t { display: grid; min-width: 0; flex: 1; text-align: left; }
.strm-pop label .t b { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.strm-pop label .t small { color: var(--text-dim, #9aa); font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.strm-pop .kind { font-size: 10.5px; padding: 1px 6px; border-radius: 99px; border: 1px solid var(--border, #333); color: var(--text-dim, #9aa); margin-left: auto; flex: none; }
.strm-pop footer { display: flex; align-items: center; gap: 8px; padding: 10px 14px; border-top: 1px solid var(--border, #333); }
.strm-pop footer .note { font-size: 11.5px; color: var(--text-faint, #778); flex: 1; }
.strm-btn { font: inherit; font-size: 12px; color: var(--text, #eee); border: 1px solid var(--border, #333); border-radius: 7px; padding: 6px 12px; background: var(--bg-elevated, #23252d); cursor: pointer; white-space: nowrap; }
.strm-btn:hover:not([disabled]) { border-color: var(--accent, #4c8dff); }
.strm-btn.primary { background: var(--accent, #4c8dff); border-color: var(--accent, #4c8dff); color: var(--on-accent, #fff); font-weight: 600; }
.strm-btn[disabled] { opacity: .5; cursor: default; }
.strm-empty { padding: 14px 10px 18px; color: var(--text-dim, #9aa); font-size: 12.5px; }
.strm-veil { position: fixed; inset: 0; z-index: 2147483647; background: rgba(0,0,0,.42); display: grid; place-items: center; }
.strm-picker { width: min(620px, calc(100vw - 48px)); height: min(560px, calc(100vh - 80px)); display: grid; grid-template-rows: auto auto 1fr auto;
  background: var(--bg-panel, #1b1d24); color: var(--text, #e6e6e6); border: 1px solid var(--border, #333); border-radius: 12px; box-shadow: 0 24px 70px rgba(0,0,0,.5);
  font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; overflow: hidden; }
.strm-picker header { padding: 14px 16px 6px; display: grid; gap: 2px; }
.strm-picker header b { font-weight: 600; }
.strm-picker header span { font-size: 11.5px; color: var(--text-dim, #9aa); }
.strm-picker .where { display: flex; gap: 6px; padding: 6px 16px 10px; }
.strm-picker .where input { flex: 1; font: 12px ui-monospace, Menlo, monospace; color: var(--text, #eee); background: var(--bg-input, #15171d); border: 1px solid var(--border, #333); border-radius: 7px; padding: 6px 9px; min-width: 0; }
.strm-picker .where input:focus { outline: none; border-color: var(--accent, #4c8dff); }
.strm-picker .rows { overflow: auto; border-top: 1px solid var(--border, #333); border-bottom: 1px solid var(--border, #333); padding: 4px 6px; }
.strm-picker .row { display: flex; align-items: center; gap: 9px; padding: 5px 10px; border-radius: 6px; cursor: default; user-select: none; }
.strm-picker .row:hover { background: var(--bg-elevated, rgba(255,255,255,.05)); }
.strm-picker .row.on { background: color-mix(in srgb, var(--accent, #4c8dff) 22%, transparent); }
.strm-picker .row .n { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.strm-picker .row.file .n { color: var(--text-dim, #9aa); }
.strm-picker .row svg { flex: none; color: var(--text-dim, #9aa); }
.strm-picker .msg { padding: 14px 10px; color: var(--text-dim, #9aa); font-size: 12.5px; }
.strm-picker footer { display: flex; align-items: center; gap: 8px; padding: 10px 16px; }
.strm-picker footer label { display: flex; align-items: center; gap: 6px; white-space: nowrap; width: auto; margin: 0; font-size: 12px; color: var(--text-dim, #9aa); cursor: pointer; }
`;

const FOLDER = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.6l2 2.2h7.4A2.5 2.5 0 0 1 21 9.7v7.8A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5z"/></svg>';
const FILE = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
const BUILD_FILES = /^(pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?)$/;

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const sep = (p) => (p.includes('\\') && !p.includes('/') ? '\\' : '/');
const parentOf = (p) => {
  const s = sep(p);
  const trimmed = p.length > 1 ? p.replace(/[\\/]+$/, '') : p;
  const at = trimmed.lastIndexOf(s);
  if (at <= 0) return s === '/' ? '/' : trimmed.slice(0, 3);
  const up = trimmed.slice(0, at);
  // A drive's root keeps its backslash: "C:" alone is that drive's current folder, not its root.
  return /^[A-Za-z]:$/.test(up) ? `${up}\\` : up;
};

/**
 * @param label   the other computer's name
 * @param invoke  (channel, ...args) => Promise — answered over there
 * @param onState (handler) => void — 'remote-machine:state' from this app
 */
function install({ label, invoke, onState }) {
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  // ── the strip, and the sessions of that computer's own windows ──
  const strip = document.createElement('div');
  strip.className = 'strm-strip';
  strip.setAttribute('role', 'status');
  const name = document.createElement('span');
  const take = document.createElement('button');
  take.textContent = 'Sessions there…';
  take.title = `Bring here sessions ${label}'s own windows have open. They go on running there.`;
  strip.append(name, take);
  let pop = null;
  const showState = (connected, reason) => {
    name.textContent = connected ? `● ${label}` : `○ ${label} — reconnecting…`;
    strip.title = connected ? `This window is ${label}: everything in it runs there.` : String(reason || '');
    strip.classList.toggle('off', !connected);
    take.style.display = connected ? '' : 'none';
    if (!connected) closePop();
  };
  const closePop = () => {
    pop?.remove();
    pop = null;
  };
  take.addEventListener('click', async () => {
    if (pop) return closePop();
    pop = document.createElement('div');
    pop.className = 'strm-pop';
    pop.innerHTML = `<header><b>Sessions in ${esc(label)}'s own windows</b><span>Bring them here as tabs. They go on running there; give one back from its tab's menu.</span></header><div class="list"><div class="strm-empty">Asking…</div></div><footer><span class="note"></span><button class="strm-btn" data-x>Close</button><button class="strm-btn primary" data-take disabled>Bring here</button></footer>`;
    document.body.appendChild(pop);
    const list = pop.querySelector('.list');
    const go = pop.querySelector('[data-take]');
    pop.querySelector('[data-x]').addEventListener('click', closePop);
    let sessions = [];
    try {
      sessions = await invoke('window:sessions-elsewhere');
    } catch (error) {
      list.innerHTML = `<div class="strm-empty">${esc(error.message)}</div>`;
      return;
    }
    if (!pop) return;
    if (!sessions.length) {
      list.innerHTML = `<div class="strm-empty">${esc(label)}'s own windows have no sessions open right now.</div>`;
      return;
    }
    list.innerHTML = sessions.map((s) => `<label><input type="checkbox" value="${esc(s.id)}"><span class="t"><b>${esc(s.title || (s.kind === 'claude' ? 'Claude' : 'Shell'))}</b><small>${esc(s.cwd)}</small></span><span class="kind">${esc(s.kind === 'claude' ? 'Claude' : 'shell')}</span></label>`).join('');
    const picked = () => [...list.querySelectorAll('input:checked')].map((i) => i.value);
    list.addEventListener('change', () => { go.disabled = !picked().length; });
    go.addEventListener('click', async () => {
      go.disabled = true;
      go.textContent = 'Bringing…';
      try {
        const answer = await invoke('window:take-sessions', { sessionIds: picked() });
        if (answer && answer.ok === false) throw new Error(answer.error || 'They could not be brought.');
        closePop();
      } catch (error) {
        pop.querySelector('.note').textContent = error.message;
        go.textContent = 'Bring here';
        go.disabled = false;
      }
    });
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && pop) closePop(); });
  showState(true);
  document.body.appendChild(strip);
  onState((state) => showState(Boolean(state?.connected), state?.reason));
}

/**
 * Pick a folder (or, for a project, its build file) on the other computer.
 * Resolves with the path, or null when the person cancels.
 */
function pick({ label, invoke, startIn, title = 'Choose a folder', files = false }) {
  return new Promise((resolve) => {
    const veil = document.createElement('div');
    veil.className = 'strm-veil';
    veil.innerHTML = `<div class="strm-picker" role="dialog" aria-label="${esc(title)}"><header><b>${esc(title)}</b><span>On ${esc(label)}</span></header>`
      + '<div class="where"><button class="strm-btn" data-up title="The folder above">↑</button><input data-path spellcheck="false"><button class="strm-btn" data-go>Go</button></div>'
      + '<div class="rows"><div class="msg">Reading…</div></div>'
      + `<footer><label><input type="checkbox" data-hidden> Hidden files</label><span style="flex:1"></span><button class="strm-btn" data-cancel>Cancel</button><button class="strm-btn primary" data-choose>${files ? 'Open' : 'Choose'}</button></footer></div>`;
    document.body.appendChild(veil);
    const box = veil.querySelector('.strm-picker');
    const rows = box.querySelector('.rows');
    const input = box.querySelector('[data-path]');
    const hidden = box.querySelector('[data-hidden]');
    const choose = box.querySelector('[data-choose]');
    let here = '';
    let selected = null;
    let entries = [];
    const done = (value) => {
      veil.remove();
      document.removeEventListener('keydown', keys, true);
      resolve(value);
    };
    const draw = () => {
      const shown = entries.filter((e) => (hidden.checked || !e.name.startsWith('.')) && (e.isDirectory || (files && BUILD_FILES.test(e.name))));
      shown.sort((a, b) => (a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1));
      rows.innerHTML = shown.length
        ? shown.map((e) => `<div class="row${e.isDirectory ? '' : ' file'}${selected === e.path ? ' on' : ''}" data-p="${esc(e.path)}" data-d="${e.isDirectory ? 1 : 0}">${e.isDirectory ? FOLDER : FILE}<span class="n">${esc(e.name)}</span></div>`).join('')
        : '<div class="msg">No folders in here.</div>';
      choose.textContent = selected && !selected.endsWith('/') && entries.find((e) => e.path === selected && !e.isDirectory) ? 'Open' : files ? 'Open' : 'Choose';
    };
    const go = async (dir) => {
      rows.innerHTML = '<div class="msg">Reading…</div>';
      try {
        const answer = await invoke('files:list', dir);
        if (!answer?.ok) throw new Error(answer?.error || 'That folder cannot be read.');
        here = dir;
        input.value = dir;
        selected = null;
        entries = answer.entries || [];
        draw();
      } catch (error) {
        rows.innerHTML = `<div class="msg">${esc(error.message)}</div>`;
      }
    };
    rows.addEventListener('click', (e) => {
      const row = e.target.closest('.row');
      if (!row) return;
      selected = row.dataset.p;
      draw();
    });
    rows.addEventListener('dblclick', (e) => {
      const row = e.target.closest('.row');
      if (!row) return;
      if (row.dataset.d === '1') go(row.dataset.p);
      else done({ path: row.dataset.p, directory: false });
    });
    box.querySelector('[data-up]').addEventListener('click', () => here && go(parentOf(here)));
    box.querySelector('[data-go]').addEventListener('click', () => input.value.trim() && go(input.value.trim()));
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (input.value.trim()) go(input.value.trim()); } });
    hidden.addEventListener('change', draw);
    box.querySelector('[data-cancel]').addEventListener('click', () => done(null));
    choose.addEventListener('click', () => {
      const file = selected && entries.find((e) => e.path === selected && !e.isDirectory);
      if (file) return done({ path: file.path, directory: false });
      done({ path: selected || here, directory: true });
    });
    veil.addEventListener('mousedown', (e) => { if (e.target === veil) done(null); });
    const keys = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } };
    document.addEventListener('keydown', keys, true);
    (async () => {
      let start = typeof startIn === 'string' && startIn ? startIn : '';
      if (!start) {
        try { start = await invoke('system:homedir'); } catch { start = '/'; }
      }
      go(start);
    })();
  });
}

module.exports = { install, pick, parentOf };
