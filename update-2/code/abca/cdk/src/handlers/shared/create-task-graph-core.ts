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
 * E1 (take-home): run tasks one after another, with dependencies, for ANY task.
 *
 * Today only Linear and Jira sub-issues reach the orchestration executor
 * (validate -> seed -> reconcile -> release -> stack). The executor already has a
 * "declarative graph" slot, ``declarativeGraphSource`` in
 * ``orchestration-graph-source.ts``, which no caller used. This module is that
 * caller: it takes a task graph from an API request body and hands it to the SAME
 * pipeline the Jira webhook processor uses (``jira-webhook-processor.ts``, the
 * ``discoverOrchestration`` -> ``releaseReadyChildren`` ->
 * ``applyTerminalCreateFailures`` block).
 *
 * Nothing downstream changes:
 *  - Edges live in ``OrchestrationTable`` (one row per node, ``depends_on`` list).
 *  - Roots are released here; every later node is released by the existing
 *    TaskTable-stream reconciler (``orchestration-reconciler.ts``) when all its
 *    predecessors reach ``succeeded`` (COMPLETED and build not failed,
 *    ``orchestration-reconcile.ts`` ``isSuccess``).
 *  - B starts from A's branch: ``selectBaseBranch`` (``orchestration-base-branch.ts``)
 *    stacks a node with one predecessor on that predecessor's ``child_branch_name``.
 *  - B is never started twice: ``releaseChild`` claims the row
 *    (blocked|ready -> releasing) before ``createTaskCore``, and the create carries
 *    a deterministic idempotency key.
 *  - A fails -> every dependent becomes ``skipped`` (``computeReconcilePlan``).
 *  - A cycle, a dangling edge or a duplicate id is rejected before anything is
 *    stored (``validateDag``).
 *
 * The graph is owned by the caller: ``platform_user_id`` is the verified user, and
 * the graph's identity (``parent_issue_ref``) contains that user id, so one user
 * cannot replay or extend another user's graph.
 */

import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyResult } from 'aws-lambda';
import type { createTaskCore as CreateTaskCoreFn } from './create-task-core';
import type { SubIssueNode } from './linear-subissue-fetch';
import { logger } from './logger';
import { discoverOrchestration } from './orchestration-discovery';
import { declarativeGraphSource } from './orchestration-graph-source';
import { applyTerminalCreateFailures, readConcurrencyBudget, releaseReadyChildren } from './orchestration-release';
import {
  deriveOrchestrationId,
  loadOrchestration,
  type OrchestrationChildRow,
  type OrchestrationReleaseContext,
} from './orchestration-store';
import { ErrorCode, errorResponse, successResponse } from './response';
import { isValidIdempotencyKey, isValidRepo, isValidTaskDescriptionLength, MAX_TASK_DESCRIPTION_LENGTH } from './validation';

/** Most nodes one request may carry. A graph is a plan, not a backlog. */
export const MAX_GRAPH_NODES = 20;

/**
 * Node ids become part of a DynamoDB sort key and of the child's idempotency key
 * (``orch_<32hex>_<id>[_<26-char ULID>]``), which createTaskCore limits to
 * ``/^[a-zA-Z0-9_-]{1,128}$/``. 40 characters keeps the longest key at
 * 5 + 32 + 1 + 40 + 1 + 26 = 105. Underscore is not allowed so that a user id can
 * never look like the synthetic ``__integration`` node, and ``#`` is not allowed
 * because ``loadOrchestration`` treats any sort key containing ``#`` as a marker
 * row, not a node.
 */
const NODE_ID_PATTERN = /^[a-zA-Z0-9-]{1,40}$/;

/** One node of the request body. */
export interface TaskGraphNodeRequest {
  readonly id: string;
  readonly task_description: string;
  readonly title?: string;
  readonly depends_on?: readonly string[];
}

/** Request body of ``POST /v1/task-graphs``. */
export interface CreateTaskGraphRequest {
  /** One repository for the whole graph: stacking needs the branches in one repo. */
  readonly repo: string;
  readonly nodes: readonly TaskGraphNodeRequest[];
}

export interface CreateTaskGraphContext {
  /** Verified caller (Cognito ``sub``). */
  readonly userId: string;
  /** Idempotency-Key header. Same user + same key = same graph. */
  readonly idempotencyKey?: string;
}

