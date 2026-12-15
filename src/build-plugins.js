import fs from 'node:fs';
import url from 'node:url';

// This plugin is installed only for node builds
export function importMetaUrlPlugin() {
  return {
    name: 'import-meta-url',
    load(pathname) {
      // `pathname` is absolute and then relies on the server filesystem.
      // We need to make it dynamic according `process.cwd()` so that
      // clients can tap into their own filesystem.
      const localUrl = url.pathToFileURL(pathname).href;
      const dynamicUrl = `'${localUrl.replace(process.cwd(), '\' + process.cwd() + \'')}'`;

      let code = fs.readFileSync(pathname, 'utf8');
      code = code.replace(/\bimport\.meta\.url\b/g, dynamicUrl);

      return code;
    }
  };
}

// export function resetStatePlugin(scriptState) {
//   return {
//     name: `filter-platform`,
//     buildStart(build) {
//       console.log('resetState');
//       const { pendingBuildInfos } = scriptState;

//       if (!pendingBuildInfos.resetCalled) {
//         pendingBuildInfos.nodeBuild = undefined;
//         pendingBuildInfos.browserBuild = undefined;
//         pendingBuildInfos.buildError = undefined;
//         pendingBuildInfos.resetCalled = true;
//       }
//     }
//   };
// }

export function filterPlatformPlugin() {
  return {
    name: `filter-platform`,
    buildStart(build) {
      const pathname = build.input[0];
      const content = fs.readFileSync(pathname, 'utf8');
      const firstLine = content.split(/\r?\n/)[0];
      const results = /target:\s(node|browser|none)/.exec(firstLine);

      if (results !== null) {
        const target = results[1];

        if (target === 'none' || target !== build.platform) {
          // skip further processing
          this.error({ message: `Skipping target: ${build.platform}` });
        }
      }
    }
  };
}



// Update state plugin utilities
const kPendingBuildInfos = Symbol('sw:plugin:scripting:script-state-pending-build-infos');

// Commit both node and browser build at once in the shared state
async function tryApplyPendingBuild(scriptState) {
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

export function updateStatePlugin(scriptState, platform, initPromiseResolve, verbose) {
  return {
    name: `update-state`,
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
    async buildEnd(err) {
      if (err) {
        // should rely on pluginCode, but it does not work...
        // https://rolldown.rs/reference/Interface.RolldownLog#plugincode
        const skipTargetFlag = /RolldownError: Skipping target/gm.test(err.message);
        const { pendingBuildInfos } = scriptState;

        if (!skipTargetFlag) { // real build error
          console.log(err.message);
          scriptState[kPendingBuildInfos].buildError = err.message;
        } else {
          if (verbose) {
            console.log(`- skipped script "${scriptState.get('name')}" for platform ${platform}`);
          }
        }

        scriptState[kPendingBuildInfos][`${platform}Build`] = null;

        await tryApplyPendingBuild(scriptState);
        initPromiseResolve();
      }
    },
    async generateBundle(options, bundle, isWrite) {
      for (let name in bundle) {
        if (verbose) {
          console.log(`> script "${scriptState.get('name')}" bundled for platform "${platform}"`);
        }

        scriptState[kPendingBuildInfos][`${platform}Build`] = bundle[name].code;

        await tryApplyPendingBuild(scriptState);
        initPromiseResolve();
      }
    }
  };
}
