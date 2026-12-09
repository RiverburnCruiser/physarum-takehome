/**
 *  MIT No Attribution
 *
 *  Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *
 *  Permission is hereby granted, free of charge, to any person obtaining a copy of
 *  the Software without restriction, including without limitation the rights to
 *  use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
 *  the Software, and to permit persons to whom the Software is furnished to do so.
 *
 *  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *  IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *  FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 *  AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *  LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *  OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 *  SOFTWARE.
 */

/**
 * E4 (take-home): the four value metrics, computed from TaskRecords.
 *
 *  1. Share of agent PRs merged with no human edits.
 *  2. Cost per merged PR (two numbers: per PR, and for the whole fleet).
 *  3. Tokens per user and per agent, per ISO week.
 *  4. Time from submit to first PR.
 *
 * Where the facts come from (each written once, at the step that knows it):
 *  - pr_human_commits: the hourly PR sweep's final-state write (pr-outcome.ts
 *    finalStateUpdate), from the commit authors on the PR.
 *  - pr_opened_at: the agent, at the pr_created milestone (agent/src/task_state.py
 *    write_pr_opened, if_not_exists).
 *  - input/output/cache tokens: the agent's terminal write (task_state.write_terminal).
 *  - cost_usd, created_at, completed_at, pr_state, pr_closed_at: already on the record.
 *
 * Pure: no AWS client, no clock (``now`` is an argument), so the same records
 * always give the same numbers. Counting rules that keep the numbers honest:
 *  - A PR is counted once, by its key ``owner/repo#number`` (the scoreboard's
 *    pullRequestKey), however many tasks (retries, follow-ups) touched it.
 *  - Cost of a PR = every task that touched it, failed attempts included.
 *  - A task is counted once by task_id (a list with duplicates, e.g. two pages of
 *    a scan that overlap, does not double tokens or cost).
 *  - Merge share is reported per SUBMIT-week cohort, and only once the cohort is
 *    mature (``maturityDays`` after the week ends). A PR merged on day 10 then
 *    lands in its own cohort instead of being missed by an earlier count.
 *  - "Unknown" is kept apart from "no": a merged PR whose commit list could not
 *    be read is neither touched nor untouched.
 */

import { prNumberFromTask } from './task-pr-number';
import type { TaskRecord } from './types';

export type ValueTask = Pick<TaskRecord,
'task_id' | 'user_id' | 'status' | 'repo' | 'created_at' | 'completed_at' | 'cost_usd'
| 'pr_url' | 'pr_number' | 'pr_state' | 'pr_closed_at' | 'pr_human_commits' | 'pr_opened_at'
| 'input_tokens' | 'output_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens'
| 'resolved_workflow'>;

export interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface CohortValue {
  /** ISO week of submission, e.g. ``2026-W49``. */
  readonly week: string;
  /** False until ``maturityDays`` after the week ends: its merge numbers can still move. */
  readonly mature: boolean;
  readonly prsOpened: number;
  readonly prsMerged: number;
  readonly prsStillOpen: number;
  /** Merged, and every commit on the PR is the agent's (merge commits aside). */
  readonly mergedUntouched: number;
  /** Merged, commit list not known (too long, or recorded before the field existed). */
  readonly mergedUnknownEdits: number;
  /** mergedUntouched / (prsMerged - mergedUnknownEdits); null when nothing to divide. */
  readonly untouchedShare: number | null;
  /** All spend of tasks submitted this week / PRs of this cohort merged. Failed work included. */
  readonly fleetCostPerMergedPrUsd: number | null;
  /** Median of (sum of cost of every task on the PR) over merged PRs. */
  readonly medianCostOfMergedPrUsd: number | null;
  /** Median seconds from a task's submit to its first PR, over tasks that opened one. */
  readonly medianSubmitToFirstPrS: number | null;
}

export interface ValueReport {
  readonly cohorts: readonly CohortValue[];
  /** ``user_id -> week -> totals``, by the week the task finished. */
  readonly tokensPerUserWeek: Readonly<Record<string, Readonly<Record<string, TokenTotals>>>>;
  /** ``workflow id -> week -> totals``. "Agent" = the workflow the task ran. */
  readonly tokensPerAgentWeek: Readonly<Record<string, Readonly<Record<string, TokenTotals>>>>;
}

const MS_PER_DAY = 86_400_000;
const DAYS_PER_WEEK = 7;
/** getUTCDay() is 0 for Sunday; ISO weeks start on Monday. Shift so Monday = 0. */
const SUNDAY_TO_MONDAY_SHIFT = 6;
/** Thursday is Monday + 3: the ISO week belongs to the year its Thursday is in. */
const MONDAY_TO_THURSDAY = 3;
/** Decimal places kept for shares and dollar amounts. */
const PLACES = 4;

/** ISO-8601 week (``YYYY-Www``) of an instant, in UTC. Week 1 holds the year's first Thursday. */
export function isoWeek(ms: number): string {
  const d = new Date(ms);
  const day = (d.getUTCDay() + SUNDAY_TO_MONDAY_SHIFT) % DAYS_PER_WEEK; // Monday = 0
  const thursday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day + MONDAY_TO_THURSDAY);
  const year = new Date(thursday).getUTCFullYear();
  const week = Math.ceil(((thursday - Date.UTC(year, 0, 1)) / MS_PER_DAY + 1) / DAYS_PER_WEEK);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

/** Monday 00:00 UTC that starts the ISO week of ``ms``. */
function weekStartMs(ms: number): number {
  const d = new Date(ms);
  const day = (d.getUTCDay() + SUNDAY_TO_MONDAY_SHIFT) % DAYS_PER_WEEK;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day);
}

