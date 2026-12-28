import path from 'node:path';
import { hasMediaExtension, isMediaContent } from './local-media-format.ts';
import { classifyDroppedFile } from '../../shared/asset-drop.ts';
import errors from '../../shared/local-image-errors.json' with { type: 'json' };
import { acceptsFrameMovie, selectVideoOutputs, textVideoSavers, type ComfyPromptOptions } from './comfy-workflow.ts';
import { localImageMime } from './local-image-format.ts';
import { localFailure, localResponseError } from './local-diagnostics.ts';
import { isVideoErrorDocument, validateVideo } from './local-video-output.ts';
import { invalidLocalImage, localOutputImageMime } from './local-image-output.ts';

// Both validation details and execution tracebacks can contain inputs. The canvas saves this message.
function numericNodeId(id: unknown): id is string | number {
  return (typeof id === 'string' || typeof id === 'number') && /^\d{1,9}$/.test(String(id));
}

export interface ComfyPromptResponse {
  prompt_id?: string;
  error?: { extra_info?: { node_id?: unknown } };
  node_errors?: Record<string, unknown>;
}

async function readComfyJson(response: Response) {
  return response.json().catch(error => {
    // A gateway can return HTML with HTTP 200. Keep parser excerpts out of canvas errors.
    if (error instanceof SyntaxError) return null;
    throw error;
  });
}

function isRelativeUploadPath(value: unknown): value is string {
  // Check both absolute path styles on every host. A colon alone is valid in a POSIX filename.
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0')
    && !path.win32.isAbsolute(value) && !value.split(/[\\/]/).includes('..');
}

export async function readComfyUploadName(response: Response) {
  if (!response.ok) {
    await response.body?.cancel();
    throw localResponseError(response.status, `ComfyUI /upload/image failed (HTTP ${response.status})`, 'input');
  }
  const upload = await readComfyJson(response);
  const name: unknown = upload?.name;
  const folder: unknown = upload?.subfolder;
  // Validate without trimming the server-assigned name. A queued graph must use it verbatim.
  if (!isRelativeUploadPath(name) || (folder != null && !isRelativeUploadPath(folder))) return;
  const leaf = name.split(/[\\/]/).at(-1);
  if (!leaf?.trim() || leaf === '.') return;
  return folder ? `${folder}/${name}` : name;
}

export async function readComfyPromptResponse(response: Response): Promise<ComfyPromptResponse> {
  const body = await readComfyJson(response);
  // Keep positive numeric IDs compatible. History needs an encodable, non-empty path segment.
  const id: unknown = body?.prompt_id;
  const value = typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? String(id) : id;
  const prompt_id = typeof value === 'string' && value.trim() && value !== '.' && value !== '..' && value.isWellFormed()
    ? value : undefined;
  return { prompt_id, error: body?.error, node_errors: body?.node_errors };
}

export function comfyPromptNodeLabel(result: ComfyPromptResponse | null) {
  const id = result?.error?.extra_info?.node_id;
  if (numericNodeId(id)) return '#' + id;
  const nodes = result?.node_errors;
  if (!nodes || typeof nodes !== 'object' || Array.isArray(nodes)) return;
  const fallback = Object.keys(nodes).find(numericNodeId);
  if (fallback) return '#' + fallback;
}

