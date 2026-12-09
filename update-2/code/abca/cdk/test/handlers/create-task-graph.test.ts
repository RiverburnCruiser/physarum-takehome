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
 * E1 (take-home): POST /v1/task-graphs end to end, through the REAL executor.
 *
 * What is real here: create-task-graph handler + core, discoverOrchestration,
 * validateDag, seedOrchestration, loadOrchestration, releaseReadyChildren /
 * releaseChild (flip-then-create), selectBaseBranch, and the TaskTable-stream
 * reconciler handler (orchestration-reconciler.ts) that releases B when A ends.
 *
 * What is faked: DynamoDB (an in-memory table with real conditional writes,
 * test/handlers/support/in-memory-ddb.ts) and createTaskCore (records each call
 * and honours its idempotency key, as the real one does). The task's own run
 * (agent, PR) is outside this test: we feed the reconciler the TaskTable stream
 * record the agent's terminal write would produce.
 */

import type { APIGatewayProxyEvent, DynamoDBRecord, DynamoDBStreamEvent } from 'aws-lambda';
// eslint-disable-next-line import-x/order -- the jest.mock factories below need the store before the handlers are imported
import { InMemoryDdb } from './support/in-memory-ddb';

const store = new InMemoryDdb({
  OrchestrationTable: { pk: 'orchestration_id', sk: 'sub_issue_id', indexes: { ChildTaskIndex: 'child_task_id' } },
  UserConcurrency: { pk: 'user_id' },
});

jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn(() => ({})) }));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: (c: unknown) => store.send(c as never) })) },
  GetCommand: jest.fn((input: unknown) => ({ _type: 'Get', input })),
  PutCommand: jest.fn((input: unknown) => ({ _type: 'Put', input })),
  QueryCommand: jest.fn((input: unknown) => ({ _type: 'Query', input })),
  UpdateCommand: jest.fn((input: unknown) => ({ _type: 'Update', input })),
  BatchWriteCommand: jest.fn((input: unknown) => ({ _type: 'BatchWrite', input })),
  BatchGetCommand: jest.fn((input: unknown) => ({ _type: 'BatchGet', input })),
}));

/** Fake createTaskCore: one task per idempotency key, like the real one. */
interface CreatedTask { taskId: string; branch: string; body: any; ctx: any }
const created: CreatedTask[] = [];
const byKey = new Map<string, CreatedTask>();
/**
 * The real createTaskCore dedupes by idempotency key through an eventually
 * consistent GSI read (see the EXACTLY-ONCE comment in orchestration-release.ts),
 * so two racing creates can both miss each other. Set false to model that
 * window and prove the row claim alone prevents a double start.
 */
