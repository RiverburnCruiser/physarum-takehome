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

import { AGENT_COMMIT_EMAIL, finalStateUpdate, humanCommitsOf, type PullRequestSnapshot } from '../../../src/handlers/shared/pr-outcome';

/** E4 "merged with no human edits": which commits on an agent PR a person wrote. */

const agent = { email: AGENT_COMMIT_EMAIL };
const person = { email: 'dev@acme.example' };
const commit = (authors: Array<{ email?: unknown } | null>, parents = 1) =>
  ({ commit: { parents: { totalCount: parents }, authors: { nodes: authors } } });
const list = (...nodes: unknown[]) => ({ commits: { totalCount: nodes.length, nodes } });

describe('humanCommitsOf', () => {
  test('only agent commits -> 0 (untouched)', () => {
    expect(humanCommitsOf(list(commit([agent]), commit([agent])))).toBe(0);
  });

  test('agent email is matched case-insensitively', () => {
    expect(humanCommitsOf(list(commit([{ email: 'BGAgent@NoReply.GitHub.com' }])))).toBe(0);
  });

  test('a commit by a person counts', () => {
    expect(humanCommitsOf(list(commit([agent]), commit([person])))).toBe(1);
  });

  test('a person as CO-author of an agent commit counts', () => {
    expect(humanCommitsOf(list(commit([agent, person])))).toBe(1);
  });

  test('an author with no email is treated as a person, not as the agent', () => {
    expect(humanCommitsOf(list(commit([{}])))).toBe(1);
    expect(humanCommitsOf(list(commit([null])))).toBe(1);
  });

  test('a merge commit (two parents, e.g. "Update branch") is not an edit', () => {
    expect(humanCommitsOf(list(commit([agent]), commit([person], 2)))).toBe(0);
  });

  test('more commits than the query read -> unknown, not 0', () => {
    expect(humanCommitsOf({ commits: { totalCount: 150, nodes: [commit([agent])] } })).toBeNull();
  });

  test('no commit list at all -> unknown', () => {
    expect(humanCommitsOf({})).toBeNull();
    expect(humanCommitsOf({ commits: null })).toBeNull();
    expect(humanCommitsOf({ commits: { totalCount: 1, nodes: [{ commit: null }] } })).toBeNull();
    expect(humanCommitsOf({ commits: { totalCount: 1, nodes: [{ commit: { authors: { nodes: [] } } }] } })).toBeNull();
  });
});

describe('finalStateUpdate writes pr_human_commits', () => {
  const base: PullRequestSnapshot = {
    state: 'merged',
    headRef: 'bgagent/t/x',
    crossRepository: false,
    closedAt: '2026-12-01T10:00:00Z',
    firstReviewAt: null,
    changesRequested: 0,
    humanCommits: 0,
  };

  test('known count -> written in the same once-only update as the final state', () => {
    const u = finalStateUpdate('Tasks', 't1', base);
    expect(u.UpdateExpression).toContain('pr_human_commits = :human_commits');
    expect(u.ExpressionAttributeValues![':human_commits']).toBe(0);
    // Same condition as before: lands once, on a record with no state or `open`.
    expect(u.ConditionExpression).toBe('attribute_exists(task_id) AND (attribute_not_exists(pr_state) OR pr_state = :open)');
  });

  test('unknown count -> the field is left out (absent means unknown, never 0)', () => {
    const u = finalStateUpdate('Tasks', 't1', { ...base, humanCommits: null });
    expect(u.UpdateExpression).not.toContain('pr_human_commits');
    expect(u.ExpressionAttributeValues).not.toHaveProperty(':human_commits');
  });
});
