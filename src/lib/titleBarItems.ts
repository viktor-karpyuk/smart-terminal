/** What the title bar can show, in the order it shows them. */
export const TITLE_BAR_ITEMS: Array<[keyof import('../state/types').TitleBarItems, string, string]> = [
  ['search', 'Search', 'files, commands, lines and symbols (⌘P)'],
  ['week', 'Week', "the account's weekly usage"],
  ['sessions', 'Sessions', 'Claude sessions running, and their memory'],
  ['mem', 'Memory', 'memory used'],
  ['swap', 'Swap', 'swap used'],
  ['disk', 'Disk', 'disk free'],
  ['load', 'Load', 'load per core'],
  ['today', 'Today', 'what housekeeping freed and what was used today'],
  ['cpuGraph', 'CPU graph', "the sessions' CPU over time"],
  ['cpu', 'CPU', 'cores the sessions use'],
  ['ram', 'RAM', 'memory the sessions use'],
];

