import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import path from 'path';
import { Response } from 'express';
import { rootPath } from '../state';
import { validatePath } from './fileSystem';
import type { ToolResult } from './fileTools';
import { redactSecrets } from './redactSecrets';
import { requestCommandApprovalOnce } from './terminalCommands';

interface GitStepResult {
  command: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function formatCommand(args: string[]): string {
  return ['git', ...args.map(arg => (/[\s"'\\]/.test(arg) ? JSON.stringify(arg) : arg))].join(' ');
}

function runGit(args: string[], cwd: string): Promise<GitStepResult> {
  const command = formatCommand(args);
  return new Promise((resolve) => {
    execFile('git', args, { cwd, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) {
        resolve({ command, exitCode: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
        return;
      }
      const code = typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
        ? (err as { code: number }).code
        : 1;
      const errMsg = stderr?.trim() ? stderr : err.message;
      resolve({ command, exitCode: code, stdout: stdout ?? '', stderr: errMsg ?? '' });
    });
  });
}

function formatStepOutput(step: GitStepResult): string {
  const parts: string[] = [`$ ${step.command} (exit ${step.exitCode ?? 'null'})`];
  if (step.stdout.trim()) parts.push(step.stdout.trimEnd());
  if (step.stderr.trim()) parts.push(step.stderr.trimEnd());
  return parts.join('\n');
}

function summarizeSteps(steps: GitStepResult[], notes: string[] = []): string {
  const sections = [...notes, ...steps.map(formatStepOutput)].filter(Boolean);
  return sections.join('\n\n');
}

function latestOutputMessage(steps: GitStepResult[]): string {
  for (let i = steps.length - 1; i >= 0; i--) {
    const combined = [steps[i].stdout.trim(), steps[i].stderr.trim()].filter(Boolean).join('\n');
    if (combined) return combined;
  }
  return '';
}

function emitStepOutput(
  id: string,
  step: GitStepResult,
  res: Response,
  abortSignal: { aborted: boolean },
  redact: boolean,
) {
  if (abortSignal.aborted) return;
  const mask = (text: string) => (redact ? redactSecrets(text) : text);
  res.write(`event: command_output\ndata: ${JSON.stringify({ id, stream: 'stdout', data: mask(`$ ${step.command}\n`) })}\n\n`);
  if (step.stdout) {
    res.write(`event: command_output\ndata: ${JSON.stringify({ id, stream: 'stdout', data: mask(step.stdout) })}\n\n`);
  }
  if (step.stderr) {
    res.write(`event: command_output\ndata: ${JSON.stringify({ id, stream: 'stderr', data: mask(step.stderr) })}\n\n`);
  }
}

export async function gitCommit(input: Record<string, unknown>): Promise<ToolResult> {
  if (!rootPath) {
    return { content: 'No workspace open', preview: 'No workspace open', error: true };
  }

  const message = typeof input.message === 'string' ? input.message.trim() : '';
  if (!message) {
    return { content: 'message is required', preview: 'message is required', error: true };
  }

  const stageAll = input.stage_all === true;
  const rawFiles = input.files;
  const hasFiles = Array.isArray(rawFiles) && rawFiles.length > 0;

  if (rawFiles !== undefined && !Array.isArray(rawFiles)) {
    return { content: 'files must be an array of paths', preview: 'Invalid files argument', error: true };
  }
  if (stageAll && hasFiles) {
    return {
      content: 'Specify either files or stage_all, not both.',
      preview: 'Conflicting staging options',
      error: true,
    };
  }

  const steps: GitStepResult[] = [];

  let stageByDefault = false;
  if (!hasFiles && input.stage_all === undefined) {
    const check = await runGit(['diff', '--cached', '--quiet', '--ignore-submodules=none'], rootPath);
    // Git returns 1 for staged changes, 0 for an empty index diff.
    if (check.exitCode !== 0 && check.exitCode !== 1) {
      return { content: summarizeSteps([check]), preview: 'Could not check staged changes', error: true };
    }
    stageByDefault = check.exitCode === 0;
  }

  if (stageAll || stageByDefault) {
    const addStep = await runGit(['add', '-A'], rootPath);
    steps.push(addStep);
    if (addStep.exitCode !== 0) {
      const content = summarizeSteps(steps);
      return { content, preview: latestOutputMessage(steps) || 'git add -A failed', error: true };
    }
  } else if (hasFiles) {
    const relPaths: string[] = [];
    for (const item of rawFiles) {
      if (typeof item !== 'string' || !item.trim()) {
        return { content: 'All entries in files must be non-empty strings', preview: 'Invalid file path', error: true };
      }
      const trimmed = item.trim();
      const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(rootPath, trimmed);
      try {
        validatePath(abs, rootPath);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { content: msg, preview: msg.slice(0, 200), error: true };
      }
      const rel = path.relative(rootPath, abs) || '.';
      relPaths.push(rel);
    }

    const addStep = await runGit(['add', '--', ...relPaths], rootPath);
    steps.push(addStep);
    if (addStep.exitCode !== 0) {
      const content = summarizeSteps(steps);
      return { content, preview: latestOutputMessage(steps) || 'git add failed', error: true };
    }
  }

  const commitStep = await runGit(['commit', '-m', message], rootPath);
  steps.push(commitStep);
  const content = summarizeSteps(steps);
  const msg = latestOutputMessage(steps);

  if (commitStep.exitCode !== 0) {
    return {
      content,
      preview: (msg || 'git commit failed').slice(0, 300),
      error: true,
    };
  }

  return {
    content,
    preview: (msg || `Committed: ${message.split('\n')[0]}`).slice(0, 300),
    error: false,
  };
}

async function resolveCurrentBranch(cwd: string): Promise<{ branch: string | null; step: GitStepResult }> {
  const revParse = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
  if (revParse.exitCode === 0) {
    const branch = revParse.stdout.trim();
    return { branch: branch === 'HEAD' ? null : branch, step: revParse };
  }
  const symbolic = await runGit(['symbolic-ref', '--short', 'HEAD'], cwd);
  if (symbolic.exitCode === 0) {
    return { branch: symbolic.stdout.trim() || null, step: symbolic };
  }
  return { branch: null, step: revParse };
}

export async function gitSync(
  input: Record<string, unknown>,
  res: Response,
  abortSignal: { aborted: boolean },
  toolCallId?: string,
  redact: boolean = true,
): Promise<ToolResult> {
  if (!rootPath) {
    return { content: 'No workspace open', preview: 'No workspace open', error: true };
  }

  const explicitRemote = typeof input.remote === 'string' && input.remote.trim() ? input.remote.trim() : null;
  const explicitBranch = typeof input.branch === 'string' && input.branch.trim() ? input.branch.trim() : null;
  const remote = explicitRemote ?? 'origin';

  const { branch: currentBranch, step: branchStep } = await resolveCurrentBranch(rootPath);
  const targetBranch = explicitBranch ?? currentBranch;
  if (!targetBranch) {
    const content = summarizeSteps([branchStep], ['Cannot sync from a detached HEAD without specifying a branch.']);
    return {
      content,
      preview: 'Detached HEAD — specify a branch or check out a branch first',
      error: true,
    };
  }

  const statusStep = await runGit(['status', '--porcelain'], rootPath);
  if (statusStep.exitCode !== 0) {
    const content = summarizeSteps([statusStep]);
    return {
      content,
      preview: (latestOutputMessage([statusStep]) || 'git status failed').slice(0, 300),
      error: true,
    };
  }

  const dirtyLines = statusStep.stdout
    .split(/\r?\n/)
    .filter(line => line.trim().length > 0 && !line.startsWith('??'));
  const isDirty = dirtyLines.length > 0;

  let pullArgs: string[] | null = null;
  const notes: string[] = [];

  if (!explicitRemote && !explicitBranch) {
    const upstreamStep = await runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], rootPath);
    if (upstreamStep.exitCode === 0 && upstreamStep.stdout.trim()) {
      pullArgs = isDirty ? ['pull', '--rebase', '--autostash'] : ['pull', '--rebase'];
    }
  }

  if (!pullArgs) {
    const lsRemote = await runGit(['ls-remote', '--exit-code', '--heads', remote, targetBranch], rootPath);
    if (lsRemote.exitCode === 0) {
      pullArgs = isDirty
        ? ['pull', '--rebase', '--autostash', remote, targetBranch]
        : ['pull', '--rebase', remote, targetBranch];
    } else if (lsRemote.exitCode === 2) {
      notes.push(`Remote branch ${remote}/${targetBranch} does not exist yet; skipping pull --rebase.`);
    } else {
      const content = summarizeSteps([lsRemote]);
      return {
        content,
        preview: (latestOutputMessage([lsRemote]) || `Failed to inspect ${remote}/${targetBranch}`).slice(0, 300),
        error: true,
      };
    }
  }

  const pushArgs = ['push', '--set-upstream', remote, targetBranch];
  const approvalId = toolCallId ?? randomUUID();

  if (isDirty) {
    const previewLines = dirtyLines.slice(0, 12).join('\n');
    const extraCount = dirtyLines.length > 12 ? `\n...and ${dirtyLines.length - 12} more` : '';
    const plannedCommands = [
      ...(pullArgs ? [formatCommand(pullArgs)] : []),
      formatCommand(pushArgs),
    ].join(' && ');
    const reason =
      `Workspace has staged or unstaged changes (${dirtyLines.length} file${dirtyLines.length === 1 ? '' : 's'}):\n` +
      `${previewLines}${extraCount}\n` +
      `Approve to sync using autostash before rebasing and pushing to ${remote}/${targetBranch}.`;

    const approved = await requestCommandApprovalOnce(
      { id: approvalId, command: plannedCommands, reason, longRunning: false },
      res,
      abortSignal,
    );
    if (!approved) {
      return {
        content: 'Sync cancelled: user rejected syncing while there are staged or unstaged changes.',
        preview: 'Sync rejected by user',
        error: true,
      };
    }
  }

  const steps: GitStepResult[] = [];

  if (pullArgs) {
    const pullStep = await runGit(pullArgs, rootPath);
    steps.push(pullStep);
    if (isDirty) emitStepOutput(approvalId, pullStep, res, abortSignal, redact);
    if (pullStep.exitCode !== 0) {
      const content = summarizeSteps(steps, notes);
      return {
        content,
        preview: (latestOutputMessage(steps) || 'git pull --rebase failed').slice(0, 300),
        error: true,
      };
    }
  }

  const pushStep = await runGit(pushArgs, rootPath);
  steps.push(pushStep);
  if (isDirty) emitStepOutput(approvalId, pushStep, res, abortSignal, redact);

  const content = summarizeSteps(steps, notes);
  const msg = latestOutputMessage(steps);

  if (pushStep.exitCode !== 0) {
    return {
      content,
      preview: (msg || 'git push failed').slice(0, 300),
      error: true,
    };
  }

  return {
    content,
    preview: (msg || `Synced ${targetBranch} with ${remote}`).slice(0, 300),
    error: false,
  };
}