/** Everything with a side effect is injected, so the core is testable without AWS. */
export interface CreateTaskGraphDeps {
  readonly ddb: DynamoDBDocumentClient;
  readonly orchestrationTable: string;
  readonly createTaskCore: typeof CreateTaskCoreFn;
  readonly now: () => string;
  /** Fresh graph key when the caller sent no Idempotency-Key. */
  readonly newKey: () => string;
  readonly userConcurrencyTable?: string;
  readonly maxConcurrentPerUser?: number;
}

/** Node view returned to the caller. */
export interface TaskGraphNodeView {
  readonly id: string;
  readonly depends_on: readonly string[];
  readonly status: string;
  readonly task_id?: string;
  readonly branch_name?: string;
  readonly failure_reason?: string;
}

type Validation =
  | { readonly ok: true; readonly nodes: readonly SubIssueNode[] }
  | { readonly ok: false; readonly message: string };

/**
 * Shape checks only. Graph checks (cycle, dangling edge, duplicate id) are left to
 * ``validateDag`` inside ``discoverOrchestration`` so there is one definition of a
 * valid graph for every source.
 */
export function validateTaskGraphRequest(body: unknown): Validation {
  if (!body || typeof body !== 'object') return { ok: false, message: 'Request body must be a JSON object.' };
  const b = body as Partial<CreateTaskGraphRequest>;
  if (typeof b.repo !== 'string' || !isValidRepo(b.repo)) {
    return { ok: false, message: 'repo must be "owner/repo".' };
  }
  if (!Array.isArray(b.nodes) || b.nodes.length === 0) {
    return { ok: false, message: 'nodes must be a non-empty array.' };
  }
  if (b.nodes.length > MAX_GRAPH_NODES) {
    return { ok: false, message: `A graph may have at most ${MAX_GRAPH_NODES} nodes.` };
  }
  const out: SubIssueNode[] = [];
  for (const [i, n] of b.nodes.entries()) {
    if (!n || typeof n !== 'object') return { ok: false, message: `nodes[${i}] must be an object.` };
    if (typeof n.id !== 'string' || !NODE_ID_PATTERN.test(n.id)) {
      return { ok: false, message: `nodes[${i}].id must match ${NODE_ID_PATTERN.source}.` };
    }
    if (typeof n.task_description !== 'string' || n.task_description.trim() === '') {
      return { ok: false, message: `nodes[${i}].task_description is required.` };
    }
    if (!isValidTaskDescriptionLength(n.task_description)) {
      return { ok: false, message: `nodes[${i}].task_description exceeds ${MAX_TASK_DESCRIPTION_LENGTH} characters.` };
    }
    if (n.title !== undefined && typeof n.title !== 'string') {
      return { ok: false, message: `nodes[${i}].title must be a string.` };
    }
    const deps = n.depends_on ?? [];
    if (!Array.isArray(deps) || deps.some((d) => typeof d !== 'string')) {
      return { ok: false, message: `nodes[${i}].depends_on must be an array of node ids.` };
    }
    out.push({
      id: n.id,
      // buildChildDescription (orchestration-release.ts) renders "<title>\n\n<description>".
      title: n.title ?? n.id,
      description: n.task_description,
      depends_on: [...new Set(deps)],
    });
  }
  return { ok: true, nodes: out };
}

/** The graph's identity. Contains the user id, so it is per user. */
export function graphRef(userId: string, key: string): string {
  return `api-graph:${userId}:${key}`;
}

function toView(rows: readonly OrchestrationChildRow[]): TaskGraphNodeView[] {
  return rows.map((r) => ({
    id: r.sub_issue_id,
    depends_on: r.depends_on,
    status: r.child_status,
    ...(r.child_task_id && { task_id: r.child_task_id }),
    ...(r.child_branch_name && { branch_name: r.child_branch_name }),
    ...(r.failure_reason && { failure_reason: r.failure_reason }),
  }));
}

function sameNodeSet(stored: readonly OrchestrationChildRow[], requested: readonly SubIssueNode[]): boolean {
  // The executor may add one synthetic fan-in node (orchestration-integration-node.ts);
  // compare only the caller's own nodes.
  const storedIds = new Set(stored.map((r) => r.sub_issue_id).filter((id) => !id.endsWith('__integration')));
  return storedIds.size === requested.length && requested.every((n) => storedIds.has(n.id));
}

