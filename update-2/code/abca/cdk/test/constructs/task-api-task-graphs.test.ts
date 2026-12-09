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

import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { TaskApi } from '../../src/constructs/task-api';

/** E1: POST /task-graphs exists only when the orchestration table is wired. */
function synth(withOrchestration: boolean): Template {
  const stack = new Stack(new App(), 'GraphStack');
  const table = (id: string, pk: string, sk?: string) => new dynamodb.Table(stack, id, {
    partitionKey: { name: pk, type: dynamodb.AttributeType.STRING },
    ...(sk && { sortKey: { name: sk, type: dynamodb.AttributeType.STRING } }),
  });
  new TaskApi(stack, 'TaskApi', {
    taskTable: table('TaskTable', 'task_id'),
    taskEventsTable: table('TaskEventsTable', 'task_id', 'event_id'),
    userConcurrencyTable: table('UserConcurrencyTable', 'user_id'),
    ...(withOrchestration && { orchestrationTable: table('OrchestrationTable', 'orchestration_id', 'sub_issue_id') }),
  });
  return Template.fromStack(stack);
}

function createTaskFn(template: Template): [string, any] {
  const fn = Object.entries(template.findResources('AWS::Lambda::Function'))
    .find(([id]) => id.startsWith('TaskApiCreateTaskFn'));
  expect(fn).toBeDefined();
  return fn!;
}

describe('TaskApi construct — task graphs (E1)', () => {
  test('no orchestration table -> no route and no function', () => {
    const template = synth(false);
    expect(createTaskFn(template)[1].Properties.Environment.Variables.ORCHESTRATION_TABLE_NAME).toBeUndefined();
    template.resourcePropertiesCountIs('AWS::ApiGateway::Resource', { PathPart: 'task-graphs' }, 0);
  });

  test('with the table -> Cognito-protected POST /task-graphs served by the create-task function, no new function', () => {
    const template = synth(true);
    template.hasResourceProperties('AWS::ApiGateway::Resource', { PathPart: 'task-graphs' });
    template.hasResourceProperties('AWS::ApiGateway::Method', {
      HttpMethod: 'POST',
      AuthorizationType: 'COGNITO_USER_POOLS',
      ResourceId: { Ref: Match.stringLikeRegexp('^TaskApitaskgraphs') },
    });
    const [fnId, fn] = createTaskFn(template);
    template.hasResourceProperties('AWS::ApiGateway::Method', {
      HttpMethod: 'POST',
      ResourceId: { Ref: Match.stringLikeRegexp('^TaskApitaskgraphs') },
      Integration: { Uri: { 'Fn::Join': ['', Match.arrayWith([{ 'Fn::GetAtt': [fnId, 'Arn'] }])] } },
    });
    expect(Object.keys(synth(true).findResources('AWS::Lambda::Function')))
      .toHaveLength(Object.keys(synth(false).findResources('AWS::Lambda::Function')).length);
    const env = fn.Properties.Environment.Variables;
    expect(env.ORCHESTRATION_TABLE_NAME).toBeDefined();
    expect(env.USER_CONCURRENCY_TABLE_NAME).toBeDefined();
    expect(env.MAX_CONCURRENT_TASKS_PER_USER).toBe('10');
  });
});
