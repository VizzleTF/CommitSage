import { defineConfig } from '@vscode/test-cli';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Tests write settings with ConfigurationTarget.Workspace, which VS Code saves
// into the .code-workspace file. Run against a gitignored copy so the tracked
// sample stays clean. The workspace folder is outside this checkout: VS Code's
// chat opens the repository that contains the folder even with
// `git.openRepositoryInParentFolders: never`.
const workspaceDir = join(realpathSync(tmpdir()), 'commitsage-e2e');
mkdirSync(workspaceDir, { recursive: true });
const sample = JSON.parse(readFileSync('tests/e2e/sample.code-workspace', 'utf8'));
sample.folders = [{ path: workspaceDir }];
mkdirSync('.vscode-test', { recursive: true });
writeFileSync('.vscode-test/e2e.code-workspace', JSON.stringify(sample, null, 4));

// `webview` goes last: once open, the settings panel sends requests of its own.
const suiteFiles = (dir) => [`${dir}/!(webview).e2e.js`, `${dir}/webview.e2e.js`];

const shared = {
    files: suiteFiles('tests/e2e/out/suite'),
    version: 'stable',
    workspaceFolder: '.vscode-test/e2e.code-workspace',
    launchArgs: [
        '--disable-extensions',
        '--disable-workspace-trust',
        '--disable-telemetry',
    ],
    mocha: {
        ui: 'bdd',
        timeout: 60_000,
        color: true,
        reporter: 'spec',
    },
    env: {
        COMMITSAGE_E2E: '1',
        NODE_ENV: 'test',
    },
};

export default defineConfig([
    // Dev bundle from `npm run compile`.
    { ...shared, label: 'dev', extensionDevelopmentPath: '.' },
    // The shipped artifact: production bundle unpacked from the .vsix, so
    // the package.json `files` allowlist, `main` and minification are exercised too. The suite is
    // copied inside the extension folder: VS Code hands each extension its own
    // `vscode` API object by file path, and sinon stubs on `vscode.window` only
    // reach the extension when the tests share its object.
    {
        ...shared,
        label: 'vsix',
        files: suiteFiles('.vscode-test/vsix/extension/e2e/suite'),
        extensionDevelopmentPath: '.vscode-test/vsix/extension',
    },
]);
