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
 * A small in-memory stand-in for the DynamoDB Document client, for tests that
 * need REAL conditional-write behaviour (who wins a race, what a replay does)
 * rather than a mock that returns canned answers.
 *
 * It understands only what the orchestration code sends: Get, Put, BatchWrite,
 * BatchGet, Query (on the table key or on a GSI hash key), and Update with
 * `SET a = :v, ...` / `REMOVE a, ...` and conditions built from `=`, `IN (...)`,
 * `attribute_exists`, `attribute_not_exists`, `AND`, `OR` and parentheses.
 * Anything else throws, so a test fails loudly instead of passing on a guess.
 *
 * Each call yields to the event loop first (`await Promise.resolve()`), so two
 * concurrent callers interleave at every DynamoDB call, as they would in AWS.
 * A single call is atomic, as a single DynamoDB request is.
 *
 * Commands arrive in the shape the tests' `jest.mock('@aws-sdk/lib-dynamodb')`
 * builds: `{ _type: 'Update', input }`.
 */

type Item = Record<string, unknown>;
interface Command { readonly _type: string; readonly input: Record<string, any> }

export interface TableKeySchema {
  readonly pk: string;
  readonly sk?: string;
  /** GSI name -> hash key attribute. */
  readonly indexes?: Record<string, string>;
}

export class ConditionalCheckFailed extends Error {
  public override readonly name = 'ConditionalCheckFailedException';
}

export class InMemoryDdb {
  private readonly tables = new Map<string, Map<string, Item>>();
  public readonly calls: Command[] = [];

  constructor(private readonly schemas: Record<string, TableKeySchema>) {}

  /** Every item of a table (copies). */
  items(table: string): Item[] {
    return [...(this.tables.get(table)?.values() ?? [])].map((i) => structuredClone(i));
  }

  put(table: string, item: Item): void {
    this.table(table).set(this.keyOf(table, item), structuredClone(item));
  }

  send = async (cmd: Command): Promise<any> => {
    await Promise.resolve();
    this.calls.push(cmd);
    const i = cmd.input;
    switch (cmd._type) {
      case 'Get': {
        const it = this.table(i.TableName).get(this.keyOf(i.TableName, i.Key));
        return { Item: it ? structuredClone(it) : undefined };
      }
      case 'Put': {
        const k = this.keyOf(i.TableName, i.Item);
        const cur = this.table(i.TableName).get(k);
        if (i.ConditionExpression && !evalCondition(i.ConditionExpression, cur, i.ExpressionAttributeValues, i.ExpressionAttributeNames)) {
          throw new ConditionalCheckFailed('condition failed');
        }
        this.table(i.TableName).set(k, structuredClone(i.Item));
        return {};
      }
      case 'BatchWrite': {
        for (const [table, reqs] of Object.entries(i.RequestItems as Record<string, any[]>)) {
          for (const r of reqs) {
            if (!r.PutRequest) throw new Error('InMemoryDdb: only PutRequest is supported in BatchWrite');
            this.table(table).set(this.keyOf(table, r.PutRequest.Item), structuredClone(r.PutRequest.Item));
          }
        }
        return { UnprocessedItems: {} };
      }
      case 'BatchGet': {
        const Responses: Record<string, Item[]> = {};
        for (const [table, req] of Object.entries(i.RequestItems as Record<string, any>)) {
          Responses[table] = (req.Keys as Item[])
            .map((k) => this.table(table).get(this.keyOf(table, k)))
            .filter((x): x is Item => !!x)
            .map((x) => structuredClone(x));
        }
        return { Responses };
      }
      case 'Query': return this.query(i);
      case 'Update': return this.update(i);
      default: throw new Error(`InMemoryDdb: unsupported command ${cmd._type}`);
    }
  };

  private table(name: string): Map<string, Item> {
    if (!this.schemas[name]) throw new Error(`InMemoryDdb: unknown table ${name}`);
    let t = this.tables.get(name);
    if (!t) { t = new Map(); this.tables.set(name, t); }
    return t;
  }

  private keyOf(table: string, item: Item): string {
    const s = this.schemas[table];
    if (!s) throw new Error(`InMemoryDdb: unknown table ${table}`);
    return JSON.stringify([item[s.pk], s.sk ? item[s.sk] : null]);
  }

