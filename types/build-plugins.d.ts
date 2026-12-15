export declare function importMetaUrlPlugin(): {
    name: string;
    load(pathname: any): any;
};
export declare function filterPlatformPlugin(): {
    name: string;
    buildStart(build: any): void;
};
export declare function updateStatePlugin(scriptState: any, platform: any, initPromiseResolve: any, verbose: any): {
    name: string;
    buildStart(): void;
    buildEnd(err: any): Promise<void>;
    generateBundle(_options: any, bundle: any, _isWrite: any): Promise<void>;
};
//# sourceMappingURL=build-plugins.d.ts.map