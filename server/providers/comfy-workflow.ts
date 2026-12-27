import { readFile } from 'node:fs/promises';
import { win32 } from 'node:path';
import { NodeValidationError, validationMessage } from '../../shared/node-validation.ts';
import type { LocalGenerationResult, LocalVideoGenerationOptions } from './local-video.ts';

export type VideoFrameInputs = Pick<LocalVideoGenerationOptions, 'image' | 'lastImage' | 'referenceImages'>;
type ComfyNode = { class_type: string; inputs: Record<string, unknown> };
type Graph = Record<string, ComfyNode>;
export type PreparedImageWorkflow = { graph?: Graph; referenceCount: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isGraph(value: unknown): value is Graph {
  return isRecord(value) && Object.keys(value).length > 0 && Object.values(value).every(node =>
    isRecord(node) && typeof node.class_type === 'string' && node.class_type.trim() && isRecord(node.inputs));
}

async function readGraph(spec: string, setting: string, numbers?: Record<string, number>): Promise<Graph> {
  let graph: unknown;
  try {
    const text = spec.startsWith('{') ? spec : await readFile(spec, 'utf8');
    // Legacy video templates allow bare numeric tokens. Preserve quotes around string inputs.
    const json = text.replace(/^\uFEFF/, '');
    graph = JSON.parse(numbers ? json.replace(placeholder, (token, key) =>
      Object.hasOwn(numbers, key) ? String(numbers[key]) : token) : json);
  } catch {
    // Filesystem and JSON errors can include local paths or fragments of a private workflow.
    throw new NodeValidationError(`Cannot read ${setting}. Provide a readable ComfyUI API JSON file or inline JSON.`);
  }
  if (!isGraph(graph)) throw new NodeValidationError(`Export ${setting} in ComfyUI API format with class_type and inputs per node.`);
  return graph;
}

const placeholder = /\{\{([A-Z0-9_]+)\}\}/g;

function isFrameField(key: string, node: string) {
  // These loaders read only image. Extra fields can point at a different file.
  if (node === 'LoadImage' || node === 'VHS_LoadImagePath') return key === 'image';
  // Custom nodes use both source_image and firstFrameImage, sometimes numbered.
  const field = key.toLowerCase().replace(/[_ -]/g, '').replace(/\d+$/, '');
  // Save nodes can use the same filename fields for their output.
  if (/^(?:file(?:name|path)s?|paths?)$/.test(field)) return !/save|export|output|writer|preview|combine/i.test(node);
  if (/^(?:start|end|refs?|references?)$/.test(field)) return true;
  const input = field.replace(/^(?:start|end|first|last|input|reference|ref|source|target|init)/, '');
  return /^(?:frames?|(?:frame)?images?)(?:paths?|list|files?|names?)?$/.test(input);
}

function frameSlot(value: string, node: string) {
  // VideoHelperSuite strips pasted whitespace and double quotes before lookup.
  if (node === 'VHS_LoadImagePath') value = value.trim().replace(/^"|"$/g, '');
  const path = value.replace(/ \[input\]$/, '');
  // LoadImage resolves relative names under the input directory. An extra
  // folder could silently select an older image with the same assigned name.
  const absolute = win32.isAbsolute(path);
  if (node === 'LoadImage' && !absolute) return path.replace(/^(?:\.[\\/]+)+/, '');
  // Compare only the filename. Resolving the path on the Studio host would
  // lose parent segments and use the wrong working directory for remote engines.
  const parts = path.split(/[\\/]/);
  const filename = parts.pop()!;
  if (parts.includes('..')) return '';
  // Keep relative folders with interior spaces, but reject URLs and prose
  // prepended to a rooted path. The engine can use either slash direction.
  if (!absolute && parts.some(dir => dir !== dir.trim() || dir.includes(':'))) return '';
  return filename;
}

const stringNodes = new Set(['PrimitiveString', 'PrimitiveStringMultiline', 'StringConcatenate', 'StringTrim']);

function frameLiterals(graph: Graph) {
  // Only follow output zero of known string nodes. An in-progress lookup
  // resolves to undefined on a cycle, and shared inputs are read once.
  const cache = new Map<string, string | undefined>();
  function read(value: unknown, depth = 0): string | undefined {
    if (!Array.isArray(value)) {
      const literal = isRecord(value) ? value.__value__ : value;
      if (typeof literal !== 'string') return;
      // Binding happens before concatenation. Two fragments that only form a
      // placeholder after joining will never receive an upload name.
      return literal.replace(/\{\{[A-Z0-9_]+\}\}|[{}]/g, part => part.length === 1 ? '_' : part);
    }
    const [id, output] = value;
    if (value.length !== 2 || typeof id !== 'string' || output !== 0) return;
    if (cache.has(id)) return cache.get(id);
    const node = graph[id];
    if (!node || !stringNodes.has(node.class_type) || depth >= 256) return;
    cache.set(id, undefined);
    const { inputs } = node;
    let result: string | undefined;
    if (node.class_type === 'StringConcatenate') {
      const a = read(inputs.string_a, depth + 1);
      const b = read(inputs.string_b, depth + 1);
      const delimiter = read(inputs.delimiter, depth + 1);
      // Repeatedly joining a node with itself can expand a tiny graph exponentially.
      if (a !== undefined && b !== undefined && delimiter !== undefined && a.length + b.length + delimiter.length <= 32768) {
        result = a + delimiter + b;
      }
    } else if (node.class_type === 'StringTrim') {
      const text = read(inputs.string, depth + 1);
      const mode = read(inputs.mode, depth + 1);
      if (text !== undefined && (mode === 'Both' || mode === 'Left' || mode === 'Right')) {
        // Python str.strip includes the ASCII separators and leaves a BOM intact.
        const whitespace = /[\p{White_Space}\x1c-\x1f]/u;
        let start = 0, end = text.length;
        if (mode !== 'Right') while (start < end && whitespace.test(text[start])) start++;
        if (mode !== 'Left') while (end > start && whitespace.test(text[end - 1])) end--;
        result = text.slice(start, end);
      }
    } else result = read(inputs.value, depth + 1);
    cache.set(id, result);
    return result;
  }
  return (value: unknown) => Array.isArray(value) ? read(value) : isRecord(value) ? value.__value__ : value;
}

// Only a known false value makes a VHS output temporary. Keep unknown
// controls on the saved path and leave the submitted graph untouched.
function isTemporaryOutput(graph: Graph, value: unknown) {
  const seen = new Set<string>();
  while (Array.isArray(value)) {
    const [id, slot] = value;
    if (value.length !== 2 || typeof id !== 'string' || slot !== 0 || seen.has(id)) return false;
    const node = graph[id];
    if (node?.class_type !== 'PrimitiveBoolean') return false;
    seen.add(id);
    value = node.inputs.value;
  }
  return (isRecord(value) ? value.__value__ : value) === false;
}

// Custom exporters can be the only saved movie alongside built-in previews.
// Avoid treating an intermediate video generator or a still saver as an output.
function isCustomMovieOutput(name: string, format: unknown) {
  if (/preview/i.test(name)) return false;
  if (typeof format === 'string' && /^(?:image|audio)\//i.test(format)) return false;
  if (!/save|export|writer|output|sink|mux/i.test(name)) return false;
  return /video|movie|mp4|webm|mkv/i.test(name) || !/image|audio|gif|webp|png|mask|text/i.test(name);
}

// A loader used only by a preview cannot supply a frame to the saved movie.
// Start from the media link, ignoring the output's filename and other settings.
function videoDependencies(graph: Graph, literal: ReturnType<typeof frameLiterals>) {
  const movies = new Set<ComfyNode>();
  const customMovies = new Set<ComfyNode>();
  const gifs = new Set<ComfyNode>();
  const temporaryMovies = new Set<ComfyNode>();
  const temporaryGifs = new Set<ComfyNode>();
  const images = new Set<ComfyNode>();
  function follow(nodes: Set<ComfyNode>, link: unknown) {
    if (!Array.isArray(link) || link.length !== 2) return;
    const [id, slot] = link;
    if (typeof id === 'string' && Object.hasOwn(graph, id) && Number.isInteger(slot) && slot >= 0) {
      nodes.add(graph[id]);
    }
  }
  for (const { class_type, inputs } of Object.values(graph)) {
    if (class_type === 'SaveVideo') follow(movies, inputs.video ?? inputs.images);
    else if (class_type === 'SaveWEBM') follow(movies, inputs.images);
    else if (class_type === 'VHS_VideoCombine') {
      const format = literal(inputs.format);
      const temporary = isTemporaryOutput(graph, inputs.save_output);
      if (format === 'image/gif') follow(temporary ? temporaryGifs : gifs, inputs.images);
      else if (typeof format === 'string' && format.startsWith('image/')) follow(images, inputs.images);
      else follow(temporary ? temporaryMovies : movies, inputs.images);
    } else if (class_type === 'SaveAnimatedGIF') follow(gifs, inputs.images);
    else if (class_type === 'SaveAnimatedWEBP' || class_type === 'SaveAnimatedPNG') follow(images, inputs.images);
    else if (isCustomMovieOutput(class_type, literal(inputs.format)) && !isTemporaryOutput(graph, inputs.save_output)) {
      // Trace media, never a filename or an unrelated control link.
      for (const [key, value] of Object.entries(inputs)) {
        if (/^(?:(?:input|source)[ _-]?)?(?:videos?|movies?|clips?|frames?|images?|batch|pixels)$/i.test(key)) {
          follow(customMovies, value);
        }
      }
    }
  }
  // The video collector accepts saved GIFs but skips WebP and PNG, falling
  // back to temporary clips. Keep image-only graphs usable as a last resort.
  const connected = [movies, customMovies, gifs, temporaryMovies, temporaryGifs].find(nodes => nodes.size) ?? images;
  // Set iteration visits newly discovered nodes once, including in cyclic graphs.
  for (const node of connected) {
    for (const value of Object.values(node.inputs)) follow(connected, value);
  }
  // Custom output nodes may not expose a recognizable media link.
  return connected.size ? connected : Object.values(graph);
}

// Match the movie-first frame check when history starts with a GIF.
// Keep every other file in history order, including any additional movies.
export function preferFrameMovie(result: LocalGenerationResult) {
  const { outputs } = result;
  if (outputs[0]?.mimeType !== 'image/gif') return result;
  const index = outputs.findIndex(output => output.mimeType.startsWith('video/'));
  if (index < 1) return result;
  return { ...result, outputs: [outputs[index], ...outputs.slice(0, index), ...outputs.slice(index + 1)] };
}

function checkFrameInputs(graph: Graph, { image, lastImage, referenceImages = [] }: VideoFrameInputs) {
  const slots = new Set<string>();
  const frameLiteral = frameLiterals(graph);
  for (const { class_type, inputs } of videoDependencies(graph, frameLiteral)) {
    // A string only counts at its destination, under that loader's path rules.
    if (stringNodes.has(class_type)) continue;
    // These output nodes consume links, never uploaded filenames.
    if (/^(?:SaveImage|PreviewImage|SaveVideo|SaveWEBM|SaveAnimated(?:WEBP|PNG|GIF)|VHS_VideoCombine)$/i.test(class_type)) continue;
    for (const [key, value] of Object.entries(inputs)) {
      if (!isFrameField(key, class_type)) continue;
      const literal = frameLiteral(value);
      const items = Array.isArray(literal) ? literal : [literal];
      if (items.every(item => typeof item === 'string')) {
        // Normalize for comparison only. Binding preserves the loader's path and annotation.
        for (const item of items) slots.add(frameSlot(item, class_type));
      }
    }
  }
  for (const [key, frame] of [['FIRST_FRAME', image], ['LAST_FRAME', lastImage]] as const) {
    if (!frame || slots.has('{{' + key + '}}')) continue;
    // The uploader reuses a frame for numbered references to the same file.
    if (referenceImages.some((ref, i) => ref === frame && slots.has('{{REF_IMAGE_' + (i + 1) + '}}'))) continue;
    throw new NodeValidationError('OPENTV_LOCAL_H3_WORKFLOW needs {{' + key + '}} in a frame input.');
  }
}

function collectInputs(value: unknown, names: Set<string>) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(placeholder)) names.add(match[1]);
  } else if (Array.isArray(value) || isRecord(value)) {
    for (const item of Object.values(value)) collectInputs(item, names);
  }
}

