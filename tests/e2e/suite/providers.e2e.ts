import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { cleanupRepo, getRepository, git, makeTempRepo, purgeSampleWorkspace, TempRepo } from '../helpers/tempRepo';
import { activateExtension, resetCommitSettings, useSettings } from '../helpers/settings';
import { stubFetch } from '../helpers/stubFetch';
import { installDefaultUiStubs, restoreStubs, stubInputBox, stubQuickPick } from '../helpers/vscodeStubs';

const MESSAGE = 'feat: provider reply';
const KEY = 'e2e-provider-key';

const openAiReply = { choices: [{ message: { content: MESSAGE } }] };
const geminiReply = { candidates: [{ content: { parts: [{ text: MESSAGE }] } }] };
const geminiModels = {
    models: ['gemini-3.5-flash-lite', 'gemini-3.8-flash'].map(name => ({
        name: `models/${name}`,
        supportedGenerationMethods: ['generateContent'],
    })),
};

interface ProviderCase {
    id: string;
    /** Suffix of the `commitsage.set…` / `commitsage.remove…` commands. */
    command: string;
    url: string;
    reply?: unknown;
    header?: string;
    settings?: Record<string, unknown>;
}

const PROVIDERS: ProviderCase[] = [
    {
        id: 'gemini', command: 'ApiKey', header: 'x-goog-api-key', reply: geminiReply,
        url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent',
        settings: { 'gemini.model': 'gemini-3.8-flash' },
    },
    {
        id: 'anthropic', command: 'AnthropicApiKey', header: 'x-api-key',
        url: 'https://api.anthropic.com/v1/messages', reply: { content: [{ type: 'text', text: MESSAGE }] },
    },
    {
        id: 'ollama', command: 'OllamaAuthToken', url: 'http://localhost:11434/api/chat',
        reply: { message: { content: MESSAGE } }, settings: { 'ollama.useAuthToken': true },
    },
    { id: 'openai', command: 'OpenAIApiKey', url: 'https://api.openai.com/v1/chat/completions', settings: { 'openai.baseUrl': 'https://api.openai.com/v1' } },
    { id: 'openrouter', command: 'OpenRouterApiKey', url: 'https://openrouter.ai/api/v1/chat/completions' },
    { id: 'greenpt', command: 'GreenPTApiKey', url: 'https://api.greenpt.ai/v1/chat/completions' },
    { id: 'groq', command: 'GroqApiKey', url: 'https://api.groq.com/openai/v1/chat/completions' },
    { id: 'deepseek', command: 'DeepSeekApiKey', url: 'https://api.deepseek.com/chat/completions' },
    { id: 'xai', command: 'XaiApiKey', url: 'https://api.x.ai/v1/chat/completions' },
    { id: 'codestral', command: 'CodestralApiKey', url: 'https://codestral.mistral.ai/v1/chat/completions' },
    { id: 'mistral', command: 'MistralApiKey', url: 'https://api.mistral.ai/v1/chat/completions' },
    {
        id: 'custom', command: 'CustomApiKey', url: 'http://localhost:1234/v1/chat/completions',
        settings: { 'custom.useApiKey': true, 'custom.model': 'local-model' },
    },
];