let keyDedupeSeesPriorWrites = true;
const createTaskCoreFake = jest.fn(async (body: any, ctx: any) => {
  const prior = keyDedupeSeesPriorWrites && ctx.idempotencyKey ? byKey.get(ctx.idempotencyKey) : undefined;
  if (prior) {
    return { statusCode: 200, body: JSON.stringify({ data: { task_id: prior.taskId, branch_name: prior.branch } }) };
  }
  const taskId = `TASK${String(created.length + 1).padStart(3, '0')}`;
  const t = { taskId, branch: `bgagent/${taskId}/work`, body, ctx };
  created.push(t);
  if (ctx.idempotencyKey) byKey.set(ctx.idempotencyKey, t);
  return { statusCode: 201, body: JSON.stringify({ data: { task_id: taskId, branch_name: t.branch } }) };
});
jest.mock('../../src/handlers/shared/create-task-core', () => ({
  createTaskCore: (...args: unknown[]) => (createTaskCoreFake as any)(...args),
}));
// The reconciler's cost and scoreboard steps are not part of E1.
jest.mock('../../src/handlers/budget-rollup', () => ({ rollupTaskCost: jest.fn(async () => false) }));
jest.mock('../../src/handlers/scoreboard-metrics', () => ({ publishTaskMetrics: jest.fn(async () => false) }));
jest.mock('../../src/handlers/shared/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

process.env.ORCHESTRATION_TABLE_NAME = 'OrchestrationTable';
process.env.TASK_TABLE_NAME = 'TaskTable';

import { handler as createTask } from '../../src/handlers/create-task';
import { handler as createGraph } from '../../src/handlers/create-task-graph';
import { handler as reconcile } from '../../src/handlers/orchestration-reconciler';
import { validateTaskGraphRequest } from '../../src/handlers/shared/create-task-graph-core';

let seq = 0;

function apiEvent(body: unknown, opts: { user?: string | null; key?: string } = {}): APIGatewayProxyEvent {
  const user = opts.user === undefined ? 'user-1' : opts.user;
  return {
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: opts.key ? { 'Idempotency-Key': opts.key } : {},
    requestContext: { authorizer: user ? { claims: { sub: user } } : {} },
  } as unknown as APIGatewayProxyEvent;
}

/** The TaskTable stream record the agent's terminal write produces. */
function terminal(task: CreatedTask, status: string, buildPassed?: boolean): DynamoDBRecord {
  seq += 1;
  return {
    eventName: 'MODIFY',
    dynamodb: {
      SequenceNumber: String(seq),
      NewImage: {
        task_id: { S: task.taskId },
        status: { S: status },
        ...(buildPassed !== undefined && { build_passed: { BOOL: buildPassed } }),
        channel_metadata: {
          M: {
            orchestration_id: { S: task.ctx.channelMetadata.orchestration_id },
            orchestration_sub_issue_id: { S: task.ctx.channelMetadata.orchestration_sub_issue_id },
          },
        },
      },
    },
  } as DynamoDBRecord;
}

const stream = (...records: DynamoDBRecord[]): DynamoDBStreamEvent => ({ Records: records });
const taskFor = (node: string): CreatedTask[] => created.filter((t) => t.ctx.channelMetadata.orchestration_sub_issue_id === node);
// Node rows only: the meta row's sort key is '#meta' and marker rows also contain '#'.
const rows = () => store.items('OrchestrationTable').filter((r) => !String(r.sub_issue_id).includes('#'));
const statusOf = (node: string) => rows().find((r) => r.sub_issue_id === node)?.child_status;

const chain = {
  repo: 'acme/orders',
  nodes: [
    { id: 'add-column', task_description: 'Add a nullable discount_code column to the orders table.' },
    { id: 'add-endpoint', task_description: 'Add GET /orders/{id}/discount that reads the new column.', depends_on: ['add-column'] },
  ],
};

beforeEach(() => {
  (store as any).tables.clear();
  created.length = 0;
  byKey.clear();
  keyDedupeSeesPriorWrites = true;
  createTaskCoreFake.mockClear();
});

describe('POST /v1/task-graphs: request checks', () => {
  test('401 without a verified user', async () => {
    const res = await createGraph(apiEvent(chain, { user: null }));
    expect(res.statusCode).toBe(401);
  });

  test('400 on invalid JSON', async () => {
    const res = await createGraph(apiEvent('{not json'));
    expect(res.statusCode).toBe(400);
  });

  test.each([
    [{ repo: 'not-a-repo', nodes: chain.nodes }, 'repo'],
    [{ repo: 'a/b', nodes: [] }, 'non-empty'],
    [{ repo: 'a/b', nodes: [{ id: 'has space', task_description: 'x' }] }, 'id'],
    [{ repo: 'a/b', nodes: [{ id: 'a__integration', task_description: 'x' }] }, 'id'],
    [{ repo: 'a/b', nodes: [{ id: 'a', task_description: '' }] }, 'task_description'],
    [{ repo: 'a/b', nodes: [{ id: 'a', task_description: 'x', depends_on: 'b' }] }, 'depends_on'],
    [{ repo: 'a/b', nodes: Array.from({ length: 21 }, (_, i) => ({ id: `n${i}`, task_description: 'x' })) }, 'at most'],
  ])('shape check rejects %j', (body, fragment) => {
    const v = validateTaskGraphRequest(body);
    expect(v.ok).toBe(false);
    expect(!v.ok && v.message).toContain(fragment);
  });

  test('a cycle (A needs B, B needs A) is rejected and nothing is stored', async () => {
    const res = await createGraph(apiEvent({
      repo: 'acme/orders',
      nodes: [
        { id: 'a', task_description: 'A', depends_on: ['b'] },
        { id: 'b', task_description: 'B', depends_on: ['a'] },
      ],
    }));
    expect(res.statusCode).toBe(400);
    expect(store.items('OrchestrationTable')).toHaveLength(0);
    expect(createTaskCoreFake).not.toHaveBeenCalled();
  });

  test('a dependency on an unknown id is rejected and nothing is stored', async () => {
    const res = await createGraph(apiEvent({
      repo: 'acme/orders',
      nodes: [{ id: 'b', task_description: 'B', depends_on: ['task-of-someone-else'] }],
    }));
    expect(res.statusCode).toBe(400);
    expect(store.items('OrchestrationTable')).toHaveLength(0);
  });
});

describe('routing', () => {
  test('the create-task function serves /task-graphs (the route shares its Lambda)', async () => {
    const res = await createTask({ ...apiEvent(chain), resource: '/task-graphs' } as APIGatewayProxyEvent);
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body).data.orchestration_id).toMatch(/^orch_/);
  });
});

