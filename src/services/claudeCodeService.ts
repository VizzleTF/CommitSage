import { spawn } from 'node:child_process';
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

/**
 * Local "Claude Code" provider. Instead of calling a hosted API with an API
 * key, this shells out to the Claude Code CLI installed on the machine and runs
 * it in non-interactive "print" mode:
 *
 *     claude -p [--model <model>]
 *
 * The prompt is streamed to the CLI over **stdin** (not passed as an argv arg)
 * so a large diff can never overflow the OS command-line length limit
 * (~32k chars on Windows). The CLI prints the completion as plain text on
 * stdout and exits 0. This means the user reuses their existing Claude Code
 * login/subscription — no extra API key and no per-token API billing.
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
        return new Promise<string>((resolve, reject) => {
            const args = ['-p'];
            if (model) {
                args.push('--model', model);
            }

            // `shell: true` on Windows so a `.cmd`/`.bat` shim (how the Claude
            // Code installer exposes `claude` on PATH) resolves; the prompt goes
            // over stdin, so nothing user-controlled is interpolated into the
            // shell command line. The executable is quoted to tolerate a
            // configured path that contains spaces.
            const useShell = process.platform === 'win32';
            const spawnCommand = useShell ? this.quote(command) : command;

            Logger.log(`Spawning Claude Code CLI: ${command} ${args.join(' ')}`);

            const child = spawn(spawnCommand, args, {
                shell: useShell,
                windowsHide: true,
            });

            let stdout = '';
            let stderr = '';
            let settled = false;

            const finish = (fn: () => void): void => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                if (signal) {
                    signal.removeEventListener('abort', onAbort);
                }
                fn();
            };

            const onAbort = (): void => {
                child.kill();
                finish(() => reject(new UserCancelledError('Claude Code generation cancelled')));
            };

            let timer: NodeJS.Timeout | undefined;
            if (typeof timeoutSec === 'number' && timeoutSec > 0) {
                timer = setTimeout(() => {
                    child.kill();
                    finish(() => reject(new Error(
                        `Claude Code CLI timed out after ${timeoutSec}s. `
                        + 'Increase commitSage.claudecode.timeout or pick a faster model.',
                    )));
                }, timeoutSec * 1000);
            }

            if (signal) {
                if (signal.aborted) {
                    onAbort();
                    return;
                }
                signal.addEventListener('abort', onAbort);
            }

            child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
            child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });

            child.on('error', (err: NodeJS.ErrnoException) => {
                const hint = err.code === 'ENOENT'
                    ? ` Could not find the '${command}' executable. Install Claude Code `
                      + 'or set commitSage.claudecode.path to its full path.'
                    : '';
                finish(() => reject(new Error(`Failed to run Claude Code CLI: ${err.message}.${hint}`)));
            });

            child.on('close', (code: number | null) => {
                if (code === 0) {
                    finish(() => resolve(stdout.trim()));
                } else {
                    const detail = stderr.trim() || stdout.trim() || 'no output';
                    finish(() => reject(new Error(
                        `Claude Code CLI exited with code ${code}: ${detail}`,
                    )));
                }
            });

            // Feed the prompt and signal EOF so the CLI starts generating.
            child.stdin.on('error', () => { /* ignore EPIPE if the child died early */ });
            child.stdin.write(prompt);
            child.stdin.end();
        });
    }

    /** Wrap in double quotes when the path contains whitespace (Windows shell). */
    private static quote(value: string): string {
        return /\s/.test(value) ? `"${value}"` : value;
    }
}
