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

import { buildValueReport, isoWeek, type ValueTask } from '../../../src/handlers/shared/value-metrics';

/** E4: share merged untouched, cost per merged PR, tokens per user/agent/week, submit to first PR. */

const NOW = new Date('2026-12-31T00:00:00Z'); // every cohort below is mature (14 days) unless said
const task = (over: Partial<ValueTask> & { task_id: string }): ValueTask => ({
  user_id: 'u1',
  status: 'COMPLETED',
  repo: 'acme/orders',
  created_at: '2026-11-02T10:00:00Z',
  completed_at: '2026-11-02T11:00:00Z',
  resolved_workflow: { id: 'coding/new-task-v1', version: '1' },
  ...over,
} as ValueTask);

describe('isoWeek (UTC)', () => {
  test.each([
    ['2026-01-01T00:00:00Z', '2026-W01'], // Thursday: week 1
    ['2027-01-01T12:00:00Z', '2026-W53'], // Friday: still the last week of 2026
    ['2024-12-30T00:00:00Z', '2025-W01'], // Monday that starts 2025's week 1
    ['2026-11-08T23:59:59Z', '2026-W45'], // Sunday night stays in its week
    ['2026-11-09T00:00:00Z', '2026-W46'], // Monday 00:00 UTC starts the next
  ])('%s -> %s', (iso, week) => expect(isoWeek(Date.parse(iso))).toBe(week));
});

describe('merged with no human edits', () => {
  test('counts PRs, not tasks; unknown is kept apart from "no"', () => {
    const r = buildValueReport([
      task({ task_id: 'a', pr_url: 'https://github.com/acme/orders/pull/1', pr_state: 'merged', pr_human_commits: 0 }),
      task({ task_id: 'b', pr_url: 'https://github.com/acme/orders/pull/2', pr_state: 'merged', pr_human_commits: 3 }),
      task({ task_id: 'c', pr_url: 'https://github.com/acme/orders/pull/3', pr_state: 'merged' }), // commit list unknown
      task({ task_id: 'd', pr_url: 'https://github.com/acme/orders/pull/4', pr_state: 'closed', pr_human_commits: 0 }),
      task({ task_id: 'e', pr_url: 'https://github.com/acme/orders/pull/5' }), // still open
    ], NOW);
    const [c] = r.cohorts;
    expect(c).toMatchObject({ prsOpened: 5, prsMerged: 3, prsStillOpen: 1, mergedUntouched: 1, mergedUnknownEdits: 1 });
    expect(c.untouchedShare).toBe(0.5); // 1 of the 2 merged PRs whose commits are known
  });

  test('a follow-up task on the same PR does not make it a second PR', () => {
    const r = buildValueReport([
      task({ task_id: 'open', pr_url: 'https://github.com/acme/orders/pull/7', pr_state: 'merged', pr_human_commits: 0 }),
      task({ task_id: 'iter', pr_number: 7, created_at: '2026-11-03T10:00:00Z' }),
    ], NOW);
    expect(r.cohorts).toHaveLength(1);
    expect(r.cohorts[0].prsOpened).toBe(1);
  });
});

describe('cost per merged PR', () => {
  test('per PR: every task on it, failed attempts included; cost_usd stored as a string is read', () => {
    const r = buildValueReport([
      task({ task_id: 'try1', status: 'FAILED', cost_usd: '2.50', pr_url: 'https://github.com/acme/orders/pull/9' }),
      task({ task_id: 'try2', cost_usd: '1.50', pr_url: 'https://github.com/acme/orders/pull/9', pr_state: 'merged', pr_human_commits: 0 }),
    ], NOW);
    expect(r.cohorts[0].medianCostOfMergedPrUsd).toBe(4);
  });

  test('fleet: all spend of the cohort, including tasks that never opened a PR, over merged PRs', () => {
    const r = buildValueReport([
      task({ task_id: 'ok', cost_usd: 3, pr_url: 'https://github.com/acme/orders/pull/1', pr_state: 'merged', pr_human_commits: 0 }),
      task({ task_id: 'nopr', status: 'FAILED', cost_usd: '5' }),
    ], NOW);
    expect(r.cohorts[0].fleetCostPerMergedPrUsd).toBe(8);
  });

  test('the same record read twice (overlapping pages) is counted once', () => {
    const t = task({ task_id: 'dup', cost_usd: '2', pr_url: 'https://github.com/acme/orders/pull/1', pr_state: 'merged', pr_human_commits: 0 });
    const r = buildValueReport([t, t], NOW);
    expect(r.cohorts[0].fleetCostPerMergedPrUsd).toBe(2);
  });
});

describe('cohort maturity: a PR merged after an early count is not lost', () => {
  const merged = task({ task_id: 'late', created_at: '2026-12-14T09:00:00Z', pr_url: 'https://github.com/acme/orders/pull/1', pr_state: 'merged', pr_human_commits: 0 });
  test('the PR counts in its SUBMIT week, whenever it merged', () => {
    const r = buildValueReport([merged], NOW);
    expect(r.cohorts[0].week).toBe('2026-W51');
  });
  test('immature until 14 days after the week ends', () => {
    expect(buildValueReport([merged], new Date('2026-12-30T00:00:00Z')).cohorts[0].mature).toBe(false);
    expect(buildValueReport([merged], new Date('2027-01-04T00:00:00Z')).cohorts[0].mature).toBe(true);
  });
});

describe('time from submit to first PR', () => {
  test('pr_opened_at - created_at, median over tasks that opened one', () => {
    const r = buildValueReport([
      task({ task_id: 'a', created_at: '2026-11-02T10:00:00Z', pr_opened_at: '2026-11-02T10:10:00Z' }),
      task({ task_id: 'b', created_at: '2026-11-02T10:00:00Z', pr_opened_at: '2026-11-02T10:30:00Z' }),
      task({ task_id: 'c', created_at: '2026-11-02T10:00:00Z' }), // no PR: not in the median
      task({ task_id: 'd', created_at: '2026-11-02T10:00:00Z', pr_opened_at: '2026-11-02T09:00:00Z' }), // clock skew: ignored
    ], NOW);
    expect(r.cohorts[0].medianSubmitToFirstPrS).toBe(1200);
  });
});

describe('tokens per user and per agent per week', () => {
  test('summed by finish week; tasks without token fields are not counted as zero-token tasks', () => {
    const r = buildValueReport([
      task({ task_id: 'a', user_id: 'u1', completed_at: '2026-11-02T11:00:00Z', input_tokens: 100, output_tokens: 10 }),
      task({ task_id: 'b', user_id: 'u1', completed_at: '2026-11-03T11:00:00Z', input_tokens: 50, cache_read_input_tokens: 500 }),
      task({
        task_id: 'c',
        user_id: 'u2',
        completed_at: '2026-11-10T11:00:00Z',
        output_tokens: 7,
        resolved_workflow: { id: 'coding/pr-review-v1', version: '1' },
      }),
      task({ task_id: 'old', user_id: 'u3' }), // recorded before token fields existed
    ], NOW);
    expect(r.tokensPerUserWeek).toEqual({
      u1: { '2026-W45': { input: 150, output: 10, cacheRead: 500, cacheWrite: 0 } },
      u2: { '2026-W46': { input: 0, output: 7, cacheRead: 0, cacheWrite: 0 } },
    });
    expect(Object.keys(r.tokensPerAgentWeek).sort()).toEqual(['coding/new-task-v1', 'coding/pr-review-v1']);
  });
});
