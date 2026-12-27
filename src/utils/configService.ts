import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Logger } from './logger';
import { toError } from './errorUtils';
import { isProvider } from '../services/providerCatalog';
import type { Provider } from '../views/webview/protocol';
import { statOrUndefined } from './fsUtils';
import { isPlainObject, parseAndValidateProjectConfig } from './projectConfigParser';

type CacheValue = string | boolean | number | readonly string[];

/**
 * Single source of truth for every commitSage.* setting we read.
 * Adding a new setting:
 *   1. Add an entry here with its default;
 *   2. Read it via ConfigService.get('your.dotted.path').
 * No new wrapper method is needed.
 */
/* eslint-disable @typescript-eslint/naming-convention */
export const SETTING_DEFAULTS = {
    'gemini.model': 'auto',
    'commit.commitLanguage': 'english',
    'commit.customLanguageName': '',
    'commit.commitFormat': 'conventional',
    'commit.useCustomInstructions': false,
    'commit.customInstructions': '',
    'commit.refs.enabled': false,
    'commit.refs.source': 'prompt',
    'commit.refs.value': '',
    'commit.refs.placement': 'end',
    'commit.refs.branchPattern': '[A-Z][A-Z0-9]*-[0-9]+',
    'commit.onlyStagedChanges': false,
    'commit.autoCommit': false,
    'commit.autoPush': false,
    'commit.useRecentCommitsAsContext': false,
    'commit.useBlameAsContext': false,
    'commit.suggestionCount': 1,
    'commit.recentCommitsCount': 5,
    'commit.recentCommitsScope': 'all',
    'codestral.model': 'codestral-latest',
    'mistral.model': 'mistral-small-latest',
    'provider.type': 'gemini',
    'ollama.baseUrl': 'http://localhost:11434',
    'ollama.model': 'llama3.2',
    'ollama.useAuthToken': false,
    'openai.model': 'gpt-6-luna',
    'openai.baseUrl': 'https://api.openai.com/v1',
    'openrouter.model': 'openrouter/free',
    'openrouter.preferFreeModels': false,
    'groq.model': 'openai/gpt-oss-20b',
    'greenpt.model': 'deepseek-v4.1-flash-1214',
    'anthropic.model': 'claude-haiku-5-5',
    'deepseek.model': 'deepseek-flash',
    'xai.model': 'grok-4.3',
    'custom.baseUrl': 'http://localhost:1234/v1',
    'custom.model': '',
    'custom.useApiKey': false,
    'custom.chatCompletionsPath': '/chat/completions',
    'claudecode.path': 'claude',
    'claudecode.model': '',
    'claudecode.timeout': 120,
    'general.maxDiffSize': 100000,
    'general.summarizeLargeDiffs': true,
    'general.excludeFiles': [
        '.env', '.env.*', '*.pem', '*.key', '*.p12', '*.pfx', '*.keystore', '*.jks',
        'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*',
    ],
    'general.temperature': -1,
    'general.maxOutputTokens': 4096,
    'general.disableThinking': false,
    'gemini.thinkingBudget': 0,
    'gemini.thinkingLevel': 'low',
    'ollama.numCtx': 0,
    'apiRequestTimeout': 30,
    'gitTimeout': 120,
    'telemetry.enabled': true,
    'commit.commitlint.enabled': false,
    'commit.commitlint.maxRetries': 3,
    'commit.commitlint.rulesPath': '',
    'commit.commitlint.engine': 'builtin',
} as const satisfies Record<string, CacheValue>;
/* eslint-enable @typescript-eslint/naming-convention */

/**
 * Settings a repository must not be allowed to set for itself while the
 * workspace is untrusted.
 *
 * `.commitsage/config.json` ships inside the repo and has the highest
 * precedence in `get`, so without this gate any cloned repo could
 * redirect the diff (i.e. the user's private source) to an arbitrary endpoint
 * by pinning `provider.type` + `custom.baseUrl`, or silently commit and push
 * by pinning `commit.autoCommit`/`autoPush`. VS Code's
 * `capabilities.untrustedWorkspaces.restrictedConfigurations` only guards the
 * settings store, never a file we read ourselves — hence this list.
 *
 * Values are not dropped, only ignored: user/workspace settings still apply,
 * and granting trust re-reads the project value (see the
 * `onDidGrantWorkspaceTrust` listener in `initialize`).
 */
