import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { activateExtension, useSettings } from '../helpers/settings';
import { stubFetch } from '../helpers/stubFetch';
import { installDefaultUiStubs, restoreStubs } from '../helpers/vscodeStubs';

// `.vscode-test.mjs` runs this suite last: an open panel refreshes the model
// list on every provider change, which would add requests to other suites' mocks.
describe('Settings panel', () => {
    let restoreSettings: () => Promise<void>;

    before(async () => {
        await activateExtension();
        restoreSettings = await useSettings({ 'telemetry.enabled': false, 'provider.type': 'groq' });
        installDefaultUiStubs({ inputBox: 'e2e-panel-key' });
        await vscode.commands.executeCommand('commitsage.setGroqApiKey');
    });

    after(async () => {
        await vscode.commands.executeCommand('commitsage.removeGroqApiKey');
        await restoreSettings();
        restoreStubs();
    });

    it('loads its script and asks for the live model list', async () => {
        const http = stubFetch(() => ({ data: [{ id: 'panel-model' }] }));
        try {
            // The request is sent only after the panel's own script posts `getState`.
            await vscode.commands.executeCommand('commitsage.settings.focus');
            const deadline = Date.now() + 20_000;
            while (http.calls.length === 0 && Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            assert.equal(http.calls[0]?.url, 'https://api.groq.com/openai/v1/models');
        } finally {
            http.restore();
        }
    });
});
