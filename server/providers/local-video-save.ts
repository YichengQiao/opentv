import { constants, type Stats } from 'node:fs';
import { access, readlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { runCommand } from '../child-processes.ts';
import { copyFile, lstat, mkdir, mkdtemp, open, realpath, rm } from '../projects/project-files.ts';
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
        current?.uid !== expected?.uid || current?.gid !== expected?.gid || current?.mode !== expected?.mode ||
        current?.size !== expected?.size || current?.mtimeMs !== expected?.mtimeMs) {
      throw new Error('The video destination changed during the save.');
    }
  } };
}

type Destination = { savedPath: string; buffer: Buffer; target: string };

function filename(file: string) {
  const name = path.basename(file);
  if (!name || name === '.' || name === '..' || file.endsWith('/') || file.endsWith(path.sep)) {
    throw Object.assign(new Error('Expected a video filename.'), { code: 'EINVAL' });
  }
  return name;
}

async function resolveTarget(savedPath: string) {
  // Let the filesystem traverse links before '..'. Normalizing first can select
  // an entirely different directory or silently drop a trailing separator.
  const links = new Set<string>();
  let current = savedPath;
  for (;;) {
    const dir = await realpath(path.dirname(current));
    const file = path.join(dir, filename(current));
    if (!(await existing(file))?.isSymbolicLink()) return file;
    if (links.has(file) || links.size >= 40) {
      throw Object.assign(new Error('Too many symbolic links in the video destination.'), { code: 'ELOOP' });
    }
    links.add(file);
    // The link may be prepared before its target file exists.
    const link = await readlink(file);
    current = path.isAbsolute(link) ? link : dir + path.sep + link;
  }
}

async function preserveAccess(handle: FileHandle, original: Stats, source: string, staged: string) {
  const mode = original.mode & 0o777;
  if (process.platform === 'win32') return handle.chmod(mode);
  const sameOwner = (s: Stats) => s.uid === original.uid && s.gid === original.gid;
  if (!sameOwner(await handle.stat())) await handle.chown(original.uid, original.gid);
  // chmod alone can reproduce the ACL mask while dropping named collaborators.
  // Copy access permissions without copying the old video over the new bytes.
  if (process.platform === 'linux') {
    await runCommand('/bin/cp', ['--attributes-only', '--preserve=mode', '--', source, staged], { timeout: 10_000 });
  } else {
    await handle.chmod(mode);
  }
  const saved = await handle.stat();
  if (!sameOwner(saved) || (saved.mode & 0o777) !== mode) {
    throw Object.assign(new Error('Cannot preserve video file access.'), { code: 'EACCES' });
  }
}

async function publish(outputs: Destination[]) {
  const stages = new Map<string, string>();
  const files = [];
  let keepBackups = false;
  try {
    for (const [i, output] of outputs.entries()) {
      const { target, savedPath } = output;
      const dir = path.dirname(target);
      let stage = stages.get(dir);
      if (!stage) {
        stage = await mkdtemp(path.join(dir, '.opentv-video-'));
        stages.set(dir, stage);
      }
      const next = path.join(stage, String(i));
      const previous = await existing(target);
      if (previous && !previous.isFile()) {
        throw Object.assign(new Error('Expected a video file destination.'), { code: previous.isDirectory() ? 'EISDIR' : 'EINVAL' });
      }
      // A writable directory alone would allow rename to replace a read-only file.
      if (previous) await access(target, constants.W_OK);
      // The final rename either succeeds or leaves its target untouched.
      const backup = previous && i < outputs.length - 1 ? path.join(stage, i + '.old') : undefined;
      if (backup && previous) {
        await copyFile(target, backup, constants.COPYFILE_FICLONE);
        const original = await open(backup, 'r');
        try {
          await preserveAccess(original, previous, target, backup);
        } finally {
          await original.close();
        }
      }
      const handle = await open(next, 'wx');
      try {
        await handle.writeFile(output.buffer);
        if (previous) await preserveAccess(handle, previous, target, next);
      } finally {
        await handle.close();
      }
      files.push({ target, savedPath, next, backup, previous, staged: await lstat(next) });
    }

    const published = [];
    try {
      for (const file of files) {
        const check = guards(file.target, file.previous);
        await renameWithRetry(file.next, file.target, {
          ...check, beforeRename: async () => {
            if (await resolveTarget(file.savedPath) !== file.target) throw new Error('The video destination changed.');
            await check.beforeRename();
          },
        });
        published.push(file);
      }
    } catch (error) {
      for (const file of published.reverse()) {
        try {
          const check = guards(file.target, file.staged);
          // Move new clips back to staging so transient Windows locks get the
          // same guarded retries as restores, then remove them with the stage.
          if (file.backup) await renameWithRetry(file.backup, file.target, check);
          else await renameWithRetry(file.target, file.next, check);
        } catch {
          // Never delete the remaining originals when a restore itself fails.
          keepBackups = true;
        }
      }
      if (keepBackups) throw new RollbackError('Video rollback failed. Check the .opentv-video- folder in the output directory for backups.', { cause: error });
      throw error;
    }
  } finally {
    if (!keepBackups) {
      for (const stage of stages.values()) {
        await rm(stage, { recursive: true, force: true }).catch(() => {
          console.warn('Could not remove the temporary video save directory.');
        });
      }
    }
  }
}

export async function saveLocalVideo(result: MediaGenerationResult, target?: string, cleanup?: () => Promise<void>) {
  if (!target || !result.outputs.length) return result;
  const ext = path.extname(target);
  const stem = ext ? target.slice(0, -ext.length) : target;
  const outputs = result.outputs.map((output, i) => ({
    ...output, savedPath: i === 0 ? target : `${stem}-${i + 1}${ext}`,
  }));
  async function write() {
    const first = outputs[0].savedPath;
    filename(first);
    await mkdir(path.dirname(first), { recursive: true });
    const destinations = await Promise.all(outputs.map(async ({ buffer, savedPath }) =>
      ({ buffer, savedPath, target: await resolveTarget(savedPath) })));
    if (new Set(destinations.map(file => file.target)).size !== destinations.length) {
      throw new Error('Multiple clips resolve to the same file.');
    }
    // A linked file may live on another volume. Reserve all directories before
    // waiting, so overlapping batches cannot deadlock or interleave.
    const dirs = new Set(destinations.map(file => path.dirname(file.target)));
    const previous = Array.from(dirs, dir => writes.get(dir));
    const gate = Promise.withResolvers<void>();
    for (const dir of dirs) writes.set(dir, gate.promise);
    try {
      await Promise.all(previous);
      await publish(destinations);
    } finally {
      gate.resolve();
      for (const dir of dirs) if (writes.get(dir) === gate.promise) writes.delete(dir);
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
