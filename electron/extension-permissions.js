'use strict';

/**
 * What an extension from outside the app may be allowed to do.
 *
 * The extensions that ship with the app can call anything the host offers; they
 * were written with it. One downloaded from somebody's repository gets only what
 * its manifest asks for, and the person installing it reads that list first.
 * The list is short and in plain words on purpose: a permission nobody can
 * explain in a sentence is one nobody can decide about.
 *
 * The renderer keeps the same list (src/lib/extensionHost.ts) and a test holds
 * the two together.
 */
const PERMISSIONS = {
  'git.read': 'Read the repository open in its panel: history, branches, changes',
  'git.write': 'Change that repository: commit, push, pull, switch and delete branches',
  'kube.read': 'Read your Kubernetes clusters: resources, logs, events',
  'kube.write': 'Change your clusters: delete, scale, restart, apply, forward ports',
  'helm.read': 'Read Helm releases and their values',
  'helm.write': 'Roll back or uninstall Helm releases',
  build: 'Read Maven and Gradle projects',
  spring: 'Run and stop Spring Boot applications',
  review: 'Use the Code Reviewer: pull requests, findings, comments, merges',
  teams: "Change the Teams connection's settings",
  deliver: 'Send messages to people in Teams, in its own name',
  'jenkins.read': 'Read your Jenkins servers: jobs, builds, logs, queue and agents',
  'jenkins.write': 'Change what Jenkins does: run and stop builds, and the servers this app knows',
  'timelogbook.read': 'Read Timelogbook as you: your tasks, hours and projects, through the API key you gave this app',
  'timelogbook.write': 'Change the Timelogbook connection, and run tools that change things in Timelogbook (each one asks you first)',
  'kubrik.read': 'Read Kubrik OS as you: the ERP modules your API key reaches',
  'kubrik.write': 'Change the Kubrik OS connection, and run tools that change things in Kubrik OS (each one asks you first)',
  'db.read': 'Read the databases you connected: their tables, rows and structure',
  'db.write': 'Run SQL on your databases, change rows, and change the connections this app knows',
  'pf.read': 'See the port forwards you saved, and which are running',
  'pf.write': 'Start, stop, add and remove port forwards into your clusters',
  'rc.read': 'See the computers you saved for remote control, and which are connected',
  'rc.write': 'Connect to other computers on your network, see their screens and control them',
  'docker.read': 'See your Docker containers, compose projects, images, networks and volumes, and read container logs',
  'docker.write': 'Start, stop, restart and remove containers and compose projects, and remove images, networks and volumes',
  js: 'Run and stop the JavaScript and TypeScript applications in its folder',
  terminal: 'Open terminals and Claude sessions about what it shows',
};

const KNOWN = Object.keys(PERMISSIONS);

/** The permissions a manifest asks for, or an error saying which one is wrong. */
function readPermissions(value) {
  if (value == null) return { permissions: [], error: null };
  if (!Array.isArray(value)) return { permissions: [], error: 'permissions has to be a list' };
  const unknown = value.filter((name) => !KNOWN.includes(name));
  if (unknown.length) return { permissions: [], error: `asks for permissions this app does not have: ${unknown.join(', ')}` };
  return { permissions: [...new Set(value)].sort(), error: null };
}

module.exports = { PERMISSIONS, KNOWN, readPermissions };
