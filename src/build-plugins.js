import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

/**
 * Node-only plugin, replace `import.meta.url` with pathname of the file
 * in target filesystem
 */
export function importMetaUrlPlugin() {
  return {
    name: 'import-meta-url',
    // @important: this plugin is installed only for node builds
    load(pathname) {
      // `pathname` is absolute and then relies on the server filesystem.
      // We need to make it dynamic according `process.cwd()` so that
      // clients can tap into their own filesystem.
      const localUrl = url.pathToFileURL(pathname).href;
      const dynamicUrl = `'${localUrl.replace(process.cwd(), '\' + process.cwd() + \'')}'`;

      let code = fs.readFileSync(pathname, 'utf8');
      code = code.replace(/\bimport\.meta\.url\b/g, dynamicUrl);

      return code;
    },
  };
}


// Update state plugin utilities
const kPendingBuildInfos = Symbol('sw:plugin:scripting:script-state-pending-build-infos');

// Commit both node and browser build at once in the shared state
// This is important at startup for DX, but on next calls with
async function tryApplyPendingBuild(scriptState, _platform) {
  const pendingBuildInfos = scriptState[kPendingBuildInfos];

  // if both pending build are either null or string, build is finished for this script
  if (pendingBuildInfos.nodeBuild !== undefined
    && pendingBuildInfos.browserBuild !== undefined) {
    // reset pending infos for next call
    scriptState[kPendingBuildInfos] = {
      nodeBuild: undefined,
      browserBuild: undefined,
      buildError: null,
    };

    // update state at once
    await scriptState.set({
      nodeBuild: pendingBuildInfos.nodeBuild,
      browserBuild: pendingBuildInfos.browserBuild,
      buildError: pendingBuildInfos.buildError,
      runtimeError: null, // reset runtime error
    });

    return true;
  }

  return false;
}

function assumeNullScript(code) {
  if (code.length === 0) {
    return true;
  }

  if (code === 'export{};') {
    return true;
  }

  return false;
}

function buildKey(platform) {
  return `${platform}Build`;
}


// must be executed before `filterPlatformPlugin`
export function initStatePlugin(scriptState) {
  return {
    name: `init-state`,
    buildStart() {
      if (!scriptState[kPendingBuildInfos]) {
        // state is private, we can safely monkey patch it
        scriptState[kPendingBuildInfos] = {
          nodeBuild: undefined,
          browserBuild: undefined,
          buildError: null,
        };
      }
    },
  };
}

export function filterPlatformPlugin(scriptState, platform) {
  return {
    name: `filter-platform`,
    transform(code, id) {
      if (path.join(process.cwd(), scriptState.get('filename')) === id) {
        const content = fs.readFileSync(id, 'utf8');
        const firstLine = content.split(/\r?\n/)[0];
        const results = /target:\s(node|browser|none)/.exec(firstLine);

        if (results !== null) {
          const target = results[1];

          if (target === 'none' || target !== platform) {
            // skip further processing
            return `// skipping target: ${platform}`;
          } else if (target === platform) {
            // If the script has a target, it can be rebuilt alone (pipeline is not
            // executed for the ignored target) when one of its dependency changes.
            // In this case the other target stays undefined and pending build is
            // never committed. To overcome this, we just park the other target as
            // null now
            const other = platform === 'node' ? 'browser' : 'node';
            scriptState[kPendingBuildInfos][buildKey(other)] = null;
          }
        }
      }
    },
  };
}

export function updateStatePlugin(scriptState, platform, initPromiseResolve, verbose) {
  return {
    name: `update-state`,
    async buildEnd(err) {
      if (err) {
        console.error(err.message);

        scriptState[kPendingBuildInfos].buildError = err.message;
        scriptState[kPendingBuildInfos][buildKey(platform)] = null;

        await tryApplyPendingBuild(scriptState, platform);
        initPromiseResolve();
      }
    },
    async generateBundle(_options, bundle, _isWrite) {
      for (let name in bundle) {
        const code = bundle[name].code;
        // empty file or skipped due to platform
        if (assumeNullScript(code)) {
          scriptState[kPendingBuildInfos][buildKey(platform)] = null;

          if (verbose) {
            console.log(`- skipped script "${scriptState.get('name')}" for platform ${platform}`);
          }
        } else {
          scriptState[kPendingBuildInfos][buildKey(platform)] = code;

          if (verbose) {
            console.log(`+ bundled script "${scriptState.get('name')}" for platform "${platform}"`);
          }
        }

        await tryApplyPendingBuild(scriptState, platform);
        initPromiseResolve();
      }
    },
  };
}
