import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { UserCancelledError } from '../src/models/errors';

class FakeStream extends EventEmitter {
    private decoder?: StringDecoder;
    setEncoding(encoding: BufferEncoding) { this.decoder = new StringDecoder(encoding); }
    emit(event: string, chunk?: unknown): boolean {
        return super.emit(event, Buffer.isBuffer(chunk) && this.decoder ? this.decoder.write(chunk) : chunk);
    }
}

// A fake child process: tests drive stdout/stderr/close by hand.
class FakeChild extends EventEmitter {
    stdout = new FakeStream();
    stderr = new FakeStream();
    stdin = Object.assign(new EventEmitter(), {
        written: '',
        ended: false,
        write(chunk: string) { this.written += chunk; return true; },
        end() { this.ended = true; },
    });
    pid = 4242;
    killed = false;
    kill() { this.killed = true; return true; }
}

let child: FakeChild;
const spawnMock = vi.fn();

vi.mock('node:child_process', () => ({
    spawn: (...args: unknown[]) => spawnMock(...args),
}));

const config: Record<string, unknown> = {};
vi.mock('../src/utils/configService', () => ({
    ConfigService: { get: (key: string) => config[key] },
}));

import { ClaudeCodeService, CLAUDE_OUTPUT_CAP } from '../src/services/claudeCodeService';
import { AIServiceFactory } from '../src/services/aiServiceFactory';

const progress = { report: vi.fn() };

