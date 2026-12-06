'use strict';

/*
 * The Forgejo API as its own swagger says it (test/fixtures/forgejo-api.json,
 * cut down from the server's swagger.v1.json to paths, query names, body and
 * response types, and each type's fields). Used by the tests to hold the
 * adapter and the fake servers to what a real Forgejo has: every request a
 * fake server is asked is a (method, path) the API has, with query names and
 * body fields it takes; every answer a fake serves has only fields the API
 * sends — so a field the adapter reads that Forgejo never sends shows up as
 * a wrong result, not as a test that passes against a server that does not exist.
 */

const SPEC = require('./fixtures/forgejo-api.json');

/** Pages of the web UI (not the API) the adapter is allowed to open: a job's log, linked from a status. */
const WEB_ROUTES = [{ method: 'GET', pattern: /^\/[^/]+\/[^/]+\/actions\/runs\/\d+\/jobs\/\d+\/logs$/, name: '{owner}/{repo}/actions/runs/{run}/jobs/{job}/logs' }];

/** Path parameters a Forgejo route takes with slashes in them (`/branches/*`, `/pulls/{base}/*`): a branch `feature/x` is `/branches/feature/x`. */
const GREEDY = new Set(['branch', 'filepath', 'head']);

const templates = Object.keys(SPEC.paths).map((template) => {
  const parts = template.split('/').slice(1);
  return {
    template,
    parts: parts.map((part) => {
      const whole = /^\{([^}]+)\}$/.exec(part);
      if (whole) return { param: whole[1], greedy: GREEDY.has(whole[1]) };
      if (part.includes('{')) return { regex: new RegExp(`^${part.replace(/[.]/g, '\\.').replace(/\{[^}]+\}/g, '[^/]+')}$`) };
      return { literal: part };
    }),
  };
});

function fits(parts, segments) {
  if (!parts.length) return !segments.length;
  const [part, ...rest] = parts;
  if (!segments.length) return false;
  if (part.literal !== undefined) return part.literal === segments[0] && fits(rest, segments.slice(1));
  if (part.regex) return part.regex.test(segments[0]) && fits(rest, segments.slice(1));
  if (part.greedy && !rest.length) return segments.every(Boolean);
  return Boolean(segments[0]) && fits(rest, segments.slice(1));
}

/** The API route a request is: `{ template, method, op }`, or null. Literal routes win over templated ones (`/pulls/pinned` before `/pulls/{index}`). */
function route(method, url, { web } = {}) {
  const u = new URL(url);
  const root = web ? new URL(web).pathname.replace(/\/+$/, '') : '';
  let path = u.pathname;
  if (root && path.startsWith(root)) path = path.slice(root.length);
  if (!path.startsWith(SPEC.basePath)) {
    const page = WEB_ROUTES.find((one) => one.method === method && one.pattern.test(path));
    return page ? { template: page.name, method, op: { query: [], body: null, responses: {} }, web: true } : null;
  }
  const segments = path.slice(SPEC.basePath.length).split('/').slice(1);
  const found = templates
    .filter((one) => fits(one.parts, segments))
    .sort((a, b) => b.parts.filter((p) => p.literal !== undefined).length - a.parts.filter((p) => p.literal !== undefined).length);
  for (const one of found) {
    const op = SPEC.paths[one.template][method];
    if (op) return { template: one.template, method, op };
  }
  return null;
}

/** Fields of `value` the type does not have, as dotted paths; nested known types are checked too. */
function strayFields(type, value, where = '') {
  if (value === null || value === undefined || !type) return [];
  if (type.endsWith('[]')) {
    if (!Array.isArray(value)) return [`${where || 'value'} is not a list`];
    return value.flatMap((one, i) => strayFields(type.slice(0, -2), one, `${where}[${i}]`));
  }
  const fields = SPEC.definitions[type];
  if (!fields || !Object.keys(fields).length || typeof value !== 'object' || Array.isArray(value)) return [];
  const out = [];
  for (const [key, inner] of Object.entries(value)) {
    if (!(key in fields)) out.push(`${where ? `${where}.` : ''}${key} (not a field of ${type})`);
    else out.push(...strayFields(fields[key], inner, `${where ? `${where}.` : ''}${key}`));
  }
  return out;
}

/**
 * What is wrong with one request against the API: an unknown route or
 * method, a query name the route does not take, a body field its type does
 * not have. Empty when it is a request a real Forgejo knows.
 */
function requestProblems({ method = 'GET', url, body }, options = {}) {
  const found = route(method, url, options);
  const u = new URL(url);
  if (!found) return [`${method} ${u.pathname} is not in the Forgejo API`];
  const problems = [];
  for (const name of u.searchParams.keys()) {
    if (!found.op.query.includes(name)) problems.push(`${method} ${found.template}: no query parameter "${name}"`);
  }
  const parsed = typeof body === 'string' ? JSON.parse(body) : body;
  if (parsed !== undefined && parsed !== null) {
    if (!found.op.body) problems.push(`${method} ${found.template} takes no body`);
    else problems.push(...strayFields(found.op.body, parsed).map((one) => `${method} ${found.template} body: ${one}`));
  }
  return problems;
}

/**
 * Answers a real Forgejo gives that its swagger does not list. A merge
 * scheduled for when the build passes is answered 201 (routers/api/v1/repo/pull.go,
 * MergePullRequest: `ctx.Status(http.StatusCreated)` after ScheduleAutoMerge).
 */
const UNDOCUMENTED = { 'POST /repos/{owner}/{repo}/pulls/{index}/merge 201': null };

/** What is wrong with an answer a fake server gives: fields the API's response type for that status does not have. */
function answerProblems({ method = 'GET', url, status = 200, body }, options = {}) {
  const found = route(method, url, options);
  // No answer (the network), or a server error, which any route can give through a proxy whatever the swagger lists.
  if (!found || found.web || !status || status >= 500) return [];
  const known = `${method} ${found.template} ${status}`;
  const type = known in UNDOCUMENTED ? UNDOCUMENTED[known] : found.op.responses[String(status)];
  if (type === undefined) return [`${method} ${found.template} never answers ${status}`];
  return strayFields(type, body).map((one) => `${method} ${found.template} → ${status}: ${one}`);
}

module.exports = { SPEC, route, requestProblems, answerProblems, strayFields };
