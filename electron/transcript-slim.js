'use strict';

/**
 * A transcript row cut down to what the session monitor reads from it.
 *
 * The monitor keeps every row of every conversation it follows parsed, so a
 * sweep only has to parse what is new. Whole rows weigh about one and a quarter
 * times the file — tool output, file contents, the model's text — and the
 * ceiling on what may be kept was reached by two or three long sessions, after
 * which each sweep threw rows away and parsed whole transcripts again. Nothing
 * in `analyze` or `brief` reads that bulk: the size of a tool's output is all
 * they want of it, and a tool call's input only as the key that spots repeats.
 * Cut to that, a row is a few hundred bytes and a dozen sessions fit.
 */

const { bytesOfResult } = require('./session-analysis');

/** As long as the repeat key in `measure`: longer would be kept for nothing. */
const INPUT_KEY_CHARS = 400;

/** The tools whose input `brief` reads: their tasks are what it carries over. */
const INPUT_KEPT = new Set(['TaskUpdate', 'TaskCreate']);

function slimBlock(block) {
  if (!block || typeof block !== 'object') return null;
  if (block.type === 'tool_use') {
    const out = { type: 'tool_use', name: block.name, id: block.id };
    if (INPUT_KEPT.has(block.name)) out.input = block.input;
    else out.inputKey = JSON.stringify(block.input ?? null).slice(0, INPUT_KEY_CHARS);
    return out;
  }
  if (block.type === 'tool_result') return { type: 'tool_result', tool_use_id: block.tool_use_id, is_error: block.is_error };
  return null;
}

function slimRow(row) {
  if (!row || typeof row !== 'object') return row;
  const out = {};
  for (const key of [
    'type', 'subtype', 'timestamp', 'uuid', 'compactMetadata', 'durationMs', 'messageCount',
    'isApiErrorMessage', 'error', 'apiErrorStatus', 'cwd', 'gitBranch', 'aiTitle', 'lastPrompt',
  ]) {
    if (row[key] !== undefined) out[key] = row[key];
  }
  const message = row.message;
  if (message && typeof message === 'object') {
    const slim = {};
    if (message.model) slim.model = message.model;
    if (message.usage) slim.usage = message.usage;
    if (message.stop_reason) slim.stop_reason = message.stop_reason;
    if (Array.isArray(message.content)) slim.content = message.content.map(slimBlock).filter(Boolean);
    out.message = slim;
  }
  if (row.toolUseResult != null) {
    const result = row.toolUseResult;
    out.toolUseResult = { bytes: bytesOfResult(result), slim: true };
    const task = result && typeof result === 'object' ? result.task : null;
    if (task?.id) out.toolUseResult.task = { id: task.id, subject: task.subject };
  }
  return out;
}

/** What a kept row is counted as against the monitor's ceiling: an estimate, generous on purpose. */
const SLIM_ROW_BYTES = 400;

module.exports = { slimRow, SLIM_ROW_BYTES };