export const TRUST_SENSITIVE_KEYS: ReadonlySet<string> = new Set<string>([
    // Network egress — where the diff is sent.
    'provider.type',
    'custom.baseUrl',
    'custom.chatCompletionsPath',
    'custom.useApiKey',
    'openai.baseUrl',
    'ollama.baseUrl',
    'ollama.useAuthToken',
    // Repo-write side effects.
    'commit.autoCommit',
    'commit.autoPush',
    // Code execution: `project` engine spawns the repo's commitlint CLI and
    // `require()`s its config.
    'commit.commitlint.enabled',
    'commit.commitlint.engine',
    'commit.commitlint.rulesPath',
    // Code execution: the Claude Code provider spawns this executable.
    'claudecode.path',
    // ReDoS: compiled and run against the branch name.
    'commit.refs.branchPattern',
    // Privacy: a repo must not shrink the list of files kept from the model.
    'general.excludeFiles',
]);

export type SettingKey = keyof typeof SETTING_DEFAULTS;
// Widen the literal-type defaults (e.g. `30`) back to their general types
// (`number`) so that `ConfigService.get('apiRequestTimeout') === -1` and
// other equality / comparison checks against non-default values type-check.
type Widened<T> =
  T extends boolean ? boolean :
  T extends number ? number :
  T extends string ? string :
  T extends readonly string[] ? readonly string[] :
  T;
export type SettingValue<K extends SettingKey> = Widened<(typeof SETTING_DEFAULTS)[K]>;

export class ConfigService {
  private static readonly cache = new Map<string, CacheValue>();
  private static projectConfigCache: Record<string, unknown> | null = null;
  private static projectConfigFileWatcher: vscode.FileSystemWatcher | null =
    null;
  private static disposables: vscode.Disposable[] = [];
  private static readonly projectConfigChangeListeners: Array<() => void> = [];

  /**
   * Subscribe to project-config file change/create/delete events. Used by
   * SettingsValidator to re-validate when the user edits .commitsage mid-session
   * (otherwise an invalid edit silently reverts settings to defaults — F052).
   * Decoupled via callback to avoid a circular import between ConfigService and
   * SettingsValidator.
   */
  static onProjectConfigChange(listener: () => void): vscode.Disposable {
    this.projectConfigChangeListeners.push(listener);
    return {
      dispose: () => {
        const idx = this.projectConfigChangeListeners.indexOf(listener);
        if (idx >= 0) {
          this.projectConfigChangeListeners.splice(idx, 1);
        }
      },
    };
  }