function bind(value: unknown, vars: Record<string, string | number>): unknown {
  if (Array.isArray(value)) return value.map(item => bind(item, vars));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, bind(v, vars)]));
  if (typeof value !== 'string') return value;

  // Keep numeric inputs numeric. Never expand tokens inside a prompt or an uploaded filename.
  const key = /^\{\{([A-Z0-9_]+)\}\}$/.exec(value)?.[1];
  if (key && Object.hasOwn(vars, key)) return vars[key];
  return value.replace(placeholder, (token, name) => Object.hasOwn(vars, name) ? String(vars[name]) : token);
}

export async function prepareComfyVideoWorkflow(
  spec: string | undefined, referenceCount: number,
  // Preflight only needs to parse the graph. Dispatch supplies the actual numeric inputs.
  numbers: Record<string, number> = { WIDTH: 1, HEIGHT: 1, FRAMES: 1, FPS: 1, SEED: 0 },
  frames?: VideoFrameInputs,
) {
  if (!spec) {
    if (referenceCount > 1) {
      throw new NodeValidationError(validationMessage('video_ref_single_image', 'en-US'), 'video_ref_single_image');
    }
    return;
  }
  const graph = await readGraph(spec, 'OPENTV_LOCAL_H3_WORKFLOW', numbers);
  if (frames?.image || frames?.lastImage) checkFrameInputs(graph, frames);
  // A shared graph may have an unused reference branch in frame or text mode.
  if (referenceCount > 0) {
    const names = new Set<string>();
    for (const node of Object.values(graph)) collectInputs(node.inputs, names);
    const slots = [...names].filter(name => name.startsWith('REF_IMAGE_'));
    if (slots.length !== referenceCount || slots.some((_, i) => !names.has('REF_IMAGE_' + (i + 1)))) {
      throw new NodeValidationError('OPENTV_LOCAL_H3_WORKFLOW needs one slot per reference image, numbered from {{REF_IMAGE_1}} without gaps.');
    }
  }
  // Keep the checked graph in memory until the server assigns the upload names.
  return (vars: Record<string, string>, references: string[]) => {
    const inputs: Record<string, string> = { ...vars, REF_IMAGE_1: '' };
    for (const [i, name] of references.entries()) inputs['REF_IMAGE_' + (i + 1)] = name;
    return bind(graph, inputs) as Graph;
  };
}

