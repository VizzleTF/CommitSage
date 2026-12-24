import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { MockLlmServer } from '../helpers/mockLlmServer';
import { cleanupRepo, getRepository, git, makeTempRepo, purgeSampleWorkspace, TempRepo } from '../helpers/tempRepo';
import { activateExtension, ensureOpenAIKey, resetCommitSettings, setProviderToMockOpenAI, useSettings } from '../helpers/settings';
import { installDefaultUiStubs, restoreStubs, stubInputBox } from '../helpers/vscodeStubs';

const MESSAGE = 'feat: test commit message';
const reply = (content: string) => ({ body: { choices: [{ message: { content } }] } });

const FORMAT_MARKERS: Record<string, string> = {
    conventional: 'Conventional Commits format',
    angular: 'Angular format',
    atom: 'Atom format',
    detailed: 'Summary, Details, Effects',
    emoji: 'the Emoji format',
    emojiKarma: 'Emoji-Karma format',
    google: 'Google format',
    karma: 'the Karma format',
    semantic: 'Semantic format',
    previous: 'match their style, tone, scope, and structure:\n\nchore: seed',
};

const LANGUAGE_MARKERS: Record<string, string> = {
    english: 'in English',
    russian: 'на русском языке',
    chinese: '请用中文',
    japanese: '日本語で',
    spanish: 'en español',
    korean: '한국어로',
    german: 'auf Deutsch',
    french: 'en français',
    portuguese: 'em português',
};