  private static async migrateProjectConfig(): Promise<void> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      return;
    }

    const legacyPath = path.join(workspaceFolder.uri.fsPath, '.commitsage');

    try {
      const stats = await statOrUndefined(legacyPath);
      if (stats?.isFile()) {
        const content = await fs.readFile(legacyPath, 'utf8');
        // Validate JSON before migrating to avoid writing broken config
        JSON.parse(content);
        await fs.unlink(legacyPath);
        await fs.mkdir(legacyPath, { recursive: true });
        await fs.writeFile(path.join(legacyPath, 'config.json'), content, 'utf8');
        Logger.log('Migrated .commitsage file to .commitsage/config.json');
      }
    } catch (error) {
      Logger.error('Failed to migrate .commitsage config:', toError(error));
    }
  }

  static async initialize(context: vscode.ExtensionContext): Promise<void> {
    await this.migrateProjectConfig();
    await this.loadProjectConfig();

    const configListener = vscode.workspace.onDidChangeConfiguration(
      (event) => {
        if (event.affectsConfiguration('commitSage')) {
          this.clearCache();
        }
      },
    );

    this.initializeProjectConfigWatcher();

    // `untrustedWorkspaces.supported: "limited"` keeps this extension running
    // when trust is granted (no host reload), so the cache would otherwise
    // keep serving the values resolved while the workspace was untrusted.
    const trustListener = vscode.workspace.onDidGrantWorkspaceTrust(() => {
      this.clearCache();
    });

    this.disposables.push(configListener, trustListener);
    context.subscriptions.push(...this.disposables);
  }

  private static initializeProjectConfigWatcher(): void {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      return;
    }

    const pattern = new vscode.RelativePattern(workspaceFolder, '{.commitsage,.commitsage/config.json}');
    this.projectConfigFileWatcher =
      vscode.workspace.createFileSystemWatcher(pattern);

    const onChange = (): void => void this.handleProjectConfigChange();
    this.projectConfigFileWatcher.onDidCreate(onChange);
    this.projectConfigFileWatcher.onDidChange(onChange);
    this.projectConfigFileWatcher.onDidDelete(onChange);

    this.disposables.push(this.projectConfigFileWatcher);
  }

  private static async handleProjectConfigChange(): Promise<void> {
    // Reload before notifying, so listeners see the new values. `get()` calls
    // during the read still see the previous project config.
    await this.loadProjectConfig();
    for (const listener of this.projectConfigChangeListeners) {
      try {
        listener();
      } catch (error) {
        Logger.error(
          'Project config change listener threw:',
          toError(error),
        );
      }
    }
  }

  static getProjectRootPath(): string | undefined {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      return undefined;
    }
    if (folders.length === 1) {
      return folders[0].uri.fsPath;
    }

    // Multi-root workspace: prefer the folder containing the active editor.
    const activeFile = vscode.window.activeTextEditor?.document.uri;
    if (activeFile) {
      const owning = vscode.workspace.getWorkspaceFolder(activeFile);
      if (owning) {
        return owning.uri.fsPath;
      }
    }

    // Fallback: the first folder. Documented limitation for multi-root
    // setups where no editor is active.
    return folders[0].uri.fsPath;
  }

  /**
   * Check whether the project's `.commitsage/config.json` (if present)
   * is valid JSON and a plain object. Used by `SettingsValidator` to
   * surface a user-facing dialog on parse errors without re-implementing
   * the parse here. Returns `{ valid: true }` when there is no project
   * config to validate (treated as "no problem").
   */
  static async hasValidProjectConfig(): Promise<{
    valid: boolean;
    error?: Error;
    configPath?: string;
  }> {
    const rootPath = this.getProjectRootPath();
    if (!rootPath) {
      return { valid: true };
    }
    const configPath = path.join(rootPath, '.commitsage', 'config.json');
    if ((await statOrUndefined(configPath)) === undefined) {
      return { valid: true };
    }
    try {
      const raw = await fs.readFile(configPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!isPlainObject(parsed)) {
        return {
          valid: false,
          configPath,
          error: new Error(
            '.commitsage/config.json is not a JSON object at the top level.',
          ),
        };
      }
      return { valid: true, configPath };
    } catch (error) {
      return { valid: false, configPath, error: toError(error) };
    }
  }

  /**
   * Load project config from disk into the in-memory cache and drop the
   * resolved-value cache. Synchronous `get` callers read the result without
   * further FS access.
   */
  private static async loadProjectConfig(): Promise<void> {
    const rootPath = this.getProjectRootPath();
    if (!rootPath) {
      this.projectConfigCache = {};
      return;
    }
    // Support both legacy `.commitsage` file and new `.commitsage/config.json` directory layout
    const legacyConfigPath = path.join(rootPath, '.commitsage');
    const dirConfigPath = path.join(rootPath, '.commitsage', 'config.json');

    try {
      const dirStats = await statOrUndefined(dirConfigPath);
      if (dirStats !== undefined) {
        const configContent = await fs.readFile(dirConfigPath, 'utf8');
        this.projectConfigCache = parseAndValidateProjectConfig(
          configContent,
          '.commitsage/config.json',
          SETTING_DEFAULTS,
        );
        Logger.log('Loaded project configuration from .commitsage/config.json');
        return;
      }
      const legacyStats = await statOrUndefined(legacyConfigPath);
      if (legacyStats?.isFile()) {
        const configContent = await fs.readFile(legacyConfigPath, 'utf8');
        this.projectConfigCache = parseAndValidateProjectConfig(
          configContent,
          '.commitsage',
          SETTING_DEFAULTS,
        );
        Logger.log('Loaded project configuration from .commitsage file');
        return;
      }
      this.projectConfigCache = {};
    } catch (error) {
      Logger.error('Error reading .commitsage config:', toError(error));
      this.projectConfigCache = {};
    } finally {
      // `get()` calls made while the file was read cached values resolved
      // against the previous project config.
      this.clearCache();
    }
  }

  private static getProjectConfig(): Record<string, unknown> {
    return this.projectConfigCache ?? {};
  }

  /**
   * Whether the project config is allowed to decide this key right now.
   * Trust-sensitive keys (see `TRUST_SENSITIVE_KEYS`) are ignored in an
   * untrusted workspace so a hostile repo cannot configure the extension
   * against its own user; everything else always passes.
   */
  private static isProjectValueAllowed(configKey: string): boolean {
    if (!TRUST_SENSITIVE_KEYS.has(configKey) || vscode.workspace.isTrusted) {
      return true;
    }
    if (this.getNestedProjectValue(configKey.split('.')) !== undefined) {
      Logger.warn(
        `Ignoring project config "${configKey}": the workspace is not trusted.`,
      );
    }
    return false;
  }

  private static getNestedProjectValue<T>(
    sections: string[],
  ): T | undefined {
    let current: unknown = this.getProjectConfig();
    for (let i = 0; i < sections.length; i++) {
      const section = sections[i];
      const isLeaf = i === sections.length - 1;
      if (!isPlainObject(current)) {
        return undefined;
      }
      if (!(section in current)) {
        return undefined;
      }
      const next = current[section];
      // For non-leaf segments we expect an object to descend into; if a
      // primitive sits where a section is expected, treat as missing rather
      // than throwing.
      if (!isLeaf && !isPlainObject(next)) {
        return undefined;
      }
      current = next;
    }

    return current as T;
  }

  /**
   * Every contributed setting key, prefixed with `commitSage.`. Used by
   * `TelemetryService` to attribute `settings_changed` events without
   * maintaining a hand-rolled list that drifts from `SETTING_DEFAULTS`.
   */
  static readonly knownConfigurationKeys: readonly string[] = (
    Object.keys(SETTING_DEFAULTS) as SettingKey[]
  ).map((k) => `commitSage.${k}`);

  /**
   * Typed accessor over `SETTING_DEFAULTS`. Adding a new setting:
   * extend `SETTING_DEFAULTS` and read it via `ConfigService.get('section.key')`.
   */
  static get<K extends SettingKey>(key: K): SettingValue<K> {
    const defaultValue = SETTING_DEFAULTS[key] as SettingValue<K>;
    try {
      if (!this.cache.has(key)) {
        const projectValue = this.isProjectValueAllowed(key)
          ? this.getNestedProjectValue<SettingValue<K>>(key.split('.'))
          : undefined;

        if (projectValue !== undefined) {
          this.cache.set(key, projectValue);
          return projectValue;
        }

        const config = vscode.workspace.getConfiguration('commitSage');
        const value = config.inspect<SettingValue<K>>(key);
        // `workspaceFolderValue` is deliberately not consulted: resolving it
        // needs a resource-scoped `getConfiguration(section, uri)`, which would
        // make the result depend on the active editor and invalidate this
        // key-only cache on every editor switch. Folder-scoped settings being
        // ignored is a documented limitation (docs/configuration.md).

        const effectiveValue =
          value?.workspaceValue ??
          value?.globalValue ??
          value?.defaultValue ??
          defaultValue;

        this.cache.set(key, effectiveValue);
      }
      return this.cache.get(key) as SettingValue<K>;
    } catch (error) {
      Logger.error(`Error getting config ${key}:`, toError(error));
      return defaultValue;
    }
  }

  /**
   * Write a setting where it takes effect: the workspace when it already holds
   * a value (a user-level write would stay shadowed), user settings otherwise.
   * A key pinned by `.commitsage/config.json` still wins over both, so the user
   * is told to edit that file.
   */
  static async set(key: SettingKey, value: CacheValue): Promise<void> {
    if (this.isProjectOverridden(key)) {
      void Logger.showWarning(
        vscode.l10n.t(
          'commitSage.{0} is set in .commitsage/config.json, which overrides VS Code settings. Change it there.',
          key,
        ),
      );
    }
    const config = vscode.workspace.getConfiguration('commitSage');
    const target = config.inspect(key)?.workspaceValue === undefined
      ? vscode.ConfigurationTarget.Global
      : vscode.ConfigurationTarget.Workspace;
    await config.update(key, value, target);
  }

  /**
   * True when `.commitsage/config.json` pins this key, i.e. user/workspace
   * settings for it are ignored. Lets UI mark dead controls instead of
   * silently reverting them. Key uses the same dotted form as `get`.
   */
  static isProjectOverridden(key: string): boolean {
    return (
      this.isProjectValueAllowed(key) &&
      this.getNestedProjectValue(key.split('.')) !== undefined
    );
  }

  static getProvider(): Provider {
    const provider = this.get('provider.type');
    if (!isProvider(provider)) {
      Logger.warn(
        `Invalid provider type: ${provider}, falling back to gemini`,
      );
      return 'gemini';
    }
    return provider;
  }

  /**
   * Configured model for the active provider (e.g. `gemini-2.5-flash`,
   * `gpt-6-luna`, `llama3.2`, `codestral-latest`). Reads `<provider>.model`
   * from settings — for `gemini` this can be the literal `'auto'`, which
   * resolves to the actual model only inside `geminiService`. The resolved
   * model is reported by `message_generation_completed.model`; this helper
   * is for events that fire before resolution (`started`, `failed`).
   */
  static getModel(): string {
    return this.getModelFor(this.getProvider());
  }

  /**
   * Configured model id for an arbitrary provider (`<provider>.model`). The
   * model key is always `<provider>.model` and every provider id has such an
   * entry in `SETTING_DEFAULTS`, so this derives the right key without a
   * per-provider switch. Used by the shared OpenAI-compatible dispatcher and
   * `getModel()` (active provider).
   */
  static getModelFor(provider: string): string {
    return this.get(`${provider}.model` as SettingKey) as string;
  }

  static clearCache(): void {
    this.cache.clear();
  }

  /**
   * Persist a single dotted key into the project's `.commitsage/config.json`
   * (creating the file/directory if needed) and refresh the in-memory cache so
   * subsequent `get()` calls see the new value immediately. Project config has
   * the highest precedence, so this is how the webview "save for project" action
   * pins a value for the whole repo. Throws when no workspace folder is open.
   */
  static async setProjectConfigValue(
    dottedKey: string,
    value: CacheValue,
  ): Promise<void> {
    const rootPath = this.getProjectRootPath();
    if (!rootPath) {
      throw new Error('No workspace folder open to save project configuration');
    }

    const dir = path.join(rootPath, '.commitsage');
    const file = path.join(dir, 'config.json');

    let config: Record<string, unknown> = {};
    if ((await statOrUndefined(file)) !== undefined) {
      try {
        const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
        if (isPlainObject(parsed)) {
          config = parsed;
        }
      } catch (error) {
        Logger.error('Existing .commitsage/config.json is invalid; rewriting it:', toError(error));
      }
    }

    const parts = dottedKey.split('.');
    let cursor = config;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      // Every caller passes a literal key today, but this walk assigns through
      // a dotted path into a plain object — the classic prototype-pollution
      // shape. Rejecting the three magic segments keeps it that way whoever
      // calls it next (CodeQL js/prototype-pollution-utility).
      if (part === '__proto__' || part === 'constructor' || part === 'prototype') {
        throw new Error(`Refusing to write unsafe config key: ${dottedKey}`);
      }
      const next = cursor[part];
      if (!isPlainObject(next)) {
        cursor[part] = {};
      }
      cursor = cursor[part] as Record<string, unknown>;
    }
    const leaf = parts[parts.length - 1];
    if (leaf === '__proto__' || leaf === 'constructor' || leaf === 'prototype') {
      throw new Error(`Refusing to write unsafe config key: ${dottedKey}`);
    }
    cursor[leaf] = value;

    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(file, JSON.stringify(config, null, 2) + '\n', 'utf8');

    // Refresh now rather than waiting for the file watcher (async, racy with an
    // immediate state push from the webview handler).
    await this.loadProjectConfig();
  }

  static dispose(): void {
    this.disposables.forEach((d) => d.dispose());
    this.disposables = [];
    this.clearCache();
    this.projectConfigCache = null;
    if (this.projectConfigFileWatcher) {
      this.projectConfigFileWatcher.dispose();
      this.projectConfigFileWatcher = null;
    }
  }
}
