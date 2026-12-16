import { describe, it, beforeEach, afterEach } from 'node:test';
import path from 'node:path';
import fs from 'node:fs';

import { Client } from '@soundworks/core/client.js';
import { Server } from '@soundworks/core/server.js';
import { assert } from 'chai';

import ClientPluginScripting from '../src/ClientPluginScripting.js';
import ServerPluginScripting from '../src/ServerPluginScripting.js';
import {
  kGetNodeBuild,
  kGetBrowserBuild,
} from '../src/SharedScript.js';

const staticScripts = path.join(process.cwd(), 'tests', 'static-scripts');

const config = {
  app: {
    name: 'test-plugin-scripting',
    clients: {
      test: { runtime: 'node' },
    },
  },
  env: {
    port: 8080,
    serverAddress: '127.0.0.1',
    useHttps: false,
    verbose: false,
  },
  role: 'test',
};

describe(`ClientPluginScripting`, () => {
  let server = null;
  let serverPlugin = null;

  beforeEach(async () => {
    server = new Server(config);
    server.pluginManager.register('scripting', ServerPluginScripting, { verbose: false });
    await server.start();
    serverPlugin = await server.pluginManager.get('scripting');
  });

  afterEach(async () => {
    await server.stop();
  });

  describe(`# [private] async plugin.start()`, () => {
    it(`should be ready after client.init()`, async () => {
      await serverPlugin.switch(staticScripts);

      const client = new Client(config);
      client.pluginManager.register('scripting', ClientPluginScripting);

      await client.init();

      const plugin = await client.pluginManager.get('scripting');
      // internals are up to date
      assert.isAbove(plugin.getList().length, 0);

      // need to clean chokidat listeners
      await client.start();
      await client.stop();
    });
  });

  describe('# plugin.attach(name) -> Script', () => {
    it('should throw if script name is not a string', async () => {
      await serverPlugin.switch({ dirname: staticScripts });

      const client = new Client(config);
      client.pluginManager.register('scripting', ClientPluginScripting);

      await client.start();

      const plugin = await client.pluginManager.get('scripting');

      let errored = false;
      try {
        await plugin.attach(null);
      } catch (err) {
        console.log(err.message);
        errored = true;
      }

      await client.stop();

      if (!errored) {
        assert.fail('should have thrown');
      }
    });

    it('should throw if script does not exists', async () => {
      await serverPlugin.switch({ dirname: staticScripts });

      const client = new Client(config);
      client.pluginManager.register('scripting', ClientPluginScripting);

      await client.start();

      const plugin = await client.pluginManager.get('scripting');

      let errored = false;
      try {
        await plugin.attach('does-not-exists.js');
      } catch (err) {
        console.log(err.message);
        errored = true;
      }

      await client.stop();

      if (!errored) {
        assert.fail('should have thrown');
      }
    });

    it('should return a script instance', async () => {
      await serverPlugin.switch({ dirname: staticScripts });

      const client = new Client(config);
      client.pluginManager.register('scripting', ClientPluginScripting);
      await client.start();

      const plugin = await client.pluginManager.get('scripting');
      const script = await plugin.attach('export-default.js');
      // assert.equal(script instanceof Script, true); // does not work for whatever reason
      assert.equal(script.name, 'export-default.js');
      assert.isNotNull(script[kGetBrowserBuild]);
      assert.isNotNull(script[kGetNodeBuild]);

      await client.stop();
    });

    it('should be able to filter build target from the script', async () => {
      // reset initial content
      const pathname = path.join(import.meta.dirname, 'static-scripts', 'filter-platform.js');
      const initialContent = `export default 'coucou';`;
      fs.writeFileSync(pathname, initialContent);

      await serverPlugin.switch({ dirname: staticScripts });

      const client = new Client(config);
      client.pluginManager.register('scripting', ClientPluginScripting);
      await client.start();

      const plugin = await client.pluginManager.get('scripting');
      const script = await plugin.attach('filter-platform.js');

      let testCase = 0;

      const { promise, resolve } = Promise.withResolvers();

      script.onUpdate(async updates => {
        switch (testCase) {
          // isomorphic
          case 0: {
            assert.isNotNull(updates.browserBuild, `test case: ${testCase}, browserBuild should not be null`);
            assert.isNotNull(updates.nodeBuild, `test case: ${testCase}, nodeBuild should not be null`);

            // prepare test case 1
            testCase = 1;
            const newContent = `// target: node\n${initialContent}`;
            fs.writeFileSync(pathname, newContent);
            // resolve();
            break;
          }
          // node-only
          case 1: {
            assert.isNull(updates.browserBuild, `test case: ${testCase}, browserBuild should be null`);
            assert.isNotNull(updates.nodeBuild, `test case: ${testCase}, nodeBuild should not be null`);

            // prepare test case 2
            testCase = 2;
            const newContent = `// target: browser\n${initialContent}`;
            fs.writeFileSync(pathname, newContent);
            break;
          }
          // browser-only
          case 2: {
            assert.isNotNull(updates.browserBuild, `test case: ${testCase}, browserBuild should not be null`);
            assert.isNull(updates.nodeBuild, `test case: ${testCase}, nodeBuild should be null`);

            // prepare test case 3
            testCase = 3;
            const newContent = `// target: none\n${initialContent}`;
            fs.writeFileSync(pathname, newContent);
            break;
          }
          // target none
          case 3: {
            assert.isNull(updates.browserBuild, `test case: ${testCase}, browserBuild should be null`);
            assert.isUndefined(updates.nodeBuild, `test case: ${testCase}, nodeBuild should not be in updates, already null`);

            // reset content for next test
            fs.writeFileSync(pathname, initialContent);
            resolve();
          }
        }
      }, true);

      return promise;
    });

    it('script with initial target should be updated', async () => {
      const pathname = path.join(import.meta.dirname, 'static-scripts', 'node-only.js');
      const initialContent = `\
// target: node
export const ok = true;
      `;
      // reset initial content
      fs.writeFileSync(pathname, initialContent);

      await serverPlugin.switch({ dirname: staticScripts });

      const client = new Client(config);
      client.pluginManager.register('scripting', ClientPluginScripting);
      await client.start();

      const plugin = await client.pluginManager.get('scripting');
      const script = await plugin.attach('node-only.js');

      let testCase = 0;

      const { promise, resolve } = Promise.withResolvers();

      script.onUpdate(async updates => {
        switch (testCase) {
          // isomorphic
          case 0: {
            assert.isNull(updates.browserBuild, `test case ${testCase}: browserBuild should be null`);
            assert.isNotNull(updates.nodeBuild, `test case ${testCase}: nodeBuild should not be null`);
            const mod = await script.import();
            assert.equal(mod.ok, true);

            // prepare test case 1
            testCase = 1;
            const newContent = `\
// target: node
export const ok = false;
            `;
            fs.writeFileSync(pathname, newContent);
            break;
          }
          // node-only
          case 1: {
            assert.isUndefined(updates.browserBuild, `test case ${testCase}: browserBuild should not be in updates, already null`);
            assert.isNotNull(updates.nodeBuild, `test case ${testCase}: nodeBuild should not be null`);
            const mod = await script.import();
            assert.equal(mod.ok, false);

            // prepare test case 2
            testCase = 2;
            const newContent = `\
export const ok = true;
            `;
            fs.writeFileSync(pathname, newContent);
            break;
          }
          // browser-only
          case 2: {
            assert.isNotNull(updates.browserBuild, `test case ${testCase}: browserBuild should not be null`);
            assert.isNotNull(updates.nodeBuild, `test case ${testCase}: nodeBuild should not be null`);
            const mod = await script.import();
            assert.equal(mod.ok, true);

            // reset content for next test
            fs.writeFileSync(pathname, initialContent);
            resolve();
            break;
          }
        }
      }, true);

      return promise;
    });
  });

  describe('# plugin.setScriptingContext(ctx) | globalThis.getScriptingContext()', () => {
    it(`should update global context`, async () => {
      const client = new Client(config);
      client.pluginManager.register('scripting', ClientPluginScripting);
      await client.start();

      const plugin = await client.pluginManager.get('scripting');
      class Test {};
      const ctx = {
        coucou: 42,
        test: new Test(),
      };

      plugin.setGlobalScriptingContext(ctx);
      const res = globalThis.getGlobalScriptingContext();

      assert.deepEqual(res, ctx);

      await client.stop();
    });
  });
});


