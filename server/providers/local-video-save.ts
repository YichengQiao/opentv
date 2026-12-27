import { constants, type Stats } from 'node:fs';
import { access, readlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from '../projects/project-files.ts';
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

type Undo = () => Promise<void>;

async function overwrite(handle: FileHandle, data: Buffer, progress?: (written: number) => void) {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset, offset);
    if (!bytesWritten) throw new Error('The video write made no progress.');
    offset += bytesWritten;
    progress?.(offset);
  }
  // Leave the old tail in place until every new byte has been written.
  await handle.truncate(data.length);
}

async function checkPrefix(handle: FileHandle, data: Buffer, length: number) {
  const chunk = Buffer.allocUnsafe(Math.min(length, 64 * 1024));
  for (let offset = 0; offset < length;) {
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, length - offset), offset);
    if (!bytesRead || !chunk.subarray(0, bytesRead).equals(data.subarray(offset, offset + bytesRead))) {
      throw new Error('The video was edited during the save.');
    }
    offset += bytesRead;
  }
}

// A replacement inode would lose the original ACL or require a privileged
// ownership change. Keep the writable handle pinned through rollback instead.
async function updateExisting(file: Destination, handle: FileHandle, backup: string, undo: Undo[]) {
  let written = 0;
  let after: Stats | undefined;
  undo.push(async () => {
    if (!written && file.buffer.length) return;
    if (!after) throw new Error('Cannot verify the partially written video.');
    const original = await readFile(backup);
    await checkPrefix(handle, file.buffer, written);
    await guards(file.target, after).beforeRename();
    assertActiveLibrary();
    await overwrite(handle, original);
  });
  try {
    await overwrite(handle, file.buffer, count => { written = count; });
  } finally {
    after = await handle.stat();
  }
  await guards(file.target, after).beforeRename();
}

async function publish(outputs: Destination[]) {
  const stages = new Map<string, string>();
  const handles: FileHandle[] = [];
  const identities = new Set<string>();
  const files = [];
  let keepBackups = false;
  try {
    for (const [i, output] of outputs.entries()) {
      const { target } = output;
      const dir = path.dirname(target);
      let stage = stages.get(dir);
      if (!stage) {
        stage = await mkdtemp(path.join(dir, '.opentv-video-'));
        stages.set(dir, stage);
      }
      const previous = await existing(target);
      if (previous) {
        if (!previous.isFile()) {
          throw Object.assign(new Error('Expected a video file destination.'), { code: previous.isDirectory() ? 'EISDIR' : 'EINVAL' });
        }
        const identity = previous.dev + ':' + previous.ino;
        if (identities.has(identity)) throw new Error('Multiple clips resolve to the same file.');
        identities.add(identity);
        const handle = await open(target, 'r+');
        handles.push(handle);
        const opened = await handle.stat();
        if (opened.dev !== previous.dev || opened.ino !== previous.ino) throw new Error('The video destination changed.');
        const backup = path.join(stage, i + '.old');
        await copyFile(target, backup, constants.COPYFILE_FICLONE);
        await access(backup, constants.R_OK);
        files.push({ ...output, previous, backup, handle });
      } else {
        const next = path.join(stage, String(i));
        await writeFile(next, output.buffer, { flag: 'wx' });
        files.push({ ...output, previous, next, staged: await lstat(next) });
      }
    }

    const undo: Undo[] = [];
    try {
      for (const file of files) {
        const check = guards(file.target, file.previous);
        const beforeRename = async () => {
          if (await resolveTarget(file.savedPath) !== file.target) throw new Error('The video destination changed.');
          await check.beforeRename();
        };
        if (file.previous) {
          await beforeRename();
          assertActiveLibrary();
          await updateExisting(file, file.handle, file.backup, undo);
        } else {
          await renameWithRetry(file.next, file.target, { ...check, beforeRename });
          undo.push(() => renameWithRetry(file.target, file.next, guards(file.target, file.staged)));
        }
      }
    } catch (error) {
      for (const restore of undo.reverse()) {
        try {
          await restore();
        } catch {
          // Never delete the remaining originals when a restore itself fails.
          keepBackups = true;
        }
      }
      if (keepBackups) throw new RollbackError('Video rollback failed. Check the .opentv-video- folder in the output directory for backups.', { cause: error });
      throw error;
    }
  } finally {
    for (const handle of handles) {
      await handle.close().catch(() => { console.warn('Could not close a local video file.'); });
    }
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
