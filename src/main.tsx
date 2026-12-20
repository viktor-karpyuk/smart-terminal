import { PanelBoundary } from './components/PanelBoundary';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App, handleMenuAction } from './App';
import { useStore } from './state/store';
import { getTerminal } from './terminals/registry';
import './styles.css';

if (import.meta.env.DEV) {
  // Handy for poking at state from the devtools console. The WebGL renderer draws
  // to a canvas, so reading a terminal means going through xterm's buffer API.
  const debug = window as unknown as {
    store: typeof useStore;
    menuAction: typeof handleMenuAction;
    readTerminal(id: string): string;
    terminal: typeof getTerminal;
    terminalStats(id: string): { lines: number; cols: number; rows: number } | null;
  };
  debug.store = useStore;
  debug.menuAction = handleMenuAction;
  debug.terminal = getTerminal;
  debug.terminalStats = (id: string) => {
    const handle = getTerminal(id);
    if (!handle) return null;
    const buffer = handle.term.buffer.active;
    return { lines: buffer.length, cols: handle.term.cols, rows: handle.term.rows };
  };
  debug.readTerminal = (id: string) => {
    const term = getTerminal(id)?.term;
    if (!term) return '';
    const buffer = term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buffer.length; i += 1) {
      lines.push(buffer.getLine(i)?.translateToString(true) ?? '');
    }
    return lines.join('\n');
  };
}

/*
 * Animations stop when nobody can see them. A spinner or a busy pulse keeps
 * the compositor producing a frame every vsync for as long as it runs, and a
 * workbench with a dozen sessions working has a dozen of them — in a window
 * that is minimized or behind another app as much as in front. Hidden, every
 * animation pauses; out of focus, the busy pulses do (the dots keep their
 * colour, so what is working still shows).
 */
function followWindowState() {
  const root = document.documentElement;
  const update = () => {
    root.classList.toggle('is-window-hidden', document.visibilityState === 'hidden');
    root.classList.toggle('is-window-blurred', !document.hasFocus());
  };
  document.addEventListener('visibilitychange', update);
  window.addEventListener('focus', update);
  window.addEventListener('blur', update);
  update();
}
followWindowState();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <PanelBoundary name="This window">
      <App />
    </PanelBoundary>
  </StrictMode>,
);