describe('Providers', () => {
    let repo: TempRepo;
    let undo: (() => Promise<void>)[] = [];

    const use = async (values: Record<string, unknown>): Promise<void> => {
        undo.push(await useSettings(values));
    };
    const generate = async (): Promise<string> => {
        await vscode.commands.executeCommand('commitsage.generateCommitMessage');
        return getRepository(repo.path).inputBox.value;
    };

    before(async () => {
        await activateExtension();
        await purgeSampleWorkspace();
        await useSettings({ 'telemetry.enabled': false });
    });

    beforeEach(async () => {
        await resetCommitSettings();
        installDefaultUiStubs();
        repo = await makeTempRepo({ initialCommit: true });
        await fs.appendFile(path.join(repo.path, 'README.md'), '\nchanged\n');
        await git(repo.path, 'add', 'README.md');
    });

    afterEach(async () => {
        for (const restore of undo.reverse()) {
            await restore();
        }
        undo = [];
        restoreStubs();
        await cleanupRepo(repo);
    });

    for (const { id, command, url, reply = openAiReply, header = 'Authorization', settings = {} } of PROVIDERS) {
        it(`${id}: stores the key, generates a message and removes the key`, async () => {
            const http = stubFetch(() => reply);
            undo.push(async () => http.restore());
            await use({ 'provider.type': id, ...settings });
            stubInputBox(KEY);
            await vscode.commands.executeCommand(`commitsage.set${command}`);
            const input = stubInputBox(undefined);

            assert.equal(await generate(), MESSAGE);
            assert.deepEqual(http.calls.map(call => call.url), [url]);
            assert.equal(http.calls[0].headers[header], header === 'Authorization' ? `Bearer ${KEY}` : KEY);
            assert.ok(http.calls[0].body.includes('README.md'), 'the diff must reach the model');
            assert.equal(input.callCount, 0, 'the stored key must be used');

            await vscode.commands.executeCommand(`commitsage.remove${command}`);
            await generate();
            assert.equal(input.callCount, 1, 'a removed key must be asked for again');
            assert.equal(http.calls.length, 1, 'no request may be sent without a key');
        });
    }

    it('greenpt: replaces an invalid key and retries the selected GLM model', async () => {
        await use({ 'provider.type': 'greenpt', 'greenpt.model': 'glm-5.4' });
        stubInputBox(KEY);
        await vscode.commands.executeCommand('commitsage.setGreenPTApiKey');
        const prompt = stubInputBox('e2e-replacement');
        const http = stubFetch(call => call.headers.Authorization === `Bearer ${KEY}`
            ? new Response('Unauthorized', { status: 401 })
            : openAiReply);
        undo.push(async () => http.restore());
        try {
            assert.equal(await generate(), MESSAGE);
            assert.equal(prompt.callCount, 1);
            assert.deepEqual(http.calls.map(c => c.headers.Authorization), [`Bearer ${KEY}`, 'Bearer e2e-replacement']);
            assert.deepEqual(http.calls.map(c => JSON.parse(c.body).model), ['glm-5.4', 'glm-5.4']);
        } finally {
            await vscode.commands.executeCommand('commitsage.removeGreenPTApiKey');
        }
    });

    it('gemini: auto mode takes the best model from the live list', async () => {
        const http = stubFetch(call => (call.method === 'GET' ? geminiModels : geminiReply));
        undo.push(async () => http.restore());
        await use({ 'provider.type': 'gemini', 'gemini.model': 'auto' });
        stubInputBox(KEY);

        assert.equal(await generate(), MESSAGE);
        assert.ok(http.calls[1].url.includes('/gemini-3.8-flash:'), http.calls[1].url);
        await vscode.commands.executeCommand('commitsage.removeApiKey');
    });

    it('gemini: the model picker saves the picked model', async () => {
        const http = stubFetch(() => geminiModels);
        undo.push(async () => http.restore());
        await use({ 'gemini.model': 'auto' });
        stubInputBox(KEY);
        stubQuickPick(undefined).callsFake(async (items: unknown) =>
            (items as vscode.QuickPickItem[]).find(item => item.label === 'gemini-3.5-flash-lite'));

        await vscode.commands.executeCommand('commitsage.selectGeminiModel');

        assert.equal(vscode.workspace.getConfiguration('commitSage').get('gemini.model'), 'gemini-3.5-flash-lite');
        await vscode.commands.executeCommand('commitsage.removeApiKey');
    });

    it('claudecode: runs the CLI in isolation with the prompt on stdin', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const cli = path.join(repo.path, 'fake-claude');
        await fs.writeFile(cli, `#!/bin/sh\nprintf '%s|' "$@" > "$0.args"\ncat > "$0.stdin"\necho '${MESSAGE}'\n`, { mode: 0o755 });
        await use({ 'provider.type': 'claudecode', 'claudecode.path': cli, 'claudecode.model': 'haiku' });

        assert.equal(await generate(), MESSAGE);
        assert.equal(await fs.readFile(`${cli}.args`, 'utf8'), '-p|--safe-mode|--tools||--no-session-persistence|--model|haiku|');
        assert.ok((await fs.readFile(`${cli}.stdin`, 'utf8')).includes('README.md'));
    });
});
