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

import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { ulid } from 'ulid';
import { createTaskCore } from './shared/create-task-core';
import { createTaskGraphCore } from './shared/create-task-graph-core';
import { extractUserId } from './shared/gateway';
import { logger } from './shared/logger';
import { ErrorCode, errorResponse } from './shared/response';
import { makeDocClient } from './shared/ua';
import { parseBody } from './shared/validation';

const ddb = makeDocClient();
const ORCHESTRATION_TABLE = process.env.ORCHESTRATION_TABLE_NAME;
const USER_CONCURRENCY_TABLE = process.env.USER_CONCURRENCY_TABLE_NAME;
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT_TASKS_PER_USER ?? '10');

/**
 * POST /v1/task-graphs: create tasks that run one after another, with
 * dependencies (Cognito-authenticated). Body:
 *   { "repo": "owner/repo",
 *     "nodes": [ { "id": "add-column", "task_description": "..." },
 *                { "id": "add-endpoint", "task_description": "...", "depends_on": ["add-column"] } ] }
 * Each node becomes an ordinary task through createTaskCore when its turn comes,
 * so every node still passes onboarding, budget, guardrail and admission checks.
 */
export async function handler(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const requestId = ulid();
  try {
    const userId = extractUserId(event);
    if (!userId) {
      return errorResponse(401, ErrorCode.UNAUTHORIZED, 'Missing or invalid authentication.', requestId);
    }
    if (!ORCHESTRATION_TABLE) {
      return errorResponse(500, ErrorCode.INTERNAL_ERROR, 'Task graphs are not enabled in this deployment.', requestId);
    }
    const body = parseBody<unknown>(event.body);
    if (body === null) {
      return errorResponse(400, ErrorCode.VALIDATION_ERROR, 'Request body must be valid JSON.', requestId);
    }
    const idempotencyKey = event.headers['Idempotency-Key'] ?? event.headers['idempotency-key'];
    return await createTaskGraphCore(body, { userId, idempotencyKey: idempotencyKey ?? undefined }, {
      ddb,
      orchestrationTable: ORCHESTRATION_TABLE,
      createTaskCore,
      now: () => new Date().toISOString(),
      newKey: () => ulid(),
      ...(USER_CONCURRENCY_TABLE && { userConcurrencyTable: USER_CONCURRENCY_TABLE }),
      maxConcurrentPerUser: MAX_CONCURRENT,
    }, requestId);
  } catch (err) {
    logger.error('Failed to create task graph', { error: String(err), request_id: requestId });
    return errorResponse(500, ErrorCode.INTERNAL_ERROR, 'Internal server error.', requestId);
  }
}