describe('Commit message options', () => {
    let mock: MockLlmServer;
    let repo: TempRepo;
    let configDir: string;
    let undo: (() => Promise<void>)[] = [];

    const use = async (values: Record<string, unknown>): Promise<void> => {
        undo.push(await useSettings(values));
    };
    const generate = async (): Promise<string> => {
        await vscode.commands.executeCommand('commitsage.generateCommitMessage');
        return getRepository(repo.path).inputBox.value;
    };
    const prompts = (): string[] => mock.requests.map(request =>
        (request.body as { messages: { content: string }[] }).messages[0].content);
    const promptAfterRun = async (): Promise<string> => {
        mock.reset();
        await generate();
        return prompts().at(-1) ?? '';
    };
    /** Regenerates until the file watcher has picked up a project config change. */
    const waitForPrompt = async (text: string): Promise<void> => {
        const deadline = Date.now() + 20_000;
        while (!(await promptAfterRun()).includes(text)) {
            assert.ok(Date.now() < deadline, `no prompt with "${text}"`);
            await new Promise(resolve => setTimeout(resolve, 200));
        }
    };

    before(async () => {
        await activateExtension();
        await purgeSampleWorkspace();
        mock = new MockLlmServer();
        await setProviderToMockOpenAI((await mock.start()).baseUrl);
        await ensureOpenAIKey();
        configDir = path.join(vscode.workspace.workspaceFolders![0].uri.fsPath, '.commitsage');
        await fs.rm(configDir, { recursive: true, force: true });
    });

    after(async () => {
        await mock.stop();
        await purgeSampleWorkspace();
    });

    beforeEach(async () => {
        await resetCommitSettings();
        installDefaultUiStubs({ inputBox: 'e2e-test-key' });
        repo = await makeTempRepo({ initialCommit: true });
        await fs.appendFile(path.join(repo.path, 'README.md'), '\nchanged\n');
        await git(repo.path, 'add', 'README.md');
    });

    afterEach(async () => {
        for (const restore of undo.reverse()) {
            await restore();
        }
        undo = [];
        mock.reset();
        restoreStubs();
        await cleanupRepo(repo);
        await fs.rm(configDir, { recursive: true, force: true });
    });

    it('sends the template of every commit format', async () => {
        for (const [format, marker] of Object.entries(FORMAT_MARKERS)) {
            await use({ 'commit.commitFormat': format });
            assert.ok((await promptAfterRun()).includes(marker), `${format}: no "${marker}" in the prompt`);
        }
    });

    it('asks for every built-in language', async () => {
        for (const [language, marker] of Object.entries(LANGUAGE_MARKERS)) {
            await use({ 'commit.commitLanguage': language });
            assert.ok((await promptAfterRun()).includes(marker), `${language}: no "${marker}" in the prompt`);
        }
    });

    it('translates the template once for a custom language', async () => {
        await use({ 'commit.commitLanguage': 'custom', 'commit.customLanguageName': 'Greek' });
        mock.enqueue(reply('GREEK TEMPLATE'));

        assert.equal(await generate(), MESSAGE);
        assert.equal(prompts().length, 2);
        assert.ok(prompts()[1].includes('GREEK TEMPLATE') && prompts()[1].includes('in Greek'), prompts()[1]);

        assert.ok((await promptAfterRun()).includes('GREEK TEMPLATE'));
        assert.equal(mock.requests.length, 1, 'the translation must come from the cache');
    });

    it('sends custom instructions in place of the template', async () => {
        await use({ 'commit.useCustomInstructions': true, 'commit.customInstructions': 'MY OWN RULES' });
        const prompt = await promptAfterRun();
        assert.ok(prompt.startsWith('MY OWN RULES') && !prompt.includes('Conventional Commits'), prompt);
    });

    it('adds recent commits and git blame as context', async () => {
        await use({ 'commit.useRecentCommitsAsContext': true, 'commit.useBlameAsContext': true });
        // Blame covers lines the commit changes, so an appended line is not enough.
        await fs.writeFile(path.join(repo.path, 'README.md'), '# changed title\n');
        await git(repo.path, 'add', 'README.md');
        const prompt = await promptAfterRun();
        assert.ok(prompt.includes('as a STYLE reference only') && prompt.includes('chore: seed'), prompt);
        assert.ok(prompt.includes('Git blame analysis:'), prompt);
    });

    it('keeps the draft from the commit box', async () => {
        getRepository(repo.path).inputBox.value = 'my draft text';
        assert.ok((await promptAfterRun()).includes('<developer_draft>\nmy draft text\n</developer_draft>'));
    });

    it('adds a ref from the branch, the input box and the settings', async () => {
        await use({ 'commit.refs.enabled': true, 'commit.refs.source': 'branch' });
        await git(repo.path, 'checkout', '-q', '-b', 'feature/ABC-123-e2e');
        assert.equal(await generate(), `${MESSAGE}\n\nABC-123`);

        await use({ 'commit.refs.source': 'prompt', 'commit.refs.placement': 'prefix' });
        stubInputBox('#42');
        assert.equal(await generate(), `#42 ${MESSAGE}`);

        await use({ 'commit.refs.source': 'input', 'commit.refs.value': 'REF-7', 'commit.refs.placement': 'start' });
        assert.equal(await generate(), `REF-7\n\n${MESSAGE}`);
    });

    it('commitlint: refines a message the builtin engine rejects', async () => {
        await use({ 'commit.commitlint.enabled': true });
        mock.enqueue(reply('no type in this subject'), reply('fix: valid subject'));

        assert.equal(await generate(), 'fix: valid subject');
        assert.ok(prompts()[1].includes('failed validation'), prompts()[1]);
    });

    it('commitlint: uses the CLI installed in the project', async () => {
        const cli = path.join(repo.path, 'node_modules', '@commitlint', 'cli');
        await fs.mkdir(cli, { recursive: true });
        await fs.writeFile(path.join(cli, 'package.json'), JSON.stringify({ bin: { commitlint: 'cli.js' } }));
        await fs.writeFile(path.join(cli, 'cli.js'), `
            if (process.argv.includes('--print-config=json')) {
                console.log(JSON.stringify({ rules: { 'type-enum': [2, 'always', ['projecttype']] } }));
            } else {
                const ok = require('node:fs').readFileSync(0, 'utf8').startsWith('projecttype: ');
                if (!ok) console.log('✖   rejected by the project CLI [type-enum]');
                process.exit(ok ? 0 : 1);
            }
        `);
        await use({ 'commit.commitlint.enabled': true, 'commit.commitlint.engine': 'project' });
        mock.enqueue(reply('feat: wrong for this project'), reply('projecttype: right for this project'));

        assert.equal(await generate(), 'projecttype: right for this project');
        assert.ok(prompts()[0].includes('projecttype'), prompts()[0]);
        assert.ok(prompts()[1].includes('rejected by the project CLI'), prompts()[1]);
    });

    it('summarizes a diff over the size limit', async () => {
        await use({ 'general.maxDiffSize': 1000 });
        for (const name of ['one', 'two']) {
            const lines = Array.from({ length: 30 }, (_, i) => `const ${name}${i} = '${name} value ${i}';\n`);
            await fs.writeFile(path.join(repo.path, `${name}.ts`), lines.join(''));
        }
        await git(repo.path, 'add', '.');
        mock.enqueue(reply('- summary bullet'));

        assert.equal(await generate(), MESSAGE);
        assert.ok(prompts()[0].startsWith('Summarize this part of a git diff'), prompts()[0]);
        const last = prompts().at(-1) ?? '';
        assert.ok(last.includes('- summary bullet') && last.includes('one.ts') && last.includes('two.ts'), last);
        assert.ok(!last.includes('<diff>'), last);
    });

    it('creates a project config that overrides the settings', async () => {
        await use({ 'commit.commitFormat': 'google' });
        await vscode.commands.executeCommand('commitsage.createProjectConfig');

        const file = path.join(configDir, 'config.json');
        assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), {
            commit: { commitFormat: 'google', commitLanguage: 'english', customLanguageName: '' },
        });

        await fs.writeFile(file, JSON.stringify({ commit: { commitFormat: 'karma' } }));
        await waitForPrompt('the Karma format');
        await fs.rm(configDir, { recursive: true });
        await waitForPrompt('Google format');
    });
});
