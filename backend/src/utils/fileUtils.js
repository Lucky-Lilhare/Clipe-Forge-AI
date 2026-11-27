import { execFile } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { env } from '../config/env.js';
import { AppError } from '../middleware/notFound.js';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{3,80}$/;

/**
 * Validates an identifier (jobId or clipId) to prevent path traversal.
 */
export function assertSafeId(id, label = 'id') {
  if (typeof id !== 'string' || !SAFE_ID_REGEX.test(id)) {
    throw new AppError(`Invalid ${label} format.`, 400);
  }
  return id;
}

/**
 * Ensures the root temporary directory exists.
 */
export async function ensureTmpRoot() {
  await fs.mkdir(env.tmpRoot, { recursive: true });
  return env.tmpRoot;
}

/**
 * Creates isolated temporary directories for a processing job:
 * backend/tmp/<jobId>/input/ and backend/tmp/<jobId>/output/
 */
export async function createJobDirectories(jobId) {
  assertSafeId(jobId, 'jobId');
  await ensureTmpRoot();

  const jobDir = path.resolve(env.tmpRoot, jobId);
  if (!jobDir.startsWith(env.tmpRoot + path.sep)) {
    throw new AppError('Invalid temporary job directory path.', 400);
  }

  const inputDir = path.join(jobDir, 'input');
  const outputDir = path.join(jobDir, 'output');

  await Promise.all([
    fs.mkdir(inputDir, { recursive: true }),
    fs.mkdir(outputDir, { recursive: true }),
  ]);

  return { jobDir, inputDir, outputDir };
}

/**
 * Removes temporary input artifacts for a job once output rendering finishes.
 */
export async function cleanupJobInput(jobId) {
  assertSafeId(jobId, 'jobId');
  const inputDir = path.resolve(env.tmpRoot, jobId, 'input');
  await fs.rm(inputDir, { recursive: true, force: true });
}

/**
 * Removes the entire temporary directory (input + output) for a job.
 */
export async function cleanupJobDirectory(jobId) {
  assertSafeId(jobId, 'jobId');
  const jobDir = path.resolve(env.tmpRoot, jobId);
  if (!jobDir.startsWith(env.tmpRoot + path.sep)) {
    throw new AppError('Invalid temporary job directory path.', 400);
  }
  await fs.rm(jobDir, { recursive: true, force: true });
}

/**
 * Checks whether a file exists and is non-empty.
 */
export async function fileExists(filePath) {
  try {
    const stats = await fs.stat(filePath);
    return stats.isFile() && stats.size > 0;
  } catch {
    return false;
  }
}

/**
 * Cleans up temporary job folders older than maxAgeMs to prevent disk accumulation.
 */
export async function cleanupExpiredJobs(
  maxAgeMs = env.tmpCleanupTtlMs,
  protectedJobIds = new Set()
) {
  await ensureTmpRoot();
  const entries = await fs.readdir(env.tmpRoot, { withFileTypes: true });
  const now = Date.now();
  let removedCount = 0;

  const protectedNames = new Set(['uploads', 'media']);
  const protectedPaths = new Set([
    path.resolve(env.uploadsDir),
    path.resolve(env.mediaStorageRoot),
  ]);

  await Promise.all(
    entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          entry.name.startsWith('job-') &&
          !protectedNames.has(entry.name) &&
          !protectedJobIds.has(entry.name)
      )
      .map(async (entry) => {
        const dirPath = path.resolve(env.tmpRoot, entry.name);
        if (protectedPaths.has(dirPath)) {
          return;
        }
        try {
          const stats = await fs.stat(dirPath);
          if (now - stats.mtimeMs > maxAgeMs) {
            await fs.rm(dirPath, { recursive: true, force: true });
            removedCount += 1;
          }
        } catch {
          // Ignore directories deleted concurrently
        }
      })
  );

  return removedCount;
}

/**
 * Best-effort termination of a spawned child process and any child subprocesses
 * (e.g. yt-dlp spawning ffmpeg on Windows) so job cancellation leaves no orphans.
 */
export function terminateProcessTree(childOrPid, fallbackKillFn = null) {
  const pid =
    typeof childOrPid === 'number' ? childOrPid : Number(childOrPid?.pid);
  if (process.platform === 'win32' && Number.isInteger(pid) && pid > 0) {
    try {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 5000,
      }, () => {});
    } catch {
      // Ignore taskkill invocation error
    }
  }
  try {
    if (typeof fallbackKillFn === 'function') {
      fallbackKillFn();
    } else if (childOrPid && typeof childOrPid.kill === 'function') {
      childOrPid.kill('SIGKILL');
    } else if (Number.isInteger(pid) && pid > 0) {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // Process may have already exited
  }
}
