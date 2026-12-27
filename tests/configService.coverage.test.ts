import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { ConfigService, SETTING_DEFAULTS } from '../src/utils/configService';
import { parseAndValidateProjectConfig } from '../src/utils/projectConfigParser';

/** Point ConfigService at a real temp folder via a single workspace folder. */
function setWorkspaceFolder(fsPath: string | undefined): void {
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders =
        fsPath === undefined
            ? undefined
            : [{ uri: { fsPath }, name: 'ws', index: 0 }];
}

beforeEach(() => {
    ConfigService.clearCache();
    (ConfigService as unknown as { projectConfigCache: unknown }).projectConfigCache = null;
});

afterEach(() => {
    vi.restoreAllMocks();
    ConfigService.clearCache();
    (ConfigService as unknown as { projectConfigCache: unknown }).projectConfigCache = null;
    setWorkspaceFolder(undefined);
});

describe('ConfigService.get layering', () => {
    it('returns the SETTING_DEFAULTS default when nothing overrides it', () => {
        expect(ConfigService.get('commit.autoCommit')).toBe(false);
        expect(ConfigService.get('gitTimeout')).toBe(120);
        expect(ConfigService.get('provider.type')).toBe('gemini');
    });

    it('caches the resolved value (second read does not re-inspect)', () => {
        const getConfiguration = vi.spyOn(vscode.workspace, 'getConfiguration');
        ConfigService.get('commit.autoCommit');
        const callsAfterFirst = getConfiguration.mock.calls.length;
        ConfigService.get('commit.autoCommit');
        // Cache hit: no additional getConfiguration call.
        expect(getConfiguration.mock.calls).toHaveLength(callsAfterFirst);
    });

    it('prefers a project-config value over user/workspace settings', () => {
        (ConfigService as unknown as { projectConfigCache: unknown }).projectConfigCache = {
            commit: { autoCommit: true },
        };
        expect(ConfigService.get('commit.autoCommit')).toBe(true);
    });

    it('honors workspaceValue > globalValue > defaultValue ordering from inspect', () => {
        vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({
            get: <T>(_k: string, d?: T) => d,
            update: async () => undefined,
            inspect: <T>() => ({
                key: 'k',
                workspaceValue: 'codestral' as unknown as T,
                globalValue: 'openai' as unknown as T,
                defaultValue: 'gemini' as unknown as T,
            }),
        } as unknown as vscode.WorkspaceConfiguration);
        expect(ConfigService.get('provider.type')).toBe('codestral');
    });

    it('falls back to defaultValue when getConfiguration throws (catch path)', () => {
        vi.spyOn(vscode.workspace, 'getConfiguration').mockImplementation(() => {
            throw new Error('config explosion');
        });
        expect(ConfigService.get('commit.autoCommit')).toBe(false);
        expect(ConfigService.get('gitTimeout')).toBe(120);
    });
});

describe('ConfigService.isProjectOverridden', () => {
    it('is true when the project config pins the key', () => {
        (ConfigService as unknown as { projectConfigCache: unknown }).projectConfigCache = {
            commit: { autoCommit: true },
        };
        expect(ConfigService.isProjectOverridden('commit.autoCommit')).toBe(true);
    });

    it('is false when the project config does not pin the key', () => {
        (ConfigService as unknown as { projectConfigCache: unknown }).projectConfigCache = {};
        expect(ConfigService.isProjectOverridden('commit.autoCommit')).toBe(false);
    });

    it('handles a single-segment key', () => {
        (ConfigService as unknown as { projectConfigCache: unknown }).projectConfigCache = {
            gitTimeout: 5,
        };
        expect(ConfigService.isProjectOverridden('gitTimeout')).toBe(true);
        expect(ConfigService.isProjectOverridden('apiRequestTimeout')).toBe(false);
    });
});

