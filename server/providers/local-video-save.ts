import { constants, type Stats } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { copyFile, lstat, mkdir, mkdtemp, realpath, rm, unlink, writeFile } from '../projects/project-files.ts';
import { assertActiveLibrary } from '../projects/library-scope.ts';
import { renameWithRetry } from '../rename-with-retry.ts';
import type { MediaGenerationResult } from './store.ts';

type Save = () => Promise<MediaGenerationResult>;
class RollbackError extends Error {}

// The caller holding the error can retry the same save. Do not put media or
// the cleanup callback on a serializable error or keep a global cache of clips.
export class LocalVideoSaveError extends Error {
  readonly code?: string;
  readonly #save: Save;

  constructor(cause: unknown, save: Save) {
    super(cause instanceof RollbackError ? cause.message :
      'Could not save the local video. Check the destination and retry saving.', { cause });
    this.code = (cause as NodeJS.ErrnoException)?.code;
    this.#save = save;
  }

  retrySave() { return this.#save(); }
}

const writes = new Map<string, Promise<void>>();
async function existing(file: string) {
  return lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

// A different writer may have replaced the target while we staged the batch.
function guards(file: string, expected?: Stats) {
  return { assertLocked: assertActiveLibrary, beforeRename: async () => {
    const current = await existing(file);
    if (current?.dev !== expected?.dev || current?.ino !== expected?.ino ||
        current?.size !== expected?.size || current?.mtimeMs !== expected?.mtimeMs) {
      throw new Error('The video destination changed during the save.');
    }
  } };
}

async function publish(outputs: { savedPath: string; buffer: Buffer }[], dir: string) {
  const stage = await mkdtemp(path.join(dir, '.opentv-video-'));
  const files = [];
  let keepBackups = false;
  try {
    for (const [i, output] of outputs.entries()) {
      const target = output.savedPath;
      const next = path.join(stage, String(i));
      const previous = await existing(target);
      if (previous && !previous.isFile()) {
        throw Object.assign(new Error('Expected a video file destination.'), { code: previous.isDirectory() ? 'EISDIR' : 'EINVAL' });
      }
      // A writable directory alone would allow rename to replace a read-only file.
      if (previous) await access(target, constants.W_OK);
      // The final rename either succeeds or leaves its target untouched.
      const backup = previous && i < outputs.length - 1 ? path.join(stage, i + '.old') : undefined;
      if (backup) await copyFile(target, backup, constants.COPYFILE_FICLONE);
      await writeFile(next, output.buffer, { flag: 'wx', mode: previous && (previous.mode & 0o777) });
      files.push({ target, next, backup, previous, staged: await lstat(next) });
    }

    const published = [];
    try {
      for (const file of files) {
        await renameWithRetry(file.next, file.target, guards(file.target, file.previous));
        published.push(file);
      }
    } catch (error) {
      for (const file of published.reverse()) {
        try {
          const check = guards(file.target, file.staged);
          if (file.backup) await renameWithRetry(file.backup, file.target, check);
          else {
            await check.beforeRename();
            await unlink(file.target);
          }
        } catch {
          // Never delete the remaining originals when a restore itself fails.
          keepBackups = true;
        }
      }
      if (keepBackups) throw new RollbackError('Video rollback failed. Check the .opentv-video- folder in the output directory for backups.', { cause: error });
      throw error;
    }
  } finally {
    if (!keepBackups) await rm(stage, { recursive: true, force: true }).catch(() => {
      console.warn('Could not remove the temporary video save directory.');
    });
  }
}

export async function saveLocalVideo(result: MediaGenerationResult, target?: string, cleanup?: () => Promise<void>) {
  if (!target || !result.outputs.length) return result;
  const ext = path.extname(target);
  const stem = ext ? target.slice(0, -ext.length) : target;
  const outputs = result.outputs.map((output, i) => ({
    ...output, savedPath: i === 0 ? target : `${stem}-${i + 1}${ext}`,
  }));
  const destinations = outputs.map(({ buffer, savedPath }) => ({ buffer, savedPath: path.resolve(savedPath) }));

  async function write() {
    const dir = path.dirname(destinations[0].savedPath);
    await mkdir(dir, { recursive: true });
    // Different batches can overlap at a numbered destination.
    const key = await realpath(dir);
    const previous = writes.get(key);
    const gate = Promise.withResolvers<void>();
    writes.set(key, gate.promise);
    try {
      await previous;
      await publish(destinations, dir);
    } finally {
      gate.resolve();
      if (writes.get(key) === gate.promise) writes.delete(key);
    }
    await cleanup?.();
    return { ...result, outputs };
  }

  let pending: Promise<MediaGenerationResult> | undefined;
  const save: Save = () => pending ??= write().catch(error => {
    pending = undefined;
    throw new LocalVideoSaveError(error, save);
  });
  return save();
}