export async function prepareComfyImageWorkflow(
  textSpec: string | undefined, editSpec: string | undefined, directCount: number, optionalCount: number,
): Promise<PreparedImageWorkflow> {
  let referenceCount = directCount + optionalCount;
  const spec = referenceCount ? editSpec : textSpec;
  const setting = referenceCount ? 'OPENTV_LOCAL_H3_IMAGE_EDIT_WORKFLOW' : 'OPENTV_LOCAL_H3_IMAGE_WORKFLOW';
  const graph = spec ? await readGraph(spec, setting) : undefined;
  if (graph) {
    const names = new Set<string>();
    for (const node of Object.values(graph)) collectInputs(node.inputs, names);
    if (!names.has('PROMPT')) throw new NodeValidationError(`${setting} needs a {{PROMPT}} input.`);
    const slots = [...names].filter(name => name.startsWith('REF_IMAGE_'));
    if (!referenceCount && slots.length) throw new NodeValidationError(`Use {{REF_IMAGE_1}} only in the image edit workflow. Check ${setting}.`);
    const hasGap = slots.some((_, i) => !names.has('REF_IMAGE_' + (i + 1)));
    if (referenceCount && (!slots.length || hasGap)) {
      throw new NodeValidationError(`${setting} needs image slots numbered from {{REF_IMAGE_1}} without gaps.`);
    }
    // Only a valid edit graph may fall back when the optional character images do not fit.
    if (optionalCount && slots.length !== referenceCount) {
      referenceCount = directCount;
      if (!referenceCount) return prepareComfyImageWorkflow(textSpec, editSpec, 0, 0);
    }
    if (slots.length !== referenceCount) {
      throw new NodeValidationError(`${setting} must have one slot per image starting at {{REF_IMAGE_1}}. Expected ${referenceCount}, found ${slots.length}.`);
    }
  } else if (referenceCount > 1) {
    throw new NodeValidationError(`For multiple references, set ${setting} with slots {{REF_IMAGE_1}}, {{REF_IMAGE_2}} and so on.`);
  }
  return { graph, referenceCount };
}