  private query(i: Record<string, any>): any {
    const m = /^\s*(#?\w+)\s*=\s*(:\w+)\s*$/.exec(i.KeyConditionExpression ?? '');
    if (!m) throw new Error(`InMemoryDdb: unsupported KeyConditionExpression ${i.KeyConditionExpression}`);
    const attr = resolveName(m[1], i.ExpressionAttributeNames);
    const schema = this.schemas[i.TableName];
    const expected = i.IndexName ? schema.indexes?.[i.IndexName] : schema.pk;
    if (attr !== expected) throw new Error(`InMemoryDdb: query on ${attr} does not match key ${expected}`);
    const value = i.ExpressionAttributeValues[m[2]];
    let items = [...this.table(i.TableName).values()].filter((it) => it[attr] === value);
    if (i.Limit) items = items.slice(0, i.Limit);
    return { Items: items.map((x) => structuredClone(x)) };
  }

  private update(i: Record<string, any>): any {
    const t = this.table(i.TableName);
    const k = this.keyOf(i.TableName, i.Key);
    const cur = t.get(k);
    if (i.ConditionExpression && !evalCondition(i.ConditionExpression, cur, i.ExpressionAttributeValues, i.ExpressionAttributeNames)) {
      throw new ConditionalCheckFailed('condition failed');
    }
    const next: Item = { ...(cur ?? i.Key) };
    applyUpdate(i.UpdateExpression, next, i.ExpressionAttributeValues ?? {}, i.ExpressionAttributeNames);
    t.set(k, next);
    return { Attributes: structuredClone(next) };
  }
}

function resolveName(token: string, names?: Record<string, string>): string {
  if (token.startsWith('#')) {
    const n = names?.[token];
    if (!n) throw new Error(`InMemoryDdb: missing ExpressionAttributeNames for ${token}`);
    return n;
  }
  return token;
}

function applyUpdate(expr: string, item: Item, values: Record<string, unknown>, names?: Record<string, string>): void {
  const re = /\b(SET|REMOVE)\b/g;
  const parts: Array<{ kw: string; body: string }> = [];
  let m: RegExpExecArray | null;
  const marks: Array<{ kw: string; at: number; end: number }> = [];
  while ((m = re.exec(expr)) !== null) marks.push({ kw: m[1], at: m.index, end: re.lastIndex });
  if (marks.length === 0) throw new Error(`InMemoryDdb: unsupported UpdateExpression ${expr}`);
  marks.forEach((mk, idx) => parts.push({ kw: mk.kw, body: expr.slice(mk.end, marks[idx + 1]?.at ?? expr.length) }));
  for (const p of parts) {
    for (const clause of p.body.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (p.kw === 'SET') {
        const a = /^(#?\w+)\s*=\s*(:\w+)$/.exec(clause);
        if (!a) throw new Error(`InMemoryDdb: unsupported SET clause ${clause}`);
        if (!(a[2] in values)) throw new Error(`InMemoryDdb: missing value ${a[2]}`);
        item[resolveName(a[1], names)] = structuredClone(values[a[2]]);
      } else {
        delete item[resolveName(clause, names)];
      }
    }
  }
}

/** Recursive-descent evaluator for the condition subset described above. */
export function evalCondition(
  expr: string, item: Item | undefined, values: Record<string, unknown> = {}, names?: Record<string, string>,
): boolean {
  const tokens = expr.match(/\(|\)|,|=|<>|[#:]?\w+/g) ?? [];
  let pos = 0;
  const peek = (): string | undefined => tokens[pos];
  const next = (): string => {
    const t = tokens[pos++];
    if (t === undefined) throw new Error(`InMemoryDdb: unexpected end of ${expr}`);
    return t;
  };
  const expect = (t: string): void => { if (next() !== t) throw new Error(`InMemoryDdb: expected ${t} in ${expr}`); };
  const operand = (tok: string): unknown => (tok.startsWith(':') ? values[tok] : item?.[resolveName(tok, names)]);

  const primary = (): boolean => {
    const t = next();
    if (t === '(') { const v = orExpr(); expect(')'); return v; }
    if (t === 'attribute_exists' || t === 'attribute_not_exists') {
      expect('('); const attr = resolveName(next(), names); expect(')');
      const has = item !== undefined && item[attr] !== undefined;
      return t === 'attribute_exists' ? has : !has;
    }
    const left = operand(t);
    const op = next();
    if (op === '=') return left === operand(next());
    if (op === '<>') return left !== operand(next());
    if (op === 'IN') {
      expect('(');
      const opts: unknown[] = [operand(next())];
      while (peek() === ',') { next(); opts.push(operand(next())); }
      expect(')');
      return opts.includes(left);
    }
    throw new Error(`InMemoryDdb: unsupported operator ${op} in ${expr}`);
  };
  const andExpr = (): boolean => {
    let v = primary();
    while (peek() === 'AND') { next(); const r = primary(); v = v && r; }
    return v;
  };
  const orExpr = (): boolean => {
    let v = andExpr();
    while (peek() === 'OR') { next(); const r = andExpr(); v = v || r; }
    return v;
  };
  const result = orExpr();
  if (pos !== tokens.length) throw new Error(`InMemoryDdb: trailing tokens in ${expr}`);
  return result;
}