describe('ConfigService.set', () => {
    function mockConfig(workspaceValue: unknown) {
        const update = vi.fn(async () => undefined);
        vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({
            get: <T>(_k: string, d?: T) => d,
            update,
            inspect: () => ({ key: 'k', workspaceValue }),
        } as unknown as vscode.WorkspaceConfiguration);
        return update;
    }

    it('writes to user settings when the workspace holds no value', async () => {
        const update = mockConfig(undefined);
        await ConfigService.set('commit.autoPush', false);
        expect(update).toHaveBeenCalledWith('commit.autoPush', false, vscode.ConfigurationTarget.Global);
    });

    it('writes to the workspace when it holds a value, which a user write would not beat', async () => {
        const update = mockConfig(true);
        await ConfigService.set('commit.autoPush', false);
        expect(update).toHaveBeenCalledWith('commit.autoPush', false, vscode.ConfigurationTarget.Workspace);
    });

    it('warns when the project config pins the key', async () => {
        (ConfigService as unknown as { projectConfigCache: unknown }).projectConfigCache = {
            commit: { autoPush: true },
        };
        mockConfig(undefined);
        const warn = vi.spyOn(vscode.window, 'showWarningMessage');
        await ConfigService.set('commit.autoPush', false);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('.commitsage/config.json'));
    });
});

describe('ConfigService.getProvider', () => {
    it('returns the configured provider when valid', () => {
        (ConfigService as unknown as { projectConfigCache: unknown }).projectConfigCache = {
            provider: { type: 'openai' },
        };
        expect(ConfigService.getProvider()).toBe('openai');
    });

    it('falls back to gemini for an unknown provider', () => {
        (ConfigService as unknown as { projectConfigCache: unknown }).projectConfigCache = {
            provider: { type: 'totally-made-up' },
        };
        expect(ConfigService.getProvider()).toBe('gemini');
    });
});

describe('ConfigService.getModel', () => {
    const cases: Array<[string, string, string]> = [
        ['gemini', 'gemini.model', 'auto'],
        ['openai', 'openai.model', 'gpt-6-luna'],
        ['codestral', 'codestral.model', 'codestral-latest'],
        ['ollama', 'ollama.model', 'llama3.2'],
        ['openrouter', 'openrouter.model', 'openrouter/free'],
        ['groq', 'groq.model', 'openai/gpt-oss-20b'],
        ['greenpt', 'greenpt.model', 'deepseek-v4.1-flash-1214'],
        ['anthropic', 'anthropic.model', 'claude-haiku-5-5'],
        ['deepseek', 'deepseek.model', 'deepseek-flash'],
        ['xai', 'xai.model', 'grok-4.3'],
        ['claudecode', 'claudecode.model', ''],
        ['custom', 'custom.model', ''],
    ];

    it.each(cases)('returns the %s model', (provider, _key, expected) => {
        (ConfigService as unknown as { projectConfigCache: unknown }).projectConfigCache = {
            provider: { type: provider },
        };
        expect(ConfigService.getModel()).toBe(expected);
    });
});

describe('ConfigService.dispose', () => {
    it('disposes registered disposables and clears caches without a watcher', () => {
        const dispose = vi.fn();
        (ConfigService as unknown as { disposables: vscode.Disposable[] }).disposables = [
            { dispose },
        ];
        (ConfigService as unknown as { projectConfigCache: unknown }).projectConfigCache = {
            commit: { autoCommit: true },
        };
        ConfigService.dispose();
        expect(dispose).toHaveBeenCalled();
        expect(
            (ConfigService as unknown as { projectConfigCache: unknown }).projectConfigCache,
        ).toBeNull();
    });

    it('disposes the project-config file watcher when present', () => {
        const watcherDispose = vi.fn();
        (ConfigService as unknown as {
            projectConfigFileWatcher: vscode.FileSystemWatcher | null;
        }).projectConfigFileWatcher = { dispose: watcherDispose } as unknown as vscode.FileSystemWatcher;
        ConfigService.dispose();
        expect(watcherDispose).toHaveBeenCalled();
        expect(
            (ConfigService as unknown as { projectConfigFileWatcher: unknown })
                .projectConfigFileWatcher,
        ).toBeNull();
    });
});