export async function buildComfyImageWorkflow(
  graph: Graph | undefined,
  input: { prompt: string; negativePrompt?: string; width: number; height: number; seed: number },
  uploads: Array<() => Promise<string>>,
): Promise<Graph> {
  const { prompt, negativePrompt, width, height, seed } = input;
  if (graph) {
    const vars: Record<string, string | number> = {
      PROMPT: prompt, NEGATIVE_PROMPT: negativePrompt ?? '', WIDTH: width, HEIGHT: height, SEED: seed,
    };
    for (const [i, upload] of uploads.entries()) vars['REF_IMAGE_' + (i + 1)] = await upload();
    for (const node of Object.values(graph)) {
      node.inputs = bind(node.inputs, vars) as ComfyNode['inputs'];
    }
    return graph;
  }

  const refName = await uploads[0]?.();
  const builtin: Graph = {
    '1': {
      class_type: 'MiniMaxH3ImageGenerate',
      inputs: {
        prompt, ...(negativePrompt ? { negative_prompt: negativePrompt } : {}), width, height, seed,
        ...(refName ? { reference_image: ['3', 0] } : {}),
      },
    },
    '2': { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'opentv_h3_img' } },
  };
  if (refName) builtin['3'] = { class_type: 'LoadImage', inputs: { image: refName } };
  return builtin;
}