describe('POST /v1/task-graphs: A then B', () => {
  test('only A starts; B waits as blocked', async () => {
    const res = await createGraph(apiEvent(chain));
    expect(res.statusCode).toBe(201);
    const data = JSON.parse(res.body).data;
    expect(data.nodes.find((n: any) => n.id === 'add-column')).toMatchObject({ status: 'released', task_id: 'TASK001' });
    expect(data.nodes.find((n: any) => n.id === 'add-endpoint')).toMatchObject({ status: 'blocked' });

    expect(created).toHaveLength(1);
    const a = created[0];
    expect(a.ctx.userId).toBe('user-1');
    expect(a.ctx.channelSource).toBe('api');
    expect(a.body.task_description).toContain('Add a nullable discount_code column');
    // A root starts from the default branch: no stacking hint.
    expect(a.ctx.channelMetadata.orchestration_base_branch).toBeUndefined();
  });

  test('A completes with a green build -> B starts FROM A\'s BRANCH', async () => {
    await createGraph(apiEvent(chain));
    const [a] = taskFor('add-column');

    const out = await reconcile(stream(terminal(a, 'COMPLETED', true)));
    expect(out.batchItemFailures).toEqual([]);

    const [b] = taskFor('add-endpoint');
    expect(b).toBeDefined();
    expect(b.ctx.channelMetadata.orchestration_base_branch).toBe(a.branch);
    expect(statusOf('add-column')).toBe('succeeded');
    expect(statusOf('add-endpoint')).toBe('released');
  });

  test('the same stream record delivered twice starts B once', async () => {
    await createGraph(apiEvent(chain));
    const [a] = taskFor('add-column');
    const rec = terminal(a, 'COMPLETED', true);

    await reconcile(stream(rec));
    await reconcile(stream(rec));

    expect(taskFor('add-endpoint')).toHaveLength(1);
  });

  test('two reconcilers racing on A\'s completion start B once, even if the create-time dedupe misses', async () => {
    await createGraph(apiEvent(chain));
    const [a] = taskFor('add-column');
    keyDedupeSeesPriorWrites = false;

    // eslint-disable-next-line @cdklabs/promiseall-no-unbounded-parallelism -- exactly two, on purpose
    await Promise.all([
      reconcile(stream(terminal(a, 'COMPLETED', true))),
      reconcile(stream(terminal(a, 'COMPLETED', true))),
    ]);

    expect(taskFor('add-endpoint')).toHaveLength(1);
  });

  test.each([
    ['FAILED', undefined],
    ['CANCELLED', undefined],
    ['TIMED_OUT', undefined],
    // PR opened but the build is red: not "finished" for a dependent.
    ['COMPLETED', false],
  ])('A ends %s (build_passed=%s) -> B is skipped and never created', async (status, build) => {
    await createGraph(apiEvent(chain));
    const [a] = taskFor('add-column');

    await reconcile(stream(terminal(a, status, build)));

    expect(taskFor('add-endpoint')).toHaveLength(0);
    expect(statusOf('add-column')).toBe('failed');
    expect(statusOf('add-endpoint')).toBe('skipped');
  });
});

describe('POST /v1/task-graphs: diamond (C needs A and B)', () => {
  const diamond = {
    repo: 'acme/orders',
    nodes: [
      { id: 'a', task_description: 'A' },
      { id: 'b', task_description: 'B' },
      { id: 'c', task_description: 'C', depends_on: ['a', 'b'] },
    ],
  };

  test('C waits for both, then starts with both branches to merge', async () => {
    await createGraph(apiEvent(diamond));
    expect(created.map((t) => t.ctx.channelMetadata.orchestration_sub_issue_id).sort()).toEqual(['a', 'b']);
    const [a] = taskFor('a');
    const [b] = taskFor('b');

    await reconcile(stream(terminal(a, 'COMPLETED', true)));
    expect(taskFor('c')).toHaveLength(0);

    await reconcile(stream(terminal(b, 'COMPLETED', true)));
    const [c] = taskFor('c');
    expect(c).toBeDefined();
    // N predecessors: branch off the default branch and merge every predecessor (selectBaseBranch).
    expect(JSON.parse(c.ctx.channelMetadata.orchestration_merge_branches).sort()).toEqual([a.branch, b.branch].sort());
  });
});

describe('POST /v1/task-graphs: idempotency and ownership', () => {
  test('same user + same key + same nodes -> 200 replay, nothing new is started', async () => {
    const first = await createGraph(apiEvent(chain, { key: 'graph-1' }));
    const again = await createGraph(apiEvent(chain, { key: 'graph-1' }));
    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(200);
    expect(JSON.parse(again.body).data.orchestration_id).toBe(JSON.parse(first.body).data.orchestration_id);
    expect(created).toHaveLength(1);
  });

  test('same key reused for a different graph -> 409, the stored graph is unchanged', async () => {
    await createGraph(apiEvent(chain, { key: 'graph-1' }));
    const res = await createGraph(apiEvent({ repo: 'acme/orders', nodes: [{ id: 'other', task_description: 'x' }] }, { key: 'graph-1' }));
    expect(res.statusCode).toBe(409);
    expect(rows().map((r) => r.sub_issue_id).sort()).toEqual(['add-column', 'add-endpoint']);
  });

  test('two users with the same key get two separate graphs', async () => {
    const r1 = await createGraph(apiEvent(chain, { user: 'user-1', key: 'k' }));
    const r2 = await createGraph(apiEvent(chain, { user: 'user-2', key: 'k' }));
    expect(r1.statusCode).toBe(201);
    expect(r2.statusCode).toBe(201);
    expect(JSON.parse(r1.body).data.orchestration_id).not.toBe(JSON.parse(r2.body).data.orchestration_id);
    expect(created.map((t) => t.ctx.userId).sort()).toEqual(['user-1', 'user-2']);
  });
});