describe('ConfigService.initialize config listener', () => {
    it('clears cache on a commitSage change', async () => {
        let listener: ((e: unknown) => void) | undefined;
        vi.spyOn(vscode.workspace, 'onDidChangeConfiguration').mockImplementation(
            (l: (e: unknown) => void) => {
                listener = l;
                return { dispose: () => undefined };
            },
        );
        const ctx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        await ConfigService.initialize(ctx);
        // Prime the cache.
        ConfigService.get('commit.autoCommit');
        listener!({
            affectsConfiguration: (key: string) => key === 'commitSage',
        });
        // No throw; cache cleared internally.
        expect(ConfigService.get('commit.autoCommit')).toBe(false);
        ConfigService.dispose();
    });
});

describe('ConfigService.getProjectRootPath (multi-root)', () => {
    it('returns undefined when there are no workspace folders', () => {
        setWorkspaceFolder(undefined);
        expect(ConfigService.getProjectRootPath()).toBeUndefined();
    });

    it('returns the single folder path', () => {
        setWorkspaceFolder('/only/root');
        expect(ConfigService.getProjectRootPath()).toBe('/only/root');
    });

    it('prefers the folder owning the active editor in a multi-root workspace', () => {
        (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [
            { uri: { fsPath: '/rootA' }, name: 'a', index: 0 },
            { uri: { fsPath: '/rootB' }, name: 'b', index: 1 },
        ];
        (vscode.window as { activeTextEditor: unknown }).activeTextEditor = {
            document: { uri: { fsPath: '/rootB/x.ts' } },
        };
        (vscode.workspace as { getWorkspaceFolder: unknown }).getWorkspaceFolder = () => ({
            uri: { fsPath: '/rootB' },
        });
        try {
            expect(ConfigService.getProjectRootPath()).toBe('/rootB');
        } finally {
            (vscode.window as { activeTextEditor: unknown }).activeTextEditor = undefined;
            delete (vscode.workspace as { getWorkspaceFolder?: unknown }).getWorkspaceFolder;
        }
    });

    it('falls back to the first folder when no editor folder matches', () => {
        (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [
            { uri: { fsPath: '/rootA' }, name: 'a', index: 0 },
            { uri: { fsPath: '/rootB' }, name: 'b', index: 1 },
        ];
        (vscode.window as { activeTextEditor: unknown }).activeTextEditor = {
            document: { uri: { fsPath: '/elsewhere/x.ts' } },
        };
        (vscode.workspace as { getWorkspaceFolder: unknown }).getWorkspaceFolder = () => undefined;
        try {
            expect(ConfigService.getProjectRootPath()).toBe('/rootA');
        } finally {
            (vscode.window as { activeTextEditor: unknown }).activeTextEditor = undefined;
            delete (vscode.workspace as { getWorkspaceFolder?: unknown }).getWorkspaceFolder;
        }
    });
});

describe('ConfigService project-config loading from disk', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'commitsage-cfg-cov-'));
        setWorkspaceFolder(tmpDir);
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const loadProjectConfig = () =>
        (ConfigService as unknown as { loadProjectConfig: () => Promise<void> }).loadProjectConfig();

    it('loads from the .commitsage/config.json directory layout', async () => {
        const dir = path.join(tmpDir, '.commitsage');
        fs.mkdirSync(dir);
        fs.writeFileSync(
            path.join(dir, 'config.json'),
            JSON.stringify({ commit: { autoCommit: true } }),
        );
        await loadProjectConfig();
        expect(ConfigService.get('commit.autoCommit')).toBe(true);
    });

    it('loads from the legacy .commitsage file layout', async () => {
        fs.writeFileSync(
            path.join(tmpDir, '.commitsage'),
            JSON.stringify({ commit: { autoCommit: true } }),
        );
        await loadProjectConfig();
        expect(ConfigService.get('commit.autoCommit')).toBe(true);
    });

    it('yields an empty cache when no project config exists', async () => {
        await loadProjectConfig();
        expect(ConfigService.get('commit.autoCommit')).toBe(false);
    });

    it('yields an empty cache (and logs) on a read/parse error', async () => {
        const dir = path.join(tmpDir, '.commitsage');
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'config.json'), '{ not valid json');
        await loadProjectConfig();
        // Parse failed -> cache empty -> defaults.
        expect(ConfigService.get('commit.autoCommit')).toBe(false);
    });

    it('drops values cached while the file was being read', async () => {
        // A get() between a file change and the end of the reload must not
        // leave a value without the project layer in the cache.
        expect(ConfigService.get('commit.autoCommit')).toBe(false);
        const dir = path.join(tmpDir, '.commitsage');
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ commit: { autoCommit: true } }));
        await loadProjectConfig();
        expect(ConfigService.get('commit.autoCommit')).toBe(true);
    });

    it('with no workspace folder sets an empty cache', async () => {
        setWorkspaceFolder(undefined);
        await loadProjectConfig();
        expect(ConfigService.get('commit.autoCommit')).toBe(false);
    });
});

