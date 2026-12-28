/**
 * The SDK's Tasks extension, given to the module's `extensions`: a tool answers with the handle `tasks.create()`
 * returns, and an SDK client that declares the extension polls the task until it is done.
 */
import { Injectable, Module, type INestApplication } from '@nestjs/common';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { TasksClientExtension } from '@modelcontextprotocol/client/ext/tasks';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { InMemoryTaskStore, TasksExtension } from '@modelcontextprotocol/server/ext/tasks';
import * as z from 'zod';
import { McpModule, Tool, type McpContext } from '../lib/index.js';
import { createApp, urlOf } from './support/adapters.js';

const store = new InMemoryTaskStore();
const tasks = new TasksExtension(store);

/** Creates a task, finishes it with `result` in the background, and returns its handle. */
async function startTask(ctx: McpContext, result: CallToolResult) {
  const task = await tasks.create(ctx.server, { pollIntervalMs: 10 });
  void store.handle(task.taskId).complete(result);
  return task;
}

const report = { content: [{ type: 'text' as const, text: 'the report' }] };
const count = { content: [{ type: 'text' as const, text: '{"pages":3}' }], structuredContent: { pages: 3 } };

@Injectable()
class ReportTools {
  @Tool({ description: 'Builds a report' })
  report(_input: unknown, ctx: McpContext) {
    return startTask(ctx, report);
  }

  @Tool({ description: 'Counts the pages of a report', outputSchema: z.object({ pages: z.number() }) })
  count(_input: unknown, ctx: McpContext) {
    return startTask(ctx, count);
  }
}

@Module({
  imports: [McpModule.forRoot({ name: 'reports', version: '1.0.0', extensions: [tasks] })],
  providers: [ReportTools],
})
class ReportsModule {}

describe('a tool that answers with a task', () => {
  const extension = new TasksClientExtension();
  let app: INestApplication;
  let client: Client;

  beforeAll(async () => {
    app = await createApp('express', ReportsModule);
    client = new Client(
      { name: 'e2e', version: '1.0.0' },
      { extensions: [extension], versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    await client.connect(new StreamableHTTPClientTransport(await urlOf(app)));
  });

  afterAll(async () => {
    await client?.close();
    await app?.close();
  });

  it.each([
    ['report', report],
    ['count', count],
  ])('hands the client the task, which it polls for the result: %s', async (name, result) => {
    const outcome = await extension.callTool({ name, arguments: {} });
    if (outcome.kind !== 'task') {
      expect.fail(`expected a task, got ${JSON.stringify(outcome.result)}`);
    }
    expect(outcome.task).toMatchObject({ taskId: expect.any(String), status: 'working' });
    expect(await extension.waitFor(outcome.task.taskId)).toMatchObject({ status: 'completed', result });
  });
});
