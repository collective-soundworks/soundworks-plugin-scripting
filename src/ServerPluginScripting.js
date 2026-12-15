import { isString, isPlainObject } from '@ircam/sc-utils';
import { ServerPlugin } from '@soundworks/core/server.js';
import pluginFilesystem from '@soundworks/plugin-filesystem/server.js';

import { sanitizeScriptName, kScriptStore } from './utils.js';
import SharedScript from './SharedScript.js';

// same build stack @soundworks/build
import { watch } from 'rolldown';
import { default as swcPlugin } from 'unplugin-swc';

import {
  importMetaUrlPlugin,
  filterPlatformPlugin,
  updateStatePlugin,
} from './build-plugins.js';

if (!globalThis.getGlobalScriptingContext) {
  globalThis.getGlobalScriptingContext = function() {
    return globalThis[kScriptStore];
  };
}

const internalSchema = {
  nameList: {
    type: 'any',
    default: [],
  },
  nameIdMap: {
    type: 'any',
    default: [],
  },
};

const scriptSchema = {
  name: {
    type: 'string',
    default: null,
    nullable: true,
  },
  filename: {
    type: 'string',
    default: null,
    nullable: true,
  },
  browserBuild: {
    type: 'string',
    default: null,
    nullable: true,
    filterChange: false,
  },
  nodeBuild: {
    type: 'string',
    default: null,
    nullable: true,
    filterChange: false,
  },
  buildError: {
    type: 'any',
    default: null,
    nullable: true,
  },
  runtimeError: {
    type: 'any',
    default: null,
    nullable: true,
  },
};

/** @private */
export const kScriptInfosByName = Symbol('sw:plugin:scripting:script-infos-by-name');
/** @private */
export const kInternalState = Symbol('sw:plugin:scripting:internal-state');

/**
 * Server-side representation of the soundworks' scripting plugin.
 *
 * The constructor should never be called manually. The plugin will be
 * instantiated by soundworks when registered in the `pluginManager`
 *
 * Available options:
 * - `dirname` {String} - directory in which the script files are located
 *
 * If no option is given, for example before a user selects a project, the plugin
 * will stay idle until `switch` is called.
 *
 * [documentation](https://soundworks.dev/plugins/scripting.html)
 *
 * @example
 * server.pluginManager.register('scripting', ServerPluginScripting, { dirname });
 *
 * @extends {ServerPlugin}
 *
 */
export default class ServerPluginScripting extends ServerPlugin {
  #filesystem = null;
  #watchers = null;

  /** @hideconstructor */
  constructor(server, id, options) {
    super(server, id);

    /**
     * @type {object}
     * @property {string|null} [dirname=null] - Path to the directory in which the script are located
     * @property {boolean} [verbose=false]
     */
    this.options = Object.assign({
      dirname: null,
      verbose: false,
    }, options);

    // protected for testing purposes
    /** @private */
    this[kScriptInfosByName] = new Map(); // <name>, { state, pendingBuildInfos }
    /** @private */
    this[kInternalState] = null;

    this.server.pluginManager.register(`sw:plugin:${this.id}:filesystem`, pluginFilesystem);
    this.server.pluginManager.addDependency(this.id, `sw:plugin:${this.id}:filesystem`);

    this.server.stateManager.defineClass(`sw:plugin:${this.id}:internal`, internalSchema);
    this.server.stateManager.defineClass(`sw:plugin:${this.id}:script`, scriptSchema);
  }