describe('ConfigService.setProjectConfigValue', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'commitsage-setpc-'));
        setWorkspaceFolder(tmpDir);
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const configPath = () => path.join(tmpDir, '.commitsage', 'config.json');

    it('creates .commitsage/config.json with a nested key and refreshes the cache', async () => {
        await ConfigService.setProjectConfigValue('commit.refs.value', 'PROJ-1');
        const written = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
        expect(written.commit.refs.value).toBe('PROJ-1');
        expect(ConfigService.get('commit.refs.value')).toBe('PROJ-1');
    });

    it('merges into an existing config without dropping other keys', async () => {
        const dir = path.join(tmpDir, '.commitsage');
        fs.mkdirSync(dir);
        fs.writeFileSync(configPath(), JSON.stringify({ commit: { autoCommit: true } }));
        await ConfigService.setProjectConfigValue('commit.refs.value', 'ABC-9');
        const written = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
        expect(written.commit.autoCommit).toBe(true);
        expect(written.commit.refs.value).toBe('ABC-9');
    });

    it('refuses prototype-polluting key segments', async () => {
        for (const key of ['__proto__.polluted', 'commit.constructor', 'prototype.x']) {
            await expect(ConfigService.setProjectConfigValue(key, 'x')).rejects.toThrow(
                /unsafe config key/,
            );
        }
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
        expect(fs.existsSync(configPath())).toBe(false);
    });

    it('overwrites a broken existing config rather than throwing', async () => {
        const dir = path.join(tmpDir, '.commitsage');
        fs.mkdirSync(dir);
        fs.writeFileSync(configPath(), '{ not valid json');
        await ConfigService.setProjectConfigValue('commit.refs.value', 'X-1');
        const written = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
        expect(written.commit.refs.value).toBe('X-1');
    });

    it('throws when no workspace folder is open', async () => {
        setWorkspaceFolder(undefined);
        await expect(ConfigService.setProjectConfigValue('commit.refs.value', 'X')).rejects.toThrow();
    });
});