/**
 * Create a task graph and release its roots.
 *
 * 201: created. 200: same user + same Idempotency-Key + same node ids (replay).
 * 400: bad shape or invalid graph. 409: same key reused for a different graph.
 */
export async function createTaskGraphCore(
  body: unknown,
  ctx: CreateTaskGraphContext,
  deps: CreateTaskGraphDeps,
  requestId: string,
): Promise<APIGatewayProxyResult> {
  const v = validateTaskGraphRequest(body);
  if (!v.ok) return errorResponse(400, ErrorCode.VALIDATION_ERROR, v.message, requestId);
  const { repo } = body as CreateTaskGraphRequest;

  if (ctx.idempotencyKey !== undefined && !isValidIdempotencyKey(ctx.idempotencyKey)) {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, 'Invalid Idempotency-Key.', requestId);
  }
  const key = ctx.idempotencyKey ?? deps.newKey();
  const parentRef = graphRef(ctx.userId, key);
  const orchestrationId = deriveOrchestrationId(parentRef);

  // Replay check BEFORE discoverOrchestration: on an existing graph it would
  // EXTEND it with any new node ids (the Linear "sub-issue added later" path).
  // For an API request, the same key with different nodes is a client mistake.
  const existing = await loadOrchestration(deps.ddb, deps.orchestrationTable, orchestrationId);
  if (existing) {
    if (!sameNodeSet(existing.children, v.nodes)) {
      return errorResponse(409, ErrorCode.DUPLICATE_TASK,
        'This Idempotency-Key was already used for a different graph.', requestId);
    }
    return successResponse(200, { orchestration_id: orchestrationId, repo, nodes: toView(existing.children) }, requestId);
  }

  const releaseContext: OrchestrationReleaseContext = {
    platform_user_id: ctx.userId,
    // No issue tracker behind this graph: channelForSource('api') has no adapter,
    // so the reconciler skips panel/comment feedback and only gates and releases.
    channel_source: 'api',
  };

  const discovery = await discoverOrchestration({
    ddb: deps.ddb,
    tableName: deps.orchestrationTable,
    parentIssueRef: parentRef,
    credentialsRef: ctx.userId,
    repo,
    now: deps.now(),
    releaseContext,
    graphSource: declarativeGraphSource(v.nodes),
  });

  if (discovery.kind === 'rejected') {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, discovery.message, requestId);
  }
  if (discovery.kind !== 'seeded') {
    // 'error' (store write failed). 'single_task' and 'extended' cannot happen:
    // nodes is non-empty and the replay check above ran first.
    logger.error('Task graph was not seeded', { orchestration_id: orchestrationId, kind: discovery.kind, request_id: requestId });
    return errorResponse(500, ErrorCode.INTERNAL_ERROR, 'Could not store the task graph. Retry with the same Idempotency-Key.', requestId);
  }

  // Release layer 0, exactly as the Jira processor does after a seed.
  const snapshot = await loadOrchestration(deps.ddb, deps.orchestrationTable, orchestrationId);
  if (!snapshot) {
    return errorResponse(500, ErrorCode.INTERNAL_ERROR, 'Task graph stored but could not be read back.', requestId);
  }
  const now = deps.now();
  const budget = deps.userConcurrencyTable
    ? await readConcurrencyBudget(deps.ddb, deps.userConcurrencyTable, ctx.userId, deps.maxConcurrentPerUser ?? 10)
    : undefined;
  const results = await releaseReadyChildren(
    deps.ddb,
    deps.orchestrationTable,
    snapshot.children,
    snapshot.meta.release_context,
    deps.createTaskCore,
    now,
    snapshot.children,
    'main',
    budget,
  );
  await applyTerminalCreateFailures(deps.ddb, deps.orchestrationTable, orchestrationId, snapshot.children, results, now);

  const fresh = await loadOrchestration(deps.ddb, deps.orchestrationTable, orchestrationId);
  logger.info('Task graph created', {
    orchestration_id: orchestrationId,
    node_count: discovery.childCount,
    roots: discovery.rootSubIssueIds,
    request_id: requestId,
  });
  return successResponse(201, {
    orchestration_id: orchestrationId,
    repo,
    nodes: toView((fresh ?? snapshot).children),
  }, requestId);
}