export async function readComfyHistoryEntry(response: Response, promptId: string) {
  if (!response.ok) {
    await response.body?.cancel();
    // The polling loop reuses the same credentials for the life of the job.
    if (response.status === 401 || response.status === 403) {
      throw localResponseError(response.status, `Local ComfyUI/FreeVideo /history failed (HTTP ${response.status})`);
    }
    return null;
  }

  // fail-open: retry an incomplete history response on the next poll of the same job.
  const history = (await response.json().catch(() => null)) as Record<string, Record<string, unknown>> | null;
  const entry = history?.[promptId];
  if (!entry || typeof entry !== 'object') return null;

  const status = entry.status as { status_str?: string; completed?: boolean; messages?: unknown[] } | undefined;
  const state = status?.status_str?.toLowerCase();
  if (state === 'error' || state === 'failed') {
    const messages = Array.isArray(status?.messages) ? status.messages : [];
    const event = messages.find(item => Array.isArray(item) && item[0] === 'execution_error');
    const id = Array.isArray(event) ? event[1]?.node_id : undefined;
    const hint = errors.backend_response['en-US'];
    const error = new Error(numericNodeId(id) ? '#' + id + ' · ' + hint : hint);
    throw localFailure(Object.assign(error, { code: 'comfy_execution_failed' }), 'backend_response');
  }
  return { entry, completed: status?.completed === true || state === 'success' };
}

export interface ComfyHistoryOutputItem {
  nodeIds?: string[];
  filename: string;
  subfolder?: string;
  type?: string;
  format?: string;
}

export function extractComfyOutputs(
  historyEntry: Record<string, unknown>,
  preferImages = false,
): ComfyHistoryOutputItem[] {
  const outputsObj = historyEntry.outputs as Record<string, Record<string, unknown>> | undefined;
  if (!outputsObj || typeof outputsObj !== 'object') return [];

  const keys = preferImages
    ? ['images', 'files', 'gifs', 'videos', 'video']
    : ['videos', 'video', 'gifs', 'files', 'images'];

  const found = new Map<string, ComfyHistoryOutputItem & { nodeIds: string[] }>();
  for (const [nodeId, nodeOut] of Object.entries(outputsObj)) {
    if (!nodeOut || typeof nodeOut !== 'object') continue;
    for (const k of keys) {
      const list = nodeOut[k];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item.filename !== 'string') continue;
        const key = `${item.type || 'output'}\0${item.subfolder || ''}\0${item.filename}`;
        // A preview and several savers can report the same file. Keep its
        // first position and every reporting node, including repeated keys.
        const previous = found.get(key);
        if (!previous) found.set(key, { ...item, nodeIds: [nodeId] });
        else if (previous.nodeIds.at(-1) !== nodeId) previous.nodeIds.push(nodeId);
      }
    }
  }
  return [...found.values()];
}

function inferMimeTypeFromFilename(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.mp4') return 'video/mp4';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return '';
}