describe('parseAndValidateProjectConfig edge cases', () => {
    const parse = (raw: string) =>
        parseAndValidateProjectConfig(raw, 'test-source', SETTING_DEFAULTS) as Record<string, unknown>;

    it('returns {} when the top level is not an object', () => {
        expect(parse(JSON.stringify(['array']))).toEqual({});
        expect(parse(JSON.stringify('a string'))).toEqual({});
    });

    it('drops reserved prototype-chain section names', () => {
        const out = parse('{"__proto__": {"polluted": true}, "commit": {"autoCommit": true}}');
        expect(out.commit).toEqual({ autoCommit: true });
        expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it('skips a section whose value is not an object', () => {
        const out = parse(JSON.stringify({ commit: false, other: { k: 1 } }));
        expect(out.commit).toBeUndefined();
    });

    it('passes through unknown keys and drops wrong-typed known keys', () => {
        const out = parse(
            JSON.stringify({
                commit: { autoCommit: 'wrong-type', futureSetting: 'kept' },
            }),
        ) as { commit: Record<string, unknown> };
        expect(out.commit.autoCommit).toBeUndefined();
        expect(out.commit.futureSetting).toBe('kept');
    });

    it('type-checks keys nested deeper than section.leaf', () => {
        const out = parse(
            JSON.stringify({
                commit: { refs: { enabled: 'false', source: 'branch' }, commitlint: { maxRetries: '3' } },
            }),
        ) as { commit: { refs: Record<string, unknown>; commitlint: Record<string, unknown> } };
        expect(out.commit.refs).toEqual({ source: 'branch' });
        expect(out.commit.commitlint).toEqual({});
    });

    it('tells an array setting from an object', () => {
        expect(parse(JSON.stringify({ general: { excludeFiles: ['*.sql'] } }))).toEqual({ general: { excludeFiles: ['*.sql'] } });
        expect(parse(JSON.stringify({ general: { excludeFiles: { a: 1 } } }))).toEqual({ general: {} });
    });

    it('keeps correctly typed top-level settings and drops wrong-typed ones', () => {
        const out = parse(JSON.stringify({ gitTimeout: 300, apiRequestTimeout: '60', futureFlag: 1 }));
        expect(out).toEqual({ gitTimeout: 300, futureFlag: 1 });
    });

    it('warns about and drops a flat dotted key copied from settings.json', async () => {
        const { Logger } = await import('../src/utils/logger');
        const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
        const out = parse(JSON.stringify({ 'commit.commitFormat': 'angular', commit: { autoCommit: true } }));
        expect(out).toEqual({ commit: { autoCommit: true } });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('"commit.commitFormat"'));
    });

    it('skips a known nested section holding a primitive and reserved nested keys', () => {
        const out = parse('{"commit": {"refs": "PROJ-1", "__proto__": {"autoCommit": true}}}') as {
            commit: Record<string, unknown>;
        };
        expect(out.commit).toEqual({});
        expect(Object.getPrototypeOf(out.commit)).toBe(Object.prototype);
    });
});

describe('ConfigService.migrateProjectConfig', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'commitsage-mig-'));
        setWorkspaceFolder(tmpDir);
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const migrate = () =>
        (ConfigService as unknown as { migrateProjectConfig: () => Promise<void> }).migrateProjectConfig();

    it('moves a legacy .commitsage file into .commitsage/config.json', async () => {
        const legacy = path.join(tmpDir, '.commitsage');
        fs.writeFileSync(legacy, JSON.stringify({ commit: { autoCommit: true } }));
        await migrate();
        const migrated = path.join(tmpDir, '.commitsage', 'config.json');
        expect(fs.existsSync(migrated)).toBe(true);
        expect(fs.statSync(path.join(tmpDir, '.commitsage')).isDirectory()).toBe(true);
    });

    it('logs and does not throw on invalid legacy JSON', async () => {
        const legacy = path.join(tmpDir, '.commitsage');
        fs.writeFileSync(legacy, '{ broken');
        await expect(migrate()).resolves.toBeUndefined();
        // The broken file is left untouched (still a file).
        expect(fs.statSync(legacy).isFile()).toBe(true);
    });

    it('is a no-op when there is no workspace folder', async () => {
        setWorkspaceFolder(undefined);
        await expect(migrate()).resolves.toBeUndefined();
    });

    it('is a no-op when the legacy path is already a directory', async () => {
        fs.mkdirSync(path.join(tmpDir, '.commitsage'));
        await expect(migrate()).resolves.toBeUndefined();
    });
});

