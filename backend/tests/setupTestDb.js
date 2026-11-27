import http from 'node:http';
import { before, after } from 'node:test';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectDatabase, disconnectDatabase } from '../src/config/database.js';

const BLOCKED_FETCH_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6697, 10080,
]);

export async function createSafeTestServer(expressApp) {
  while (true) {
    const server = http.createServer(expressApp);
    const addr = await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve(server.address()));
    });
    if (addr?.port && !BLOCKED_FETCH_PORTS.has(addr.port)) {
      return { server, baseUrl: `http://127.0.0.1:${addr.port}/api` };
    }
    await new Promise((resolve) => server.close(resolve));
  }
}

export async function createTestAuthSession() {
  return {
    user: { id: null },
    token: null,
    authHeaders: {},
    authFetch: (url, options = {}) => fetch(url, options),
  };
}

export async function createAuthenticatedTestServer(expressApp) {
  const { server, baseUrl } = await createSafeTestServer(expressApp);
  const session = await createTestAuthSession();
  return {
    server,
    baseUrl,
    ...session,
  };
}

let mongod = null;
let testUri = null;

export function getTestMongoUri() {
  return testUri;
}

before(async () => {
  mongod = await MongoMemoryServer.create({
    instance: {
      launchTimeout: 60000,
    },
  });
  testUri = mongod.getUri();
  await connectDatabase(testUri);
});

after(async () => {
  await disconnectDatabase();
  if (mongod) {
    await mongod.stop();
  }
});