// Custom nodes can return previews under video keys and MP4 files under gifs.
// Prefer recognizable signatures over labels, without requiring a particular codec.
function comfyOutputMime(buffer: Buffer, header: string | null, filename: string): string {
  if (!buffer.length) return '';
  const image = localImageMime(buffer);
  if (image) return image;
  const mime = header?.split(';')[0].trim().toLowerCase();
  const label = mime && mime !== 'application/octet-stream' ? mime : inferMimeTypeFromFilename(filename);
  // ISO BMFF also carries AVIF and HEIF. Only treat known movie brands as video.
  if (buffer.toString('latin1', 4, 8) === 'ftyp') {
    const brand = buffer.toString('latin1', 8, 12);
    if (brand === 'qt  ') return 'video/quicktime';
    if (/^(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(brand)) return label === 'video/quicktime' ? label : 'video/mp4';
  }
  if (buffer.toString('hex', 0, 4) === '1a45dfa3' && buffer.subarray(0, 128).includes('webm')) return 'video/webm';
  return label;
}

function matchingComfyMime(buffer: Buffer, header: string | null, filename: string, image = false) {
  if (image ? invalidLocalImage(buffer) : isVideoErrorDocument(buffer)) return;
  const mime = comfyOutputMime(buffer, header, filename);
  // Animated GIF is also a video output format in ComfyUI.
  if (mime === 'image/gif') return mime;
  return mime.startsWith(image ? 'image/' : 'video/') ? mime : undefined;
}

const extraSidecars = new Set(['.jsonl', '.xml', '.yaml', '.yml', '.log',
  '.latent', '.safetensors', '.npy', '.npz', '.pt', '.pth', '.ckpt', '.pkl', '.zip']);

// ComfyUI can list different media under the same key. Use the history metadata even when /view fails.
function mediaKind({ filename, format }: ComfyHistoryOutputItem) {
  return classifyDroppedFile(filename, typeof format === 'string' ? format : undefined)?.assetKind;
}

function couldBeImage(item: ComfyHistoryOutputItem) {
  const kind = mediaKind(item);
  if (kind) return kind === 'image';
  // Keep unlabelled candidates in the batch so a failed download cannot shift later frames.
  return !extraSidecars.has(path.extname(item.filename).toLowerCase()) && !hasMediaExtension(item.filename);
}

// An error page can have any label, and even the MIME type of the clip. Every video
// container has control bytes in its header, such as sizes and version numbers. Text
// has none, except for the zero next to each Latin character in UTF-16.
function isText(buffer: Buffer) {
  const prefix = buffer.toString('latin1', 0, 512);
  return /^(?:\xff\xfe|\xfe\xff)/.test(prefix) || /^[^\x00-\x08\x0b\x0e-\x1f\x7f]+$/.test(prefix)
    || /^(?:[\t\n\r -~\xa0-\xff]\0)+$/.test(prefix) || /^(?:\0[\t\n\r -~\xa0-\xff])+$/.test(prefix);
}

// ComfyUI can list GIFs as video. A declared movie cannot be replaced by a GIF.
function declaredVideoKind({ filename, format }: ComfyHistoryOutputItem) {
  const mime = typeof format === 'string' ? format.split(';')[0].trim().toLowerCase() : '';
  if (classifyDroppedFile(filename)?.assetKind === 'video') return 'movie';
  if (/\.gif$/i.test(filename) || mime === 'image/gif' || mime === 'video/gif') return 'gif';
  if (mime.startsWith('video/')) return 'movie';
}

function declaresVideo(item: ComfyHistoryOutputItem) {
  return declaredVideoKind(item) !== undefined;
}

function unlabelledFrame({ filename, format }: ComfyHistoryOutputItem) {
  const ext = path.extname(filename).toLowerCase();
  return !ext || (!extraSidecars.has(ext) && !classifyDroppedFile(filename, typeof format === 'string' ? format : undefined));
}

function incompleteFrameBatch() {
  return Object.assign(new Error('Incomplete local output batch'), { code: 'LOCAL_OUTPUT_INVALID' });
}

function invalidFrameGif() {
  return Object.assign(new Error('Invalid or incomplete GIF output'), { code: 'LOCAL_OUTPUT_INVALID' });
}

export const collectComfyOutputs = collectComfyOutputBatch.bind(null, {});

// Preview files can expire independently. Only fall back to them if no saved result succeeded.
export async function collectComfyOutputBatch(
  { frameOutputs, preferGif, workflow }: Partial<Pick<ComfyPromptOptions, 'frameOutputs' | 'preferGif' | 'workflow'>>,
  items: ComfyHistoryOutputItem[], image: boolean, signal: AbortSignal | undefined,
  download: (item: ComfyHistoryOutputItem) => Promise<{ buffer: Buffer; header: string | null; sourceUrl: string; status: number }>,
) {
  const saved = items.filter(item => item.type !== 'input' && item.type !== 'temp');
  const previews = items.filter(item => item.type === 'temp');
  let downloadError: Error | undefined, invalidOutput: Error | undefined, previewError: Error | undefined;
  // Check both node IDs and individual files. A missing saver or a
  // failed second download cannot be treated as a confirmed thumbnail.
  const sources = new Map<string, string[]>();
  const textSave = !image && !frameOutputs && preferGif !== undefined;
  const textSavers = textSave ? textVideoSavers(workflow) : undefined;
  const savers = frameOutputs ?? textSavers;
  const single = frameOutputs?.checked.size === 1 ? [...frameOutputs.primary] : textSavers?.single;
  let attempted = 0;
  const confirmThumbnails = frameOutputs?.confirmThumbnails;
  const pending = new Set(confirmThumbnails);
  const remaining = new Set(saved.filter(item => item.nodeIds?.some(id => pending.has(id))));
  for (const batch of [saved, previews]) {
    if (batch === previews && (pending.size || remaining.size)) break;
    const outputs = [];
    let missingOutput: Error | undefined;
    // A custom exporter can supply the next GIF even if the only dedicated saver disappears.
    const pendingGifs = new Set(savers?.gifSavers);
    const pendingMovies = new Set(savers && savers.movieSavers.size > 1 ? savers.movieSavers : []);
    let leadingEmptyMovie = false;
    let companionError: Error | undefined;
    let thumbnails = 0;
    for (const item of batch) {
      attempted++;
      const { filename } = item;
      const kind = image ? undefined : declaredVideoKind(item);
      // Resolve a synthetic history key once for both selection and saver accounting.
      // A single survivor after a failed download cannot establish identity.
      const synthetic = single && attempted === 1 && batch.length === 1 &&
        !item.nodeIds?.some(id => workflow && Object.hasOwn(workflow, id));
      const nodeIds = synthetic ? single : item.nodeIds;
      const gifSaver = nodeIds?.some(id => savers?.gifSavers.has(id));
      // Mixed filenames also apply to text workflows and custom exporters.
      const gifSlot = kind === 'gif' || (gifSaver && !kind && !path.extname(filename));
      const companionGif = gifSlot && batch === saved && !preferGif && saved.length > 1;
      // An unlabelled companion can be a movie or GIF. A replacement PNG
      // cannot establish that it was a thumbnail when history gives no hint.
      const unknownSlot = textSave && !kind && !path.extname(filename) && !mediaKind(item);
      const movieSlot = frameOutputs
        ? !gifSlot && acceptsFrameMovie(frameOutputs, nodeIds) && (kind === 'movie' || (!kind && unlabelledFrame(item)))
        : textSave && kind === 'movie';
      const checkImageSlot = image && couldBeImage(item);
      let file;
      try {
        file = await download(item);
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof Error)) throw error;
        if (companionGif) {
          companionError ??= error;
          downloadError ??= error;
          continue;
        }
        if (gifSlot || gifSaver || movieSlot || unknownSlot) missingOutput ??= error;
        if (batch === previews) previewError ??= error;
        else downloadError ??= error;
        if (checkImageSlot) missingOutput ??= error;
        continue;
      }
      const { buffer, header, sourceUrl, status } = file;
      const expectedClip = !image && (declaresVideo(item) || /^video\//i.test(header?.trim() ?? ''));
      // An empty HTTP 200 can be a placeholder. Never substitute a later clip or preview for a 204/205.
      if (expectedClip && (status === 204 || status === 205)) {
        throw Object.assign(new Error('Local generation completed without usable video output'), { code: 'LOCAL_OUTPUT_INVALID' });
      }
      const failedClip = expectedClip && isText(buffer);
      const mimeType = image ? localOutputImageMime(buffer) : matchingComfyMime(buffer, header, filename);
      if (mimeType && !failedClip) {
        if (movieSlot && kind === 'movie' && mimeType === 'image/gif') throw incompleteFrameBatch();
        // A GIF saver can return bad bytes even with a video content type.
        if (!image && (gifSlot || mimeType === 'image/gif') &&
            (localImageMime(buffer) !== 'image/gif' || buffer.at(-2) !== 0 || buffer.at(-1) !== 0x3b)) {
          if (!companionGif) throw invalidFrameGif();
          companionError ??= invalidFrameGif();
          continue;
        }
        outputs.push({ buffer, mimeType, sourceUrl });
        if (savers && nodeIds) {
          if (frameOutputs) sources.set(sourceUrl, nodeIds);
          const pendingSavers = mimeType === 'image/gif' ? pendingGifs : pendingMovies;
          for (const id of nodeIds) {
            pendingSavers.delete(id);
            if (frameOutputs?.genericSavers.has(id)) pendingMovies.delete(id);
          }
        }
        continue;
      }
      if (companionGif) {
        companionError ??= invalidFrameGif();
        continue;
      }
      // An empty response or a still in a saved GIF slot must not renumber the next animation.
      if (gifSlot) missingOutput ??= invalidFrameGif();
      const still = !image && localImageMime(buffer);
      if (still && !kind && !unknownSlot) {
        thumbnails++;
        // A generic saver can be a thumbnail, but an absent one cannot be assumed to be one.
        for (const id of item.nodeIds ?? []) if (frameOutputs?.genericSavers.has(id)) pendingMovies.delete(id);
      } else if (movieSlot || unknownSlot) {
        // Text workflows can emit an empty placeholder before a movie-only batch.
        if (!frameOutputs && !outputs.length && !buffer.length) leadingEmptyMovie = true;
        else missingOutput ??= incompleteFrameBatch();
      }
      if (remaining.has(item) && still) {
        for (const id of item.nodeIds ?? []) pending.delete(id);
        remaining.delete(item);
      }
      const declared = matchingComfyMime(Buffer.from([0]), null, filename, image)
        || matchingComfyMime(Buffer.from([0]), header, '', image)
        || (image && mediaKind(item) === 'image');
      // Only an image or a known sidecar may leave this slot. Anything else could be a failed frame.
      // An error can come back under any label, so without a telling file name only the content counts.
      const imageSlot = checkImageSlot || (image && couldBeImage({ filename }));
      if (!declared && (imageSlot ? isMediaContent(buffer) : matchingComfyMime(buffer, header, filename, !image))) continue;
      const error = Object.assign(new Error('Local generation completed without usable output'), { code: 'LOCAL_OUTPUT_INVALID' });
      if (batch === saved) invalidOutput ??= error;
      if (imageSlot) missingOutput ??= error;
      if (failedClip) missingOutput ??= error;
    }
    const confirmed = !!confirmThumbnails?.size && !pending.size && !remaining.size;
    if (outputs.length) {
      const checkVideo = !image && (frameOutputs || preferGif !== undefined);
      const selected = checkVideo
        ? selectVideoOutputs(outputs, frameOutputs, sources, preferGif, confirmed) : outputs;
      // The saver numbers files by position. Dropping a failed output would shift later ones.
      if (missingOutput) throw missingOutput;
      if (leadingEmptyMovie && outputs.some(file => file.mimeType === 'image/gif')) throw incompleteFrameBatch();
      const loneMovie = selected.length === 1 && selected[0].mimeType.startsWith('video/');
      // Only a lone GIF beside one verified movie can fail without shifting later takes.
      // Wait for all downloads so a thumbnail counts the same in either history order.
      if (companionError && (saved.length - thumbnails !== 2 || !loneMovie)) {
        throw companionError;
      }
      const missingGif = batch === saved && pendingGifs.size > 0;
      if (missingGif && (!loneMovie || savers?.gifSavers.size !== 1)) throw incompleteFrameBatch();
      if (batch === saved && pendingMovies.size) throw incompleteFrameBatch();
      // A MIME label or an ftyp prefix cannot establish that a numbered take is playable.
      if (checkVideo && (preferGif === false || selected.length > 1 || companionError || missingGif)) {
        for (const file of selected) if (file.mimeType.startsWith('video/')) await validateVideo(file.buffer, signal);
      }
      return selected;
    }
  }
  if (downloadError) throw downloadError;
  if (invalidOutput) throw invalidOutput;
  if (previewError) throw previewError;
  const kind = image ? 'image' : 'video';
  throw Object.assign(new Error(`Local generation completed without usable ${kind} output`), { code: 'LOCAL_OUTPUT_INVALID' });
}