describe('ConfigService.initialize watcher wiring', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'commitsage-init-'));
        setWorkspaceFolder(tmpDir);
    });

    afterEach(() => {
        ConfigService.dispose();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('registers a project-config file watcher and routes change events', async () => {
        const onDidChange = vi.fn();
        const onDidCreate = vi.fn();
        const onDidDelete = vi.fn();
        let changeHandler: (() => void) | undefined;
        onDidChange.mockImplementation((h: () => void) => {
            changeHandler = h;
            return { dispose: () => undefined };
        });
        const watcher = {
            onDidChange,
            onDidCreate,
            onDidDelete,
            dispose: () => undefined,
        };
        vi.spyOn(vscode.workspace, 'createFileSystemWatcher').mockReturnValue(
            watcher as unknown as vscode.FileSystemWatcher,
        );
        // RelativePattern is referenced in initializeProjectConfigWatcher.
        (vscode as { RelativePattern: unknown }).RelativePattern = class {
            constructor(public base: unknown, public pattern: string) {}
        };

        const ctx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        await ConfigService.initialize(ctx);

        expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalled();
        expect(onDidCreate).toHaveBeenCalled();
        expect(onDidDelete).toHaveBeenCalled();
        // Firing the captured change handler reloads config without throwing.
        expect(() => changeHandler?.()).not.toThrow();
    });
});

describe('ConfigService private-path edge cases', () => {
    it('getProjectRootPath returns undefined for an empty folders array', () => {
        (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [];
        expect(ConfigService.getProjectRootPath()).toBeUndefined();
    });

    it('hasValidProjectConfig returns valid:true when there is no workspace root', async () => {
        setWorkspaceFolder(undefined);
        await expect(ConfigService.hasValidProjectConfig()).resolves.toEqual({
            valid: true,
        });
    });

    it('getNestedProjectValue stops when a mid-path segment is a primitive', () => {
        // commit is a primitive where an object section is expected -> isProjectOverridden false.
        (ConfigService as unknown as { projectConfigCache: unknown }).projectConfigCache = {
            commit: 'not-an-object',
        };
        expect(ConfigService.isProjectOverridden('commit.autoCommit')).toBe(false);
    });

    it('getNestedProjectValue returns undefined when the project config root is not an object', () => {
        // Force a non-object root so the very first isPlainObject(current) guard fails.
        (ConfigService as unknown as { projectConfigCache: unknown }).projectConfigCache =
            'corrupt' as unknown;
        const result = (
            ConfigService as unknown as {
                getNestedProjectValue: (s: string[]) => unknown;
            }
        ).getNestedProjectValue(['commit', 'autoCommit']);
        expect(result).toBeUndefined();
    });

    it('getNestedProjectValue returns undefined when descending into a primitive leaf-parent', () => {
        // provider.type.extra: provider.type is a string, so descending further fails.
        (ConfigService as unknown as { projectConfigCache: unknown }).projectConfigCache = {
            provider: { type: 'gemini' },
        };
        const result = (
            ConfigService as unknown as {
                getNestedProjectValue: (s: string[]) => unknown;
            }
        ).getNestedProjectValue(['provider', 'type', 'extra']);
        expect(result).toBeUndefined();
    });
});

describe('ConfigService.onProjectConfigChange dispose idempotency (branch 98)', () => {
    it('dispose is a no-op when the listener was already removed', () => {
        const sub = ConfigService.onProjectConfigChange(() => undefined);
        sub.dispose(); // idx >= 0 -> splice
        // Second dispose: indexOf returns -1 -> the `idx >= 0` guard is false.
        expect(() => sub.dispose()).not.toThrow();
    });
});

describe('ConfigService.initialize config-listener branches', () => {
    let listener: ((e: unknown) => void) | undefined;

    function captureListener(): void {
        vi.spyOn(vscode.workspace, 'onDidChangeConfiguration').mockImplementation(
            (l: (e: unknown) => void) => {
                listener = l;
                return { dispose: () => undefined };
            },
        );
    }

    afterEach(() => {
        ConfigService.dispose();
        listener = undefined;
    });

    it('ignores a change that does not affect commitSage (branch 135 false)', async () => {
        captureListener();
        const clearSpy = vi.spyOn(ConfigService, 'clearCache');
        await ConfigService.initialize({ subscriptions: [] } as unknown as vscode.ExtensionContext);
        clearSpy.mockClear();
        listener!({ affectsConfiguration: () => false });
        // Not affecting commitSage -> clearCache not called from the listener body.
        expect(clearSpy).not.toHaveBeenCalled();
    });
});
