const { TestEnvironment } = require('jest-environment-node');

const DISPATCHER = Symbol.for('undici.globalDispatcher.1');

/** The Gemini SDK needs Node's fetch dispatcher, which Jest's sandbox does not expose. */
module.exports = class NodeFetchEnvironment extends TestEnvironment {
  async setup() {
    await super.setup();
    new Headers(); // makes Node create the dispatcher
    this.global[DISPATCHER] = globalThis[DISPATCHER];
  }
};