function epoch(value: unknown): number | null {
  if (typeof value !== 'string' || value === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** cost_usd is stored as a STRING by the agent (task_state.write_terminal) and as a number elsewhere. */
function cost(task: ValueTask): number {
  const n = typeof task.cost_usd === 'number' ? task.cost_usd : Number(task.cost_usd);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function prKey(task: ValueTask): string | null {
  const n = prNumberFromTask(task);
  return typeof task.repo === 'string' && task.repo !== '' && n !== null ? `${task.repo.toLowerCase()}#${n}` : null;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const round = (n: number, places: number): number => Math.round(n * 10 ** places) / 10 ** places;

function tokensOf(task: ValueTask): TokenTotals | null {
  const t = {
    input: task.input_tokens,
    output: task.output_tokens,
    cacheRead: task.cache_read_input_tokens,
    cacheWrite: task.cache_creation_input_tokens,
  };
  if (Object.values(t).every((v) => v === undefined)) return null;
  return { input: t.input ?? 0, output: t.output ?? 0, cacheRead: t.cacheRead ?? 0, cacheWrite: t.cacheWrite ?? 0 };
}

function addTokens(into: Record<string, Record<string, TokenTotals>>, key: string, week: string, t: TokenTotals): void {
  const byWeek = (into[key] ??= {});
  const cur = (byWeek[week] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  cur.input += t.input;
  cur.output += t.output;
  cur.cacheRead += t.cacheRead;
  cur.cacheWrite += t.cacheWrite;
}

interface PrAgg {
  firstSubmitMs: number;
  cost: number;
  state: string | undefined;
  humanCommits: number | undefined;
}

/** Build the E4 report. ``maturityDays``: how long after a cohort's week ends its merge numbers are final. */
export function buildValueReport(tasks: readonly ValueTask[], now: Date, maturityDays = 14): ValueReport {
  // 1. One record per task_id: the last one wins (a later read is a later state).
  const byId = new Map<string, ValueTask>();
  for (const t of tasks) byId.set(t.task_id, t);
  const unique = [...byId.values()];

  // 2. One aggregate per PR, over every task that touched it.
  const prs = new Map<string, PrAgg>();
  for (const t of unique) {
    const key = prKey(t);
    const submitted = epoch(t.created_at);
    if (key === null || submitted === null) continue;
    const agg = prs.get(key) ?? { firstSubmitMs: submitted, cost: 0, state: undefined, humanCommits: undefined };
    agg.firstSubmitMs = Math.min(agg.firstSubmitMs, submitted);
    agg.cost += cost(t);
    // The PR's final state is written on the task that opened it; any task carrying one tells it.
    if (t.pr_state !== undefined) agg.state = t.pr_state;
    if (t.pr_human_commits !== undefined) agg.humanCommits = t.pr_human_commits;
    prs.set(key, agg);
  }

  // 3. Cohorts by submit week.
  interface Cohort { spend: number; prs: PrAgg[]; firstPrS: number[] }
  const cohorts = new Map<string, Cohort & { startMs: number }>();
  const cohortOf = (ms: number) => {
    const week = isoWeek(ms);
    let c = cohorts.get(week);
    if (!c) { c = { spend: 0, prs: [], firstPrS: [], startMs: weekStartMs(ms) }; cohorts.set(week, c); }
    return c;
  };
  for (const t of unique) {
    const submitted = epoch(t.created_at);
    if (submitted === null) continue;
    const c = cohortOf(submitted);
    c.spend += cost(t);
    const opened = epoch(t.pr_opened_at);
    if (opened !== null && opened >= submitted) c.firstPrS.push((opened - submitted) / 1000);
  }
  for (const agg of prs.values()) cohortOf(agg.firstSubmitMs).prs.push(agg);

  const nowMs = now.getTime();
  const cohortValues: CohortValue[] = [...cohorts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([week, c]) => {
      const merged = c.prs.filter((p) => p.state === 'merged');
      const unknown = merged.filter((p) => p.humanCommits === undefined).length;
      const untouched = merged.filter((p) => p.humanCommits === 0).length;
      const known = merged.length - unknown;
      return {
        week,
        mature: nowMs >= c.startMs + (DAYS_PER_WEEK + maturityDays) * MS_PER_DAY,
        prsOpened: c.prs.length,
        prsMerged: merged.length,
        prsStillOpen: c.prs.filter((p) => p.state === undefined || p.state === 'open').length,
        mergedUntouched: untouched,
        mergedUnknownEdits: unknown,
        untouchedShare: known > 0 ? round(untouched / known, PLACES) : null,
        fleetCostPerMergedPrUsd: merged.length > 0 ? round(c.spend / merged.length, PLACES) : null,
        medianCostOfMergedPrUsd: median(merged.map((p) => round(p.cost, PLACES))),
        medianSubmitToFirstPrS: median(c.firstPrS),
      };
    });

  // 4. Tokens per user and per agent, by the week the task finished.
  const perUser: Record<string, Record<string, TokenTotals>> = {};
  const perAgent: Record<string, Record<string, TokenTotals>> = {};
  for (const t of unique) {
    const tokens = tokensOf(t);
    const finished = epoch(t.completed_at);
    if (!tokens || finished === null) continue;
    const week = isoWeek(finished);
    addTokens(perUser, t.user_id, week, tokens);
    addTokens(perAgent, t.resolved_workflow?.id ?? 'unknown', week, tokens);
  }

  return { cohorts: cohortValues, tokensPerUserWeek: perUser, tokensPerAgentWeek: perAgent };
}