  /** @private */
  async start() {
    this[kInternalState] = await this.server.stateManager.create(`sw:plugin:${this.id}:internal`);
    // use the private `getUnsafe` to bypass the server init check
    this.#filesystem = await this.server.pluginManager.unsafeGet(`sw:plugin:${this.id}:filesystem`);
    // script state are always updated from filesystem updates
    this.#filesystem.onUpdate(async ({ _tree, events }) => {
      if (!events) {
        return;
      }

      for (let { type, node } of events) {
        const name = sanitizeScriptName(node.relPath);

        // Note that script updates are handled by esbuild.watch
        switch (type) {
          case 'create': {
            await this.#parseTree(node);
            break;
          }
          case 'delete': {
            if (this[kScriptInfosByName].has(name)) {
              await this.#deleteScript(name);
            }
            break;
          }
        }

        await this.#updateInternalState();
      }
    });

    await this.switch(this.options.dirname);
  }

  /** @private */
  async stop() {
    await this.switch(null);
    // @todo - fixme, cf. https://github.com/collective-soundworks/soundworks/issues/119
    // await this[kInternalState].delete();
  }

  /**
   * Instance of the underlying filesystem plugin.
   */
  get filesystem() {
    return this.#filesystem;
  }

  /**
   * Returns the list of all available scripts.
   * @returns {Array}
   */
  getList() {
    return this[kInternalState].get('nameList');
  }

  /**
   * Return the SharedStateCollection of all the scripts underlying share states.
   * Provided for build and error monitoring purposes.
   * If you want a full featured Script instance, see `attach` instead.
   * @return {Promise<SharedStateCollection>}
   */
  getCollection() {
    return this.server.stateManager.getCollection(`sw:plugin:${this.id}:script`);
  }

  /**
   * Registers a global context object to be used in scripts. Note that the
   * context is store globally, so several scripting plugins running in parallel
   * will share the same underlying object. The global `getGlobalScriptingContext`
   * function will allow to retrieve the given object from within scripts.
   * @param {Object} ctx - Object to store in global context
   */
  setGlobalScriptingContext(ctx) {
    globalThis[kScriptStore] = ctx;
  }

  /**
   * Register callback to execute when a script is created or deleted.
   * @param {Function} callback - Callback function to execute
   * @param {boolean} [executeListener=false] - If true, execute the given
   *  callback immediately.
   * @return {Function} Function that unregister the listener when executed.
   */
  onUpdate(callback, executeListener = false) {
    return this[kInternalState].onUpdate(callback, executeListener);
  }

  /**
   * Switch the plugin to watch and use another directory
   * @param {String|Object} dirname - Path to the new directory. As a convenience
   *  to match the plugin filesystem API, an object containing the 'dirname' key
   *  can also be passed
   */
  async switch(dirname) {
    this.#clearWatchers();

    // support switch({ dirname }) API to match filesystem API
    if (isPlainObject(dirname)) {
      if (!('dirname' in dirname)) {
        throw new Error(`Cannot execute 'switch' on PluginScriptingServer: Invalid argument, argument should contain a "dirname" key`);
      }

      dirname = dirname.dirname;
    }

    if (!isString(dirname) && dirname !== null) {
      throw new Error(`Cannot execute 'switch' on PluginScriptingServer: "dirname" argument should be a string or null`);
    }

    this.options.dirname = dirname;

    for (let name of this[kScriptInfosByName].keys()) {
      await this.#deleteScript(name);
    }

    this[kScriptInfosByName].clear();

    this[kInternalState].set({
      nameList: [],
      nameIdMap: [],
    });

    await this.#filesystem.switch({ dirname });

    // allow plugin to be in some ideal state
    if (dirname === null) {
      return Promise.resolve();
    }

    // init all states from current tree
    await this.#parseTree(this.#filesystem.getTree());
    await this.#updateInternalState();
  }

  /**
   * Attach to a script.
   * @param {string} name - Name of the script
   * @return {Promise<SharedScript>} Promise that resolves on a new Script instance.
   */
  async attach(name) {
    try {
      name = sanitizeScriptName(name);
    } catch (err) {
      throw new Error(`Cannot execute 'attach' on PluginScriptingServer: ${err.message}`);
    }

    const nameIdMap = this[kInternalState].get('nameIdMap');
    const entry = nameIdMap.find(e => e.name === name);

    if (entry) {
      const state = await this.server.stateManager.attach(`sw:plugin:${this.id}:script`, entry.id);

      if (state.get('name') !== name) {
        throw new Error(`[debug] Inconsistent script name, attached to ${name}, found ${state.get('name')}`);
      }

      const script = new SharedScript(state);

      return Promise.resolve(script);
    } else {
      throw new Error(`Cannot execute 'attach' on PluginScriptingServer: script "${name}" does not exists`);
    }
  }


  /** @private */
  async #updateInternalState() {
    let nameList = [];
    let nameIdMap = [];

    for (let [name, state] of this[kScriptInfosByName].entries()) {
      nameList.push(name);
      nameIdMap.push({ name, id: state.id });
    }

    await this[kInternalState].set({ nameList, nameIdMap });
  }

  async #parseTree(node) {
    const javascriptNodes = this.#parseNode(node, []);

    await this.#buildWatcher(javascriptNodes);
    await this.#updateInternalState();
  }

  #parseNode(node, javascriptNodes) {
    if (node.type === 'directory') {
      for (let child of node.children) {
        this.#parseNode(child, javascriptNodes);
      }
    }

    if (node.type === 'file' && node.extension === '.js') {
      javascriptNodes.push(node);
    }

    return javascriptNodes;
  }

  #clearWatchers() {
    if (this.#watchers) {
      for (let watcher of Object.values(this.#watchers)) {
        watcher.close();
      }
    }

    this.#watchers = null;
  }

  async #buildWatcher(javascriptNodes) {
    this.#clearWatchers();

    // ensure the script state exists for each node in tree
    for (let node of javascriptNodes) {
      const name = sanitizeScriptName(node.relPath);
      const filename = node.path;

      if (!this[kScriptInfosByName].has(name)) {
        const state = await this.server.stateManager.create(`sw:plugin:${this.id}:script`, {
          name,
          filename,
        });

        this[kScriptInfosByName].set(name, state);
      }
    }

    // create 2 watchers for node and browser runtimes
    this.#watchers = {};
    const initPromises = [];

    for (let platform of ['browser', 'node']) {
      const config = [];

      for (let node of javascriptNodes) {
        const name = sanitizeScriptName(node.relPath);
        const filename = node.path;
        const verbose = this.options.verbose;

        if (!this[kScriptInfosByName].has(name)) {
          const state = await this.server.stateManager.create(`sw:plugin:${this.id}:script`, {
            name,
            filename,
          });

          this[kScriptInfosByName].set(name, state);
        }

        const scriptState = this[kScriptInfosByName].get(name);
        const { promise, resolve } = Promise.withResolvers();

        const options = {
          input: filename,
          platform,
          watch: {
            skipWrite: true,
          },
          output: {
            format: 'esm',
            sourcemap: 'inline',
            minify: true,
          },
          plugins: platform === 'node' ?
            [
              importMetaUrlPlugin(), // node only
              swcPlugin.rollup(),
              filterPlatformPlugin(),
              updateStatePlugin(scriptState, platform, resolve, verbose),
            ] :
            [
              swcPlugin.rollup(),
              filterPlatformPlugin(),
              updateStatePlugin(scriptState, platform, resolve, verbose),
            ]
        }

        config.push(options);
        initPromises.push(promise);
      }

      this.#watchers[platform] = watch(config);
      // cf. https://rolldown.rs/reference/Function.watch
      this.#watchers[platform].on('event', (event) => {
        if (event.code === 'BUNDLE_END') {
          event.result.close();
        }
      });
    }

    return Promise.all(initPromises);
  }

  /** @private */
  async #deleteScript(name) {
    const state = this[kScriptInfosByName].get(name);
    this[kScriptInfosByName].delete(name);

    await state.delete();
  }
}