const realPlatform = process.platform;
function setPlatform(platform: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

// Flags that keep the user's own Claude Code setup (CLAUDE.md, hooks, MCP
// servers, plugins, tools, session history) out of the commit message.
const ISOLATION_FLAGS = ['--safe-mode', '--tools', '', '--no-session-persistence'];

beforeEach(() => {
    child = new FakeChild();
    spawnMock.mockReset();
    spawnMock.mockImplementation(() => child);
    Object.assign(config, {
        'claudecode.path': 'claude',
        'claudecode.model': '',
        'claudecode.timeout': 120,
    });
    setPlatform('linux');
});

afterEach(() => {
    setPlatform(realPlatform);
});

describe('ClaudeCodeService', () => {
    it('sends the prompt over stdin and returns the CLI output', async () => {
        config['claudecode.model'] = 'haiku';
        const pending = ClaudeCodeService.generateCommitMessage('the prompt', progress);
        child.stdout.emit('data', Buffer.from('feat: add thing\n'));
        child.emit('close', 0);

        await expect(pending).resolves.toEqual({ message: 'feat: add thing', model: 'haiku' });
        expect(spawnMock.mock.calls[0][1]).toEqual(['-p', ...ISOLATION_FLAGS, '--model', 'haiku']);
        expect(child.stdin.written).toBe('the prompt');
        expect(child.stdin.ended).toBe(true);
    });

    it('omits --model when no model is configured', async () => {
        const pending = ClaudeCodeService.generateCommitMessage('p', progress);
        child.stdout.emit('data', Buffer.from('fix: x'));
        child.emit('close', 0);

        await expect(pending).resolves.toMatchObject({ model: 'claude-code-default' });
        expect(spawnMock.mock.calls[0][1]).toEqual(['-p', ...ISOLATION_FLAGS]);
    });

    it('runs the CLI from the temp dir so no project CLAUDE.md is picked up', async () => {
        const pending = ClaudeCodeService.generateCommitMessage('p', progress);
        child.stdout.emit('data', Buffer.from('fix: x'));
        child.emit('close', 0);

        await pending;
        expect(spawnMock.mock.calls[0][2]).toMatchObject({ cwd: tmpdir(), shell: false });
    });

    it('passes one quoted command line to the Windows shell, with no separate args', async () => {
        // Node joins argv for the shell unquoted (and warns with DEP0190), so a
        // bare '' would vanish and a path with spaces would split.
        setPlatform('win32');
        config['claudecode.path'] = 'C:\\Program Files\\claude\\claude.cmd';
        config['claudecode.model'] = 'haiku';
        const pending = ClaudeCodeService.generateCommitMessage('p', progress);
        child.stdout.emit('data', Buffer.from('fix: x'));
        child.emit('close', 0);

        await pending;
        expect(spawnMock.mock.calls[0][0]).toBe(
            '"C:\\Program Files\\claude\\claude.cmd" -p --safe-mode --tools "" --no-session-persistence --model haiku',
        );
        expect(spawnMock.mock.calls[0][1]).toMatchObject({ cwd: tmpdir(), shell: true });
    });

    it('leaves a bare command name unquoted for the Windows shell', async () => {
        // cmd.exe resolves %~dp0 in a .cmd found on PATH to the cwd when the name is quoted.
        setPlatform('win32');
        const pending = ClaudeCodeService.generateCommitMessage('p', progress);
        child.stdout.emit('data', Buffer.from('fix: x'));
        child.emit('close', 0);

        await pending;
        expect(spawnMock.mock.calls[0][0]).toBe('claude -p --safe-mode --tools "" --no-session-persistence');
    });

    it('keeps a character split across two chunks', async () => {
        const pending = ClaudeCodeService.generateCommitMessage('p', progress);
        const bytes = Buffer.from('fix: ошибка');
        child.stdout.emit('data', bytes.subarray(0, 6));
        child.stdout.emit('data', bytes.subarray(6));
        child.emit('close', 0);

        await expect(pending).resolves.toMatchObject({ message: 'fix: ошибка' });
    });

    it.each(['cla&ude', 'C:\\R&D\\claude.exe', 'C:\\a^b\\claude.exe'])(
        'quotes an executable path for the Windows shell: %s',
        async (path) => {
            // cmd.exe treats & and ^ as operators outside quotes.
            setPlatform('win32');
            config['claudecode.path'] = path;
            const pending = ClaudeCodeService.generateCommitMessage('p', progress);
            child.stdout.emit('data', Buffer.from('fix: x'));
            child.emit('close', 0);

            await pending;
            expect(spawnMock.mock.calls[0][0]).toBe(
                `"${path}" -p --safe-mode --tools "" --no-session-persistence`,
            );
        },
    );

    it('kills the CLI and rejects once stdout passes the output cap', async () => {
        const pending = ClaudeCodeService.generateCommitMessage('p', progress);
        child.stdout.emit('data', Buffer.from('x'.repeat(CLAUDE_OUTPUT_CAP)));
        child.stdout.emit('data', Buffer.from('more'));
        child.emit('close', null);

        await expect(pending).rejects.toThrow(/output exceeded/i);
        expect(child.killed).toBe(true);
    });

    it.each(['haiku & calc.exe', 'sonnet; rm -rf ~', 'opus | x', '$(whoami)', '"quoted"', 'a b'])(
        'refuses a model value with shell metacharacters without spawning: %s',
        async (model) => {
            // On Windows the CLI runs through a shell, so the model must never carry
            // characters that a shell would interpret.
            config['claudecode.model'] = model;
            await expect(ClaudeCodeService.generateCommitMessage('p', progress)).rejects.toThrow(
                'commitSage.claudecode.model',
            );
            expect(spawnMock).not.toHaveBeenCalled();
        },
    );

    it.each(['haiku', 'claude-sonnet-5-5', 'claude-opus-5-5[1m]', 'us.anthropic.claude-haiku-5-5-v1:0'])(
        'accepts the model id %s',
        async (model) => {
            config['claudecode.model'] = model;
            const pending = ClaudeCodeService.generateCommitMessage('p', progress);
            child.stdout.emit('data', Buffer.from('fix: x'));
            child.emit('close', 0);
            await expect(pending).resolves.toMatchObject({ model });
        },
    );

    it('rejects with stderr when the CLI exits non-zero', async () => {
        const pending = ClaudeCodeService.generateCommitMessage('p', progress);
        child.stderr.emit('data', Buffer.from('not logged in'));
        child.emit('close', 1);

        await expect(pending).rejects.toThrow('Claude Code CLI exited with code 1: not logged in');
    });

    it('honours the abort signal passed through AIServiceFactory', async () => {
        const controller = new AbortController();
        controller.abort();

        await expect(
            AIServiceFactory.generateCommitMessage('claudecode', 'p', progress, { signal: controller.signal }),
        ).rejects.toBeInstanceOf(UserCancelledError);
        expect(spawnMock).not.toHaveBeenCalled();
    });

    describe('stopping the CLI on Windows', () => {
        // The child is cmd.exe there; killing only that leaves claude running.
        const TASKKILL_EXE = join('C:\\Windows', 'System32', 'taskkill.exe');
        const TASKKILL = [TASKKILL_EXE, ['/PID', '4242', '/T', '/F']];
        let taskkill: EventEmitter;

        beforeEach(() => {
            setPlatform('win32');
            vi.stubEnv('SystemRoot', 'C:\\Windows');
            taskkill = new EventEmitter();
            spawnMock.mockImplementation((file: string) => (file === TASKKILL_EXE ? taskkill : child));
        });

        afterEach(() => {
            vi.unstubAllEnvs();
            vi.useRealTimers();
        });

        it('kills the whole process tree on cancel', async () => {
            const controller = new AbortController();
            const pending = ClaudeCodeService.generateCommitMessage('p', progress, { signal: controller.signal });
            controller.abort();

            await expect(pending).rejects.toBeInstanceOf(UserCancelledError);
            expect(spawnMock.mock.calls[1].slice(0, 2)).toEqual(TASKKILL);
            // Killing cmd.exe first would orphan claude before taskkill finds it.
            expect(child.killed).toBe(false);
        });

        it('kills the whole process tree on timeout', async () => {
            vi.useFakeTimers();
            const pending = ClaudeCodeService.generateCommitMessage('p', progress);
            vi.advanceTimersByTime(120_000);

            await expect(pending).rejects.toThrow(/timed out after 120s/);
            expect(spawnMock.mock.calls[1].slice(0, 2)).toEqual(TASKKILL);
        });

        it('kills the whole process tree once stdout passes the output cap', async () => {
            const pending = ClaudeCodeService.generateCommitMessage('p', progress);
            child.stdout.emit('data', Buffer.from('x'.repeat(CLAUDE_OUTPUT_CAP + 1)));

            await expect(pending).rejects.toThrow(/output exceeded/i);
            expect(spawnMock.mock.calls[1].slice(0, 2)).toEqual(TASKKILL);
        });

        it('falls back to killing the child when taskkill cannot start', async () => {
            const controller = new AbortController();
            const pending = ClaudeCodeService.generateCommitMessage('p', progress, { signal: controller.signal });
            controller.abort();
            taskkill.emit('error', new Error('spawn taskkill ENOENT'));

            await expect(pending).rejects.toBeInstanceOf(UserCancelledError);
            expect(child.killed).toBe(true);
        });
    });

    describe('missing executable', () => {
        const HINT = /Could not find the '.*' executable.*commitSage\.claudecode\.path/;
        let dir: string;

        beforeEach(() => {
            dir = mkdtempSync(join(tmpdir(), 'commitsage-claude-'));
            vi.stubEnv('PATH', dir);
            vi.stubEnv('PATHEXT', '.exe;.cmd');
        });

        afterEach(() => {
            vi.unstubAllEnvs();
            rmSync(dir, { recursive: true, force: true });
        });

        async function failWith(stderr: string): Promise<string> {
            const pending = ClaudeCodeService.generateCommitMessage('p', progress);
            child.stderr.emit('data', Buffer.from(stderr));
            child.emit('close', 1);
            return pending.then(() => '', (e: Error) => e.message);
        }

        it('shows the path hint on ENOENT', async () => {
            const pending = ClaudeCodeService.generateCommitMessage('p', progress);
            child.emit('error', Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }));
            await expect(pending).rejects.toThrow(HINT);
        });

        // cmd.exe reports a missing command as exit code 1 with a localized text.
        it('shows the path hint on Windows when the command is not on PATH', async () => {
            setPlatform('win32');
            expect(await failWith("'claude' wordt niet herkend als een interne opdracht")).toMatch(HINT);
        });

        it('shows the path hint on Windows when the configured path does not exist', async () => {
            setPlatform('win32');
            config['claudecode.path'] = join(dir, 'nope', 'claude.exe');
            expect(await failWith('Het systeem kan het opgegeven pad niet vinden.')).toMatch(HINT);
        });

        it('keeps the CLI error on Windows when the command is on PATH', async () => {
            setPlatform('win32');
            writeFileSync(join(dir, 'claude.cmd'), '');
            expect(await failWith('Not logged in')).toBe('Claude Code CLI exited with code 1: Not logged in');
        });

        it('keeps the CLI error on Windows when the configured path exists', async () => {
            setPlatform('win32');
            config['claudecode.path'] = join(dir, 'claude.cmd');
            writeFileSync(join(dir, 'claude.cmd'), '');
            expect(await failWith('Not logged in')).toBe('Claude Code CLI exited with code 1: Not logged in');
        });
    });
});
