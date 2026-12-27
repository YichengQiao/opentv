import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareComfyVideoWorkflow } from '../server/providers/comfy-workflow.ts';
import { generateLocalVideo } from '../server/providers/local-video.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';
import { isolateLocalWorkflows } from './helpers/local-workflows.ts';

for (const engine of ['comfyui', 'freevideo']) {
  test(engine + ' validates concatenated frame paths at the loader and preserves the submitted links', async t => {
    isolateLocalWorkflows(t);
    const dir = await mkdtemp(join(tmpdir(), 'frame-path-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await mkdir(join(dir, 'input', 'frames'), { recursive: true });
    const image = makeValidPng(1, 2, 3), lastImage = makeValidPng(4, 5, 6);
    const opts = { notes: 'engine=' + engine, baseUrl: 'http://127.0.0.1:8188', model: 'local/minimax-h3-fl2va',
      prompt: 'shot', mode: 'first-last-frame' as const, image, lastImage };
    const spec = (a: unknown, b: unknown, delimiter: unknown, loader = 'VHS_LoadImagePath') => JSON.stringify({
      start: { class_type: 'VHS_LoadImagePath', inputs: { image: 'input/{{FIRST_FRAME}}' } },
      end: { class_type: loader, inputs: { image: ['path', 0] } },
      path: { class_type: 'StringConcatenate', inputs: { string_a: a, string_b: b, delimiter } },
      dir: { class_type: 'PrimitiveString', inputs: { value: 'input/' } },
      slash: { class_type: 'PrimitiveStringMultiline', inputs: { value: '/' } },
    });
    const trimmed = (string: unknown, mode: unknown, loader?: string, output = 0) => JSON.stringify({
      ...JSON.parse(spec(['trim', output], '{{LAST_FRAME}}', '', loader)),
      trim: { class_type: 'StringTrim', inputs: { string, mode } },
      frames: { class_type: 'FramePair', inputs: { first: ['start', 0], last: ['end', 0] } },
      save: { class_type: 'VHS_VideoCombine', inputs: { images: ['frames', 0] } },
      pasted: { class_type: 'PrimitiveStringMultiline', inputs: { value: ' input/ ' } },
      mode: { class_type: 'PrimitiveString', inputs: { value: 'Both' } },
    });
    const check = (graph: string) => prepareComfyVideoWorkflow(graph, 0, undefined, { image, lastImage });
    const run = (graph: string) => generateLocalVideo(opts, { OPENTV_LOCAL_H3_WORKFLOW: graph });
    let uploads = 0, prompts = 0;
    const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      switch (new URL(url).pathname) {
        case '/upload/image': {
          const name = 'shot ' + ++uploads + '.png';
          const png = (init.body as FormData).get('image') as File;
          await writeFile(join(dir, 'input', 'frames', name), Buffer.from(await png.arrayBuffer()));
          return Response.json({ name, subfolder: 'frames' });
        }
        case '/prompt': {
          const graph = JSON.parse(String(init.body)).prompt;
          assert.deepEqual(graph.end.inputs.image, ['path', 0]);
          const { string_a, string_b, delimiter } = graph.path.inputs;
          const value = (v: string | [string, number]) => typeof v === 'string' ? v : graph[v[0]].inputs.value;
          let prefix = value(string_a);
          if (graph.trim) {
            assert.deepEqual(graph.save.inputs.images, ['frames', 0]);
            assert.deepEqual(graph.frames.inputs.last, ['end', 0]);
            assert.deepEqual(string_a, ['trim', 0]);
            const { string, mode } = graph.trim.inputs;
            const text = value(string);
            const side = value(mode);
            prefix = side === 'Left' ? text.trimStart() : side === 'Right' ? text.trimEnd() : text.trim();
          }
          const end = prefix + value(delimiter) + value(string_b);
          assert.deepEqual(await readFile(join(dir, graph.start.inputs.image)), image);
          assert.deepEqual(await readFile(join(dir, end)), lastImage);
          prompts++;
          return Response.json({ prompt_id: 'job' });
        }
        case '/history/job': return Response.json({ job: { outputs: { result: { videos: [{ filename: 'clip.mp4' }] } } } });
        case '/view': return new Response(new Uint8Array(VALID_MP4_BUFFER));
        default: throw new Error('Unexpected route');
      }
    });
    const last = '{{LAST_FRAME}}';
    for (const graph of [
      trimmed(['trim', 0], 'Both'), trimmed('input/', ['trim', 0]), trimmed('input/', ['missing', 0]),
      trimmed('input/', 'Both', undefined, 1), trimmed(' input/ ', 'Both', 'LoadImage'),
      trimmed(' input/../ ', 'Both'), trimmed('input/ ', 'Left'), trimmed(' input/ ', 'Unknown'),
      spec(['path', 0], last, ''), spec('input/', last, ['missing', 0]), spec(['dir', 1], last, ''),
      spec('input/', last, '', 'LoadImage'), spec('input/../', last, ''), spec('input/{{LAST', '_FRAME}}', ''),
    ]) {
      await assert.rejects(check(graph), /LAST_FRAME/);
      await assert.rejects(run(graph), /LAST_FRAME/);
    }
    assert.equal(fetch.mock.callCount(), 0);
    // Python strips the record separator but preserves a byte order mark.
    await check(trimmed('input/\x1e', 'Right'));
    await assert.rejects(check(trimmed('input/\ufeff', 'Right')), /LAST_FRAME/);
    const valid = [
      spec('input/', last, ''), spec(['dir', 0], last, ''), spec('input', last, ['slash', 0]),
      trimmed(' input/ ', 'Both'), trimmed(['pasted', 0], ['mode', 0]),
      trimmed('\tinput/', 'Left'), trimmed('input/\n', 'Right'),
    ];
    for (const graph of valid) {
      await check(graph);
      await run(graph);
    }
    assert.equal(uploads, valid.length * 2);
    assert.equal(prompts, valid.length);
  });

  test(engine + ' requires connected frame loaders when the video output is known', async t => {
    isolateLocalWorkflows(t);
    const image = makeValidPng(1, 2, 3), lastImage = makeValidPng(4, 5, 6);
    const opts = { notes: 'engine=' + engine, baseUrl: 'http://127.0.0.1:8188', model: 'local/minimax-h3-fl2va',
      prompt: 'shot', mode: 'first-last-frame' as const, image, lastImage };
    const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected upload'); });
    for (const [output, field] of [['SaveVideo', 'video'], ['SaveVideo', 'images'], ['VHS_VideoCombine', 'images'],
      ['SaveAnimatedWEBP', 'images']]) {
      const graph = (end: string, sink = output) => JSON.stringify({
        first: { class_type: 'LoadImage', inputs: { image: '{{FIRST_FRAME}}' } },
        last: { class_type: 'LoadImage', inputs: { image: '{{LAST_FRAME}}' } },
        stale: { class_type: 'LoadImage', inputs: { image: 'old.png' } },
        preview: { class_type: 'PreviewImage', inputs: { images: ['last', 0] } },
        frames: { class_type: 'FramePair', inputs: { first: ['first', 0], last: [end, 0] } },
        save: { class_type: sink, inputs: { [field]: ['frames', 0], filename_prefix: ['last', 0] } },
      });
      const check = (spec: string) => prepareComfyVideoWorkflow(spec, 0, undefined, { image, lastImage });
      await assert.rejects(check(graph('stale')), /LAST_FRAME/);
      await assert.rejects(generateLocalVideo(opts, { OPENTV_LOCAL_H3_WORKFLOW: graph('stale') }), /LAST_FRAME/);
      await check(graph('last'));
      await check(graph('last', 'CustomMovieOutput'));
      await assert.rejects(check(graph('frames')), /LAST_FRAME/);
    }
    assert.equal(fetch.mock.callCount(), 0);
  });
}
