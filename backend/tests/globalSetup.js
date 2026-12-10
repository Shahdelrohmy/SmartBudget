import { MongoMemoryServer } from 'mongodb-memory-server';

let mongo;

export async function setup({ provide }) {
  // Optional: point tests at an already-running MongoDB-compatible server
  // (e.g. when the mongod binary can't be downloaded).
  if (process.env.TEST_MONGODB_URI) {
    provide('mongoUri', process.env.TEST_MONGODB_URI);
    return;
  }
  mongo = await MongoMemoryServer.create();
  provide('mongoUri', mongo.getUri('smartbudget-test'));
}

export async function teardown() {
  await mongo?.stop();
}
