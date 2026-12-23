import { ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { Logger } from '../utils/logger';
import { ConfigService } from '../utils/configService';
import { CommitMessage, ProgressReporter, GenerateOptions } from '../models/types';
import { extractAndValidateMessage } from './baseAIService';
import { ConfigurationError, UserCancelledError } from '../models/errors';

/**
 * Characters a model id or alias can contain (`haiku`, `claude-opus-5-5[1m]`,
 * `us.anthropic.claude-haiku-5-5-v1:0`). On Windows the CLI runs through a
 * shell that does not escape argv, so anything else is refused up front.
 */
const SAFE_MODEL = /^[A-Za-z0-9._:\-[\]/@]+$/;

/** An executable name to look up on PATH, with nothing the shell would interpret. */
const BARE_NAME = /^[\w.-]+$/;

/**
 * Cap on stdout/stderr accumulated from one CLI run, as `gitProcessRunner`
 * does for git. A commit message is a few hundred characters; anything near
 * this size means the CLI misbehaves, so the run is killed and rejected.
 */
export const CLAUDE_OUTPUT_CAP = 100_000;

/**
 * Keep the user's own Claude Code setup out of the commit message:
 * `--safe-mode` skips CLAUDE.md, hooks, MCP servers, plugins and other
 * customizations, `--tools ""` disables every tool, and
 * `--no-session-persistence` keeps each run out of the session history.
 */
const ISOLATION_FLAGS = ['--safe-mode', '--tools', '', '--no-session-persistence'];

/**
 * Local "Claude Code" provider. Instead of calling a hosted API with an API
 * key, this shells out to the Claude Code CLI installed on the machine and runs
 * it in non-interactive "print" mode:
 *
 *     claude -p --safe-mode --tools "" --no-session-persistence [--model <model>]
 *
 * The prompt is streamed to the CLI over **stdin** (not passed as an argv arg)
 * so a large diff can never overflow the OS command-line length limit
 * (~32k chars on Windows). The CLI prints the completion as plain text on
 * stdout and exits 0. This means the user reuses their existing Claude Code
 * login/subscription — no extra API key and no per-token API billing.
 * It runs from the OS temp dir, so no project CLAUDE.md is picked up either.
 *
 * Configuration (all optional):
 *  - `claudecode.path`    executable to run (default `claude`; set an absolute
 *                          path if it isn't on PATH).
 *  - `claudecode.model`   `--model` value (e.g. `haiku`, `sonnet`, `opus`, or a
 *                          full model id). Empty = let the CLI use its default.
 *  - `claudecode.timeout` hard timeout in seconds (default 120; `-1` = no limit).
 */
export class ClaudeCodeService {
    static async generateCommitMessage(
        prompt: string,
        progress: ProgressReporter,
        options?: GenerateOptions,
    ): Promise<CommitMessage> {
        const command = ConfigService.get('claudecode.path') || 'claude';
        const model = (ConfigService.get('claudecode.model') || '').trim();
        const timeoutSec = ConfigService.get('claudecode.timeout');

        if (model && !SAFE_MODEL.test(model)) {
            throw new ConfigurationError(
                `Invalid commitSage.claudecode.model "${model}": use an alias such as `
                + '"haiku" or a model id with only letters, digits and . _ : - [ ] / @',
            );
        }

        progress.report({ message: 'Running Claude Code CLI...', increment: 50 });

        const output = await this.runCli(command, model, prompt, timeoutSec, options?.signal);

        progress.report({ message: 'Processing generated message...', increment: 90 });

        const message = extractAndValidateMessage(output, 'Claude Code');
        const resolvedModel = model || 'claude-code-default';
        Logger.log(`Commit message generated using Claude Code CLI (${resolvedModel})`);
        return { message, model: resolvedModel };
    }

    /**
     * Spawn the CLI, feed the prompt over stdin, and resolve with its stdout.
     * Rejects on non-zero exit, spawn failure (CLI not installed / not on
     * PATH), timeout, or caller cancellation via `signal`.
     */
    private static runCli(
        command: string,
        model: string,
        prompt: string,
        timeoutSec: number,
        signal?: AbortSignal,
    ): Promise<string> {
        // An already-aborted signal never fires 'abort', so don't spawn at all.
        if (signal?.aborted) {
            return Promise.reject(new UserCancelledError('Claude Code generation cancelled'));
        }
        return new Promise<string>((resolve, reject) => {
            const args = ['-p', ...ISOLATION_FLAGS];
            if (model) {
                args.push('--model', model);
            }
            const options = { cwd: tmpdir(), windowsHide: true };

            // On Windows run through the shell so a `.cmd`/`.bat` shim (how an
            // npm install exposes `claude` on PATH) resolves. Node would join
            // argv for the shell unquoted (DEP0190), so the command line is built
            // here with the executable (its path can hold `&` or `^`) and the
            // empty `--tools` value quoted. A bare name stays unquoted: for a
            // quoted one, `%~dp0` inside a `.cmd` found on PATH is the cwd, not
            // the script folder. The prompt goes over stdin and the model is
            // validated, so nothing unchecked reaches the shell.
            const useShell = process.platform === 'win32';
            const commandLine = [BARE_NAME.test(command) ? command : `"${command}"`, ...args.map(a => a || '""')].join(' ');
            Logger.log(`Spawning Claude Code CLI: ${commandLine}`);

            const child = useShell
                ? spawn(commandLine, { ...options, shell: true })
                : spawn(command, args, { ...options, shell: false });

            let stdout = '';
            let stderr = '';
            let settled = false;

            const finish = (fn: () => void): void => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                fn();
            };

            const onAbort = (): void => {
                this.killTree(child);
                finish(() => reject(new UserCancelledError('Claude Code generation cancelled')));
            };

            let timer: NodeJS.Timeout | undefined;
            if (typeof timeoutSec === 'number' && timeoutSec > 0) {
                timer = setTimeout(() => {
                    this.killTree(child);
                    finish(() => reject(new Error(
                        `Claude Code CLI timed out after ${timeoutSec}s. `
                        + 'Increase commitSage.claudecode.timeout or pick a faster model.',
                    )));
                }, timeoutSec * 1000);
            }

            signal?.addEventListener('abort', onAbort);

            // Decodes across chunks: a multi-byte character can be split between two.
            child.stdout.setEncoding('utf8');
            child.stderr.setEncoding('utf8');
            child.stdout.on('data', (chunk: string) => {
                if (settled) {
                    return;
                }
                stdout += chunk;
                if (stdout.length > CLAUDE_OUTPUT_CAP) {
                    this.killTree(child);
                    finish(() => reject(new Error(
                        `Claude Code CLI output exceeded ${CLAUDE_OUTPUT_CAP} characters; the run was stopped.`,
                    )));
                }
            });
            child.stderr.on('data', (chunk: string) => {
                if (stderr.length < CLAUDE_OUTPUT_CAP) {
                    stderr += chunk;
                }
            });

            child.on('error', (err: NodeJS.ErrnoException) => {
                const hint = err.code === 'ENOENT' ? ` ${this.missingHint(command)}` : '';
                finish(() => reject(new Error(`Failed to run Claude Code CLI: ${err.message}.${hint}`)));
            });

            child.on('close', (code: number | null) => {
                if (code === 0) {
                    finish(() => resolve(stdout.trim()));
                } else {
                    const detail = stderr.trim() || stdout.trim() || 'no output';
                    // The Windows shell reports a missing command as exit code 1
                    // with a localized message, never as ENOENT.
                    const hint = useShell && code === 1 && !this.existsOnWindows(command)
                        ? `\n${this.missingHint(command)}`
                        : '';
                    finish(() => reject(new Error(
                        `Claude Code CLI exited with code ${code}: ${detail}${hint}`,
                    )));
                }
            });

            // Feed the prompt and signal EOF so the CLI starts generating.
            child.stdin.on('error', () => { /* ignore EPIPE if the child died early */ });
            child.stdin.write(prompt);
            child.stdin.end();
        });
    }

    /**
     * Stop the CLI. On Windows the child is the shell and `kill()` would leave
     * the CLI under it running, so the whole process tree is killed there.
     */
    private static killTree(child: ChildProcess): void {
        if (process.platform !== 'win32' || child.pid === undefined) {
            child.kill();
            return;
        }
        const taskkill = join(process.env.SystemRoot ?? String.raw`C:\Windows`, 'System32', 'taskkill.exe');
        spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
            .on('error', () => child.kill());
    }

    private static missingHint(command: string): string {
        return `Could not find the '${command}' executable. Install Claude Code `
            + 'or set commitSage.claudecode.path to its full path.';
    }

    /** Look the command up as the Windows shell does: as a path, or on PATH. */
    private static existsOnWindows(command: string): boolean {
        const dirs = /[\\/]/.test(command) ? [''] : (process.env.PATH ?? '').split(';');
        const extensions = ['', ...(process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')];
        return dirs.some(dir => extensions.some(
            ext => existsSync(resolvePath(tmpdir(), dir, command + ext)),
        ));
    }
}
