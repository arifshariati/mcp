/**
 * Several MCP servers in one application: a `McpModule` for each, with its own `path` and `include`. On every HTTP
 * platform, each serves its own primitives and its own protected resource metadata, and a clash of paths or metadata
 * gets a warning. The test client and stdio pick a server by its module.
 */
import { PassThrough } from 'node:stream';
import {
  Injectable,
  Logger,
  Module,
  UnauthorizedException,
  VersioningType,
  type INestApplication,
  type Type,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { McpModule, McpStdioServer, Tool, type McpModuleRootOptions, type McpTokenVerifier } from '../lib/index.js';
import { connectMcpClient } from '../lib/testing/index.js';
import { adapters, createApp, urlOf } from './support/adapters.js';
import { connect, eras, text } from './support/clients.js';
import { challengeOf, legacyRequest } from './support/raw.js';

@Injectable()
class CatalogTools {
  @Tool({ description: 'Lists the products' })
  browse() {
    return 'browsed';
  }
}

@Injectable()
class RefundTools {
  @Tool({ description: 'Refunds an order' })
  refund() {
    return 'refunded';
  }
}

@Module({ providers: [CatalogTools] })
class CatalogModule {}

@Module({ providers: [RefundTools] })
class RefundModule {}

class Verifier implements McpTokenVerifier {
  constructor(private readonly resource: string) {}

  async verifyAccessToken(token: string) {
    if (token !== 'valid') {
      throw new UnauthorizedException();
    }
    return {
      token,
      clientId: 'client',
      scopes: [],
      expiresAt: Math.floor(Date.now() / 1000) + 60,
      resource: new URL(this.resource),
    };
  }
}

const ORIGIN = 'https://shop.example.com';
const ISSUER = 'https://auth.example.com';
const ROOT = '/.well-known/oauth-protected-resource';

const authFor = (resource: string) => ({
  verifier: new Verifier(resource),
  resource,
  authorizationServers: [ISSUER],
});

/** An application with a "store" server and an "admin" one. */
function shop(store: Partial<McpModuleRootOptions> = {}, admin: Partial<McpModuleRootOptions> = {}) {
  const StoreMcp = McpModule.forRoot({ name: 'store', version: '1.0.0', include: [CatalogModule], ...store });
  const AdminMcp = McpModule.forRoot({
    name: 'admin',
    version: '1.0.0',
    path: 'admin/mcp',
    include: [RefundModule],
    ...admin,
  });
  @Module({ imports: [StoreMcp, AdminMcp, CatalogModule, RefundModule] })
  class ShopModule {}
  return { ShopModule, StoreMcp, AdminMcp };
}

const compile = (module: Type<unknown>) => Test.createTestingModule({ imports: [module] }).compile();

describe.each(adapters.map((adapter) => adapter.name))('several servers on %s', (adapter) => {
  let app: INestApplication | undefined;
  let warnings: string[];
  /** The `resource` of the protected resource metadata at `path`. */
  const resourceAt = async (path: string) => {
    const response = await fetch(await urlOf(app!, path));
    expect(response.status).toBe(200);
    return ((await response.json()) as { resource: string }).resource;
  };

  beforeEach(() => {
    warnings = [];
    vi.spyOn(Logger.prototype, 'warn').mockImplementation((message) => void warnings.push(String(message)));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    app = undefined;
  });

  it.each(eras)('each serve their own primitives at their own path, to a %s client', async (era) => {
    app = await createApp(adapter, shop().ShopModule);
    const store = await connect(await urlOf(app), era);
    const admin = await connect(await urlOf(app, '/admin/mcp'), era);

    expect(store.getServerVersion()?.name).toBe('store');
    expect((await store.listTools()).tools.map(({ name }) => name)).toEqual(['browse']);
    expect(text(await store.callTool({ name: 'browse', arguments: {} }))).toBe('browsed');
    await expect(store.callTool({ name: 'refund', arguments: {} })).rejects.toThrow('refund');

    expect(admin.getServerVersion()?.name).toBe('admin');
    expect((await admin.listTools()).tools.map(({ name }) => name)).toEqual(['refund']);
    expect(text(await admin.callTool({ name: 'refund', arguments: {} }))).toBe('refunded');

    await store.close();
    await admin.close();
  });

  it('each have their own protected resource metadata, and the first has the root location', async () => {
    const { ShopModule } = shop({ auth: authFor(`${ORIGIN}/mcp`) }, { auth: authFor(`${ORIGIN}/admin/mcp`) });
    app = await createApp(adapter, ShopModule);

    for (const path of ['/mcp', '/admin/mcp']) {
      const refused = await legacyRequest(await urlOf(app, path), 'tools/list');
      expect(refused.status).toBe(401);
      expect(challengeOf(refused)?.resource_metadata).toBe(`${ORIGIN}${ROOT}${path}`);
      expect(await resourceAt(`${ROOT}${path}`)).toBe(`${ORIGIN}${path}`);

      const client = await connect(await urlOf(app, path), 'modern', { authorization: 'Bearer valid' });
      expect((await client.listTools()).tools).toHaveLength(1);
      await client.close();
    }
    expect(await resourceAt(ROOT)).toBe(`${ORIGIN}/mcp`);
    expect(warnings).toEqual([]);
  });

  it('leave the root location to the only one with `auth`', async () => {
    app = await createApp(adapter, shop({}, { auth: authFor(`${ORIGIN}/admin/mcp`) }).ShopModule);
    expect(await resourceAt(ROOT)).toBe(`${ORIGIN}/admin/mcp`);
    expect(await resourceAt(`${ROOT}/admin/mcp`)).toBe(`${ORIGIN}/admin/mcp`);
  });

  it.each([
    ['first', ORIGIN, `${ORIGIN}/admin/mcp`],
    ['last', `${ORIGIN}/mcp`, ORIGIN],
  ])('leave the root location to the one whose resource it belongs to, when it comes %s', async (_, store, admin) => {
    app = await createApp(adapter, shop({ auth: authFor(store) }, { auth: authFor(admin) }).ShopModule);
    expect(await resourceAt(ROOT)).toBe(ORIGIN);
    expect(warnings).toEqual([]);
  });

  it('may share a resource, and its metadata', async () => {
    app = await createApp(adapter, shop({ auth: authFor(ORIGIN) }, { auth: authFor(ORIGIN) }).ShopModule);
    expect(await resourceAt(ROOT)).toBe(ORIGIN);
    expect(warnings).toEqual([]);
  });

  it('warn of different metadata for one location, where the first keeps its own', async () => {
    const { ShopModule } = shop({ auth: authFor(`${ORIGIN}/mcp`) }, { auth: authFor('https://admin.example.com/mcp') });
    app = await createApp(adapter, ShopModule);
    expect(await resourceAt(`${ROOT}/mcp`)).toBe(`${ORIGIN}/mcp`);
    expect(warnings).toEqual([
      expect.stringContaining(`The MCP servers "store" and "admin" have different OAuth metadata for ${ROOT}/mcp`),
    ]);
  });

  it.each(['mcp', '/mcp/'])('are not both served at one path (%s): a warning, or a failure on fastify', async (path) => {
    const start = createApp(adapter, shop({}, { path }).ShopModule);
    if (adapter === 'fastify') {
      await expect(start.then((started) => (app = started))).rejects.toThrow('already declared for route');
      return;
    }
    app = await start;
    expect(warnings).toEqual([
      expect.stringContaining(`The MCP servers "store" and "admin" have the same \`path\`, "${path}"`),
    ]);
    const client = await connect(await urlOf(app), 'modern');
    expect(client.getServerVersion()?.name).toBe('store');
    await client.close();
  });

  it('may share a path in different versions of the API', async () => {
    const { ShopModule } = shop({ endpointVersion: '1' }, { path: 'mcp', endpointVersion: '2' });
    app = await createApp(adapter, ShopModule, {
      setup: (created) => void created.enableVersioning({ type: VersioningType.URI }),
    });
    for (const [path, name] of [['/v1/mcp', 'store'], ['/v2/mcp', 'admin']]) {
      const client = await connect(await urlOf(app, path), 'modern');
      expect(client.getServerVersion()?.name).toBe(name);
      await client.close();
    }
    expect(warnings).toEqual([]);
  });
});

describe('picking one of several servers', () => {
  it('connects the test client to it', async () => {
    const { ShopModule, StoreMcp, AdminMcp } = shop();
    const app = await compile(ShopModule);
    for (const [server, name, tool] of [[StoreMcp, 'store', 'browse'], [AdminMcp, 'admin', 'refund']] as const) {
      const client = await connectMcpClient(app, { server });
      expect(client.getServerVersion()?.name).toBe(name);
      expect((await client.listTools()).tools.map((entry) => entry.name)).toEqual([tool]);
      await client.close();
    }
    await app.close();
  });

  it('is left to the test: the client does not guess', async () => {
    const app = await compile(shop().ShopModule);
    await expect(connectMcpClient(app)).rejects.toThrow('the application has several MCP servers');
    await app.close();
  });

  it('serves it over stdio, with app.select()', async () => {
    const { ShopModule, StoreMcp, AdminMcp } = shop({ path: false }, { path: false });
    const app = await (await compile(ShopModule)).init();
    for (const [server, tool] of [[StoreMcp, 'browse'], [AdminMcp, 'refund']] as const) {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const served = app.select(server).get(McpStdioServer, { strict: true }).listen({ stdin, stdout });
      const answer = new Promise<string>((resolve) => stdout.once('data', (chunk) => resolve(String(chunk))));
      const _meta = {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      };
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta } })}\n`);
      expect(JSON.parse(await answer).result.tools.map((entry: { name: string }) => entry.name)).toEqual([tool]);
      stdin.end();
      await served;
    }
    await app.close();
  });
});
