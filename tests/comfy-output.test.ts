import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderService } from '../server/providers/store.ts';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import JSZip from 'jszip';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import { it, beforeEach, type TestContext } from 'node:test';
import { isolateLocalWorkflows } from './helpers/local-workflows.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { generateLocalImage, generateLocalVideo } from '../server/providers/local-video.ts';
import { localDiagnostics } from '../server/providers/local-diagnostics.ts';
import { formatUserError } from '../web/src/utils/errorDisplay.ts';
import { localMediaMessage } from '../web/src/i18n/local-media.ts';
import { classifyTrackingError } from '../shared/tracking-config.ts';
import { operationFailure } from '../server/workflows/http-jobs.ts';

beforeEach(t => { if ('mock' in t) isolateLocalWorkflows(t); });

const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d6d703431', 'hex');
type Candidate = [
  filename: string, body: Buffer, mime?: string, status?: number | 'disconnect' | 'truncated',
  type?: string | null, format?: string, response?: { range?: string; gzip?: boolean; chunked?: boolean; cutAt?: number },
];

async function workflow(t: TestContext, files: Candidate[], onView?: () => void, duplicate = false) {
  const outputs = Object.fromEntries(files.map(([filename, , , , type, format], index) => [
    index, { [filename.endsWith('.png') ? 'images' : 'videos']: [{ filename, type, format }] },
  ]));
  if (duplicate && files[0]) {
    const first = Object.values(outputs[0])[0];
    outputs.duplicate = { videos: first, gifs: first };
  }
  const server = createServer((req, res) => {
    req.resume();
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === '/object_info') return res.end(JSON.stringify({ FreeVideoGenerate: {}, SaveVideo: {} }));
    if (url.pathname === '/object_info/MiniMaxH3ImageGenerate') return res.end(JSON.stringify({ MiniMaxH3ImageGenerate: {} }));
    if (url.pathname === '/view') {
      onView?.();
      const [, body, mime, status = 200, , , response] = files.find(([name]) => name === url.searchParams.get('filename'))!;
      if (response?.range) res.setHeader('Content-Range', response.range);
      if (response?.gzip) res.setHeader('Content-Encoding', 'gzip');
      if (status === 'disconnect') return res.destroy();
      if (status === 'truncated') {
        res.writeHead(200, { 'Content-Length': body.length + 1, Connection: 'close' });
      } else {
        res.statusCode = status;
      }
      if (mime) res.setHeader('Content-Type', mime);
      if (response?.cutAt !== undefined) {
        res.setHeader('Content-Length', body.length);
        res.setHeader('Connection', 'close');
        return res.end(body.subarray(0, response.cutAt));
      }
      if (response?.chunked) res.flushHeaders();
      res.end(body);
      return;
    }
    res.end(JSON.stringify(url.pathname === '/prompt' ? { prompt_id: 'job' }
      : url.pathname === '/history/job' ? { job: { status: { completed: true }, outputs } } : {}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { baseUrl: 'http://127.0.0.1:' + address.port, notes: 'engine=comfyui', model: 'local-h3', prompt: 'blue' };
}

for (const [kind, generate, wrong, expected] of [
  ['image', generateLocalImage, mp4, 'image/png'],
  ['video', generateLocalVideo, png, 'video/mp4'],
] as const) {
  const filename = kind === 'image' ? 'still.png' : 'clip.mp4';
  const cases: Record<string, Candidate[]> = {
    missing: [],
    empty: [[filename, Buffer.alloc(0), expected]],
    'empty without MIME': [[filename, Buffer.alloc(0)]],
    'non-media': [['error.txt', Buffer.from('error'), 'text/plain']],
    'opposite extension': [[kind === 'image' ? 'clip.mp4' : 'still.png', Buffer.from('fixture')]],
    'opposite MIME': [['unknown', Buffer.from('fixture'), kind === 'image' ? 'video/mp4' : 'image/png']],
    opposite: [[kind === 'image' ? 'clip.mp4' : 'still.png', wrong, kind === 'image' ? 'video/mp4' : 'image/png']],
    untyped: [['unknown', wrong]],
    mislabeled: [[filename, wrong, expected]],
  };
  for (const [label, files] of Object.entries(cases)) {
    it(`rejects ${label} ComfyUI ${kind} output before completion`, async t => {
      const progress: string[] = [];
      const opts = await workflow(t, files);
      await assert.rejects(generate({ ...opts, onProgress: message => { progress.push(message); } }),
        { code: 'LOCAL_OUTPUT_INVALID' });
      assert.ok(!progress.includes('Local generation complete'));
    });
  }
}

for (const engine of ['comfyui', 'freevideo']) {
  for (const video of [true, false]) {
    it(engine + ' only saves a complete /view range for ' + (video ? 'video' : 'image') + ' output', async t => {
      const dir = await mkdtemp(join(tmpdir(), 'comfy-range-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const filename = video ? 'clip.mp4' : 'frame.png';
      const saveToPath = join(dir, filename);
      const full = video ? VALID_MP4_BUFFER : makeValidPng(20, 40, 60);
      await writeFile(saveToPath, full);
      const item: Candidate = [filename, full.subarray(0, 32), video ? 'video/mp4' : 'image/png', 206];
      const { baseUrl } = await workflow(t, [item]);
      const providerId = 'local-minimax-h3';
      const service = new ProviderService(join(dir, 'config.json'));
      await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
        baseUrl, notes: 'engine=' + engine });
      const input = { providerId, requiredProviderId: providerId, prompt: 'blue', saveToPath };
      const run = () => video ? service.generateVideo({ ...input, model: 'local-h3' })
        : service.generateImage({ ...input, model: 'local/minimax-h3-image' });
      const complete = 'bytes 0-' + (full.length - 1) + '/' + full.length;
      for (const range of ['bytes 0-31/' + full.length, undefined, 'bytes 0-31/*', 'bytes 1-32/33', complete]) {
        item[6] = { range };
        await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await readFile(saveToPath), full);
      }
      item[1] = full;
      item[6] = { range: complete.replace('bytes 0-', 'bytes 000-') };
      await writeFile(saveToPath, 'previous');
      assert.deepEqual((await run()).outputs[0].buffer, full);
      assert.deepEqual(await readFile(saveToPath), full);
      const encoded = gzipSync(full);
      item[1] = gzipSync(full.subarray(0, 32));
      item[6] = { range: 'bytes 0-' + (encoded.length - 1) + '/' + encoded.length, gzip: true, chunked: true };
      await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
      assert.deepEqual(await readFile(saveToPath), full);
      item[1] = encoded;
      for (const range of ['bytes 0-31/' + encoded.length, 'bytes 0-31/32', 'bytes 1-32/33']) {
        item[6] = { range, gzip: true };
        await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await readFile(saveToPath), full);
      }
    });

    it(engine + ' prefers a complete compressed ' + (video ? 'clip' : 'frame') + ' over its preview', async t => {
      const full = video ? VALID_MP4_BUFFER : makeValidPng(20, 40, 60);
      const preview = video ? Buffer.concat([full, Buffer.from('0000000866726565', 'hex')]) : makeValidPng(0, 0, 255);
      const body = gzipSync(full);
      const ext = video ? '.mp4' : '.png';
      const type = video ? 'video/mp4' : 'image/png';
      const range = 'bytes 0-' + (body.length - 1) + '/' + body.length;
      const item: Candidate = ['final' + ext, body, type, 206, 'output'];
      const opts = await workflow(t, [item, ['preview' + ext, preview, type, 200, 'temp']]);
      const generate = video ? generateLocalVideo : generateLocalImage;
      for (const chunked of [false, true]) {
        item[6] = { range, gzip: true, chunked };
        const result = await generate({ ...opts, notes: 'engine=' + engine });
        assert.deepEqual(result.outputs.map(output => output.buffer), [full]);
      }
    });
  }
}

it('isolates concurrent requests and retains matching outputs across preview and empty nodes', async t => {
  const opts = await workflow(t, [
    ['preview.png', png], ['empty.mp4', Buffer.alloc(0)], ['clip.mp4', mp4, 'application/octet-stream'],
    ['still', png, 'IMAGE/PNG; charset=binary'],
  ]);
  const [image, video] = await Promise.all([generateLocalImage(opts), generateLocalVideo(opts)]);
  assert.deepEqual(image.outputs.map(o => o.buffer), [png, png]);
  assert.deepEqual(video.outputs.map(o => o.buffer), [mp4]);
  assert.equal(video.outputs[0].mimeType, 'video/mp4');
});

it('keeps saved images in batch order and falls back to previews only when no saved image succeeds', async t => {
  const files: Candidate[] = [
    ['small.png', png, 'image/png', 200, 'temp'],
    ['first.png', png, 'image/png', 200, 'output'],
    ['crop.png', png, 'image/png', 200, 'temp'],
    ['second.png', png],
  ];
  const names = async (candidates: Candidate[]) => {
    const result = await generateLocalImage(await workflow(t, candidates));
    return result.outputs.map(o => new URL(o.sourceUrl!).searchParams.get('filename'));
  };
  assert.deepEqual(await names(files), ['first.png', 'second.png']);
  assert.deepEqual(await names([files[0], files[2]]), ['small.png', 'crop.png']);
  assert.deepEqual(await names([files[0], ['missing.png', png, 'image/png', 404]]), ['small.png']);
});

it('never downloads a ComfyUI input as the result of an image edit', async t => {
  const input: Candidate = ['reference.png', png, 'image/png', 200, 'input'];
  const preview: Candidate = ['preview.png', png, 'image/png', 200, 'temp'];
  let downloads = 0;
  const view = () => { downloads++; };
  await assert.rejects(generateLocalImage(await workflow(t, [input], view)), { code: 'LOCAL_OUTPUT_INVALID' });
  assert.equal(downloads, 0);
  const result = await generateLocalImage(await workflow(t, [input, preview], view));
  assert.equal(downloads, 1);
  assert.equal(new URL(result.outputs[0].sourceUrl!).searchParams.get('filename'), 'preview.png');
});

it('preserves legacy image and video formats without specific MIME headers', async t => {
  const formats = [
    ['a.jpg', 'image/jpeg'], ['b.jpeg', 'image/jpeg'], ['c.webp', 'image/webp'], ['d.gif', 'image/gif'],
    ['e.mov', 'video/quicktime'], ['f.webm', 'video/webm'],
  ];
  // A binary free box has no format signature. NUL-terminated text is a diagnostic.
  const opts = await workflow(t, formats.map(([name]) => [name, Buffer.from('0000000866726565', 'hex')]));
  const image = await generateLocalImage(opts);
  const video = await generateLocalVideo(opts);
  assert.deepEqual(image.outputs.map(o => o.mimeType), formats.slice(0, 4).map(([, mime]) => mime));
  assert.deepEqual(video.outputs.map(o => o.mimeType), ['image/gif', 'video/quicktime', 'video/webm']);
});

it('propagates download cancellation', async t => {
  const controller = new AbortController();
  const opts = await workflow(t, [['a.png', png]], () => controller.abort());
  await assert.rejects(generateLocalImage({ ...opts, signal: controller.signal }), { name: 'AbortError' });
});

it('uses signatures without labels and preserves specific MIME for other formats', async t => {
  const opts = await workflow(t, [
    ['a', png], ['b', mp4], ['c', Buffer.from('000000186674797061766966', 'hex'), 'image/avif'],
    ['d', Buffer.from('0000000866726565', 'hex'), 'VIDEO/X-MATROSKA; version=1'],
  ]);
  const image = await generateLocalImage(opts);
  const video = await generateLocalVideo(opts);
  assert.deepEqual(image.outputs.map(o => o.mimeType), ['image/png', 'image/avif']);
  assert.deepEqual(video.outputs.map(o => o.mimeType), ['video/mp4', 'video/x-matroska']);
});

for (const image of [true, false]) {
  it(`preserves the output error code and recovers on the next ${image ? 'image' : 'video'} service request`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'comfy-output-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const files: Candidate[] = [['one', Buffer.alloc(0)], ['two', Buffer.alloc(0)]];
    const { baseUrl, notes } = await workflow(t, files);
    const service = new ProviderService(join(dir, 'config.json'));
    const id = 'local-minimax-h3';
    await service.upsertProvider({ id, kind: 'local-video', name: 'Test', enabled: true, baseUrl, notes });
    const request = { prompt: 'blue', providerId: id, requiredProviderId: id };
    const generate = () => image
      ? service.generateImage({ ...request, model: 'local/minimax-h3-image' })
      : service.generateVideo({ ...request, model: 'local-h3' });
    await assert.rejects(generate(), { code: 'LOCAL_OUTPUT_INVALID' });
    files[0][1] = files[1][1] = image ? mp4 : png;
    await assert.rejects(generate(), { code: 'LOCAL_OUTPUT_INVALID' });
    const expected = image ? png : mp4;
    files[1][1] = expected;
    const result = await generate();
    assert.deepEqual(result.outputs.map(o => o.buffer), [expected]);
  });
}

it('retains valid media before and after an expired preview but reports download failures without usable media', async t => {
  const expired: Candidate = ['preview.png', Buffer.alloc(0), undefined, 404];
  const clip: Candidate = ['clip.mp4', mp4];
  for (const files of [[clip, expired], [expired, clip]]) {
    const video = await generateLocalVideo(await workflow(t, files));
    assert.deepEqual(video.outputs.map(o => o.buffer), [mp4]);
  }
  await assert.rejects(generateLocalVideo(await workflow(t, [expired])), /HTTP 404/);
});

it('keeps a saved frame when ComfyUI returns documents and still accepts a valid preview', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'comfy-still-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const saveToPath = join(dir, 'frame.png');
  await writeFile(saveToPath, png);
  const files: Candidate[] = [
    ['frame.png', Buffer.from('<html>private-detail</html>'), 'image/png'],
    ['preview.png', Buffer.from('{"error":"private-detail"}'), 'application/octet-stream', 200, 'temp'],
  ];
  const { baseUrl, notes } = await workflow(t, files);
  const service = new ProviderService(join(dir, 'config.json'));
  const providerId = 'local-minimax-h3';
  await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true, baseUrl, notes });
  await assert.rejects(service.generateImage({
    providerId, model: 'local/minimax-h3-image', prompt: 'blue', saveToPath,
  }), { code: 'LOCAL_OUTPUT_INVALID' });
  assert.deepEqual(await readFile(saveToPath), png);
  files[1][1] = png;
  const result = await generateLocalImage({ baseUrl, notes: 'engine=freevideo', model: 'local/minimax-h3-image', prompt: 'blue' });
  assert.deepEqual(result.outputs.map(o => o.buffer), [png]);
});

function setCompleteResponse(files: Candidate[], status: number) {
  for (const file of files) {
    file[3] = status;
    file[6] = status === 206 ? { range: 'bytes 0-' + (file[1].length - 1) + '/' + file[1].length } : undefined;
  }
}

async function checkVideoSidecars(t: TestContext, engine: string, extras: Candidate[]) {
  const last = Buffer.concat([VALID_MP4_BUFFER, Buffer.from('0000000866726565', 'hex')]);
  const opts = await workflow(t, [['first.mp4', VALID_MP4_BUFFER], ...extras, ['last.mp4', last]]);
  const run = () => generateLocalVideo({ ...opts, notes: 'engine=' + engine });
  for (const status of [200, 206]) {
    setCompleteResponse(extras, status);
    assert.deepEqual((await run()).outputs.map(output => output.buffer), [VALID_MP4_BUFFER, last]);
  }
  return { run, last };
}

for (const engine of ['comfyui', 'freevideo']) {
  it(engine + ' accepts soundtracks with embedded cover art between two clips', async t => {
    const { ffmpeg } = await resolveMediaBinaries();
    assert.ok(ffmpeg);
    const dir = await mkdtemp(join(tmpdir(), 'comfy-cover-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const cover = join(dir, 'cover.png');
    await writeFile(cover, makeValidPng(0, 0, 255, 32, 32));
    const extras: Candidate[] = [];
    for (const [ext, codec, type] of [
      ['mka', 'flac', 'audio/x-matroska'], ['flac', 'flac', 'audio/flac'],
      ['mp3', 'libmp3lame', 'audio/mpeg'], ['m4a', 'aac', 'audio/mp4'],
    ]) {
      const file = join(dir, 'sound.' + ext);
      const art = ext === 'mka' ? ['-attach', cover, '-metadata:s:t', 'mimetype=image/png']
        : ['-i', cover, '-map', '0:a', '-map', '1:v', '-c:v', 'copy', '-disposition:v', 'attached_pic'];
      execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=0.5',
        ...art, '-c:a', codec, file]);
      extras.push(['track-' + ext, await readFile(file), type, 200, 'output']);
    }
    await checkVideoSidecars(t, engine, extras);
  });

  it(engine + ' distinguishes soundtracks and cover art from clips even with video headers', async t => {
    const { ffmpeg } = await resolveMediaBinaries();
    assert.ok(ffmpeg);
    const dir = await mkdtemp(join(tmpdir(), 'comfy-tracks-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const cover = join(dir, 'cover.png');
    await writeFile(cover, makeValidPng(0, 0, 255, 32, 32));
    for (const [ext, audio, video, mime] of [
      ['mp4', 'aac', 'mpeg4', 'video/mp4'], ['webm', 'libvorbis', 'libvpx', 'video/webm'],
      ['mkv', 'pcm_s16le', 'mpeg4', 'video/x-matroska'], ['avi', 'pcm_s16le', 'mpeg4', 'video/x-msvideo'],
    ]) {
      const encode = async (name: string, args: string[]) => {
        const file = join(dir, name + '.' + ext);
        execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=0.25',
          ...args, '-c:a', audio, file]);
        return readFile(file);
      };
      const track = await encode('track', []);
      const movie = await encode('movie', ['-f', 'lavfi', '-i', 'color=blue:s=64x64:r=8:d=0.25',
        '-map', '0:a', '-map', '1:v', '-c:v', video]);
      const extras: Candidate[] = [['sound', track], ['second.' + ext, track, 'application/octet-stream']];
      if (ext === 'mp4') {
        extras.push(['cover', await encode('art', ['-i', cover, '-map', '0:a', '-map', '1:v',
          '-c:v', 'copy', '-disposition:v', 'attached_pic']), 'application/x-download']);
      }
      const { run, last } = await checkVideoSidecars(t, engine, extras);
      for (const item of extras) item[2] = mime;
      const opts = await workflow(t, extras);
      await assert.rejects(generateLocalVideo({ ...opts, notes: 'engine=' + engine }), { code: 'LOCAL_OUTPUT_INVALID' });
      assert.deepEqual((await run()).outputs.map(o => o.buffer), [VALID_MP4_BUFFER, last]);
      extras[0][1] = movie;
      for (const status of [200, 206]) {
        setCompleteResponse(extras, status);
        assert.deepEqual((await run()).outputs.map(o => o.buffer), [VALID_MP4_BUFFER, movie, last]);
      }
    }
  });

  it(engine + ' skips matching documents but preserves failed and incomplete video slots', async t => {
    const json = Buffer.from('{"seed":42}');
    const extras: Candidate[] = [
      ['metadata', json, 'application/json; charset=utf-8', 200, 'output'],
      ['workflow.metadata', json, 'application/json', 200, 'output'],
      ['binary', json, 'application/octet-stream', 200, 'output'],
      ['download', json, 'application/download', 200, 'output'],
      ['untyped', json, undefined, 200, 'output'],
      ['settings-code', Buffer.from('{"code":404,"seed":42}'), 'application/json'],
      ['settings-ok', Buffer.from('{"ok":true,"status":"success","detail":[{"shot":1}]}'), 'application/json'],
      ['resolution', Buffer.from('1920x1080'), 'text/plain'],
      ['positive_prompt', Buffer.from('{red|blue} boat'), 'application/octet-stream'],
      ['vtt', Buffer.from('WEBVTT\r\n\r\n00:00.000 --> 00:01.000\r\nHello\r\n\r\n00:01.000 --> 00:02.000\r\nWorld')],
      ['caption', Buffer.from('"Error 404 on a neon sign"'), 'application/json', 200, 'output'],
      ['anchored', Buffer.from('camera: &camera\n  fps: 24\nfirst: *camera'), 'application/yaml', 200, 'output'],
      ['title', Buffer.from('Error 404 - neon sign'), 'text/plain', 200, 'output'],
      ['scene-title', Buffer.from('Error loading screen in a retro game'), 'text/plain', 200, 'output'],
      ['job', Buffer.from('<job><status>200</status><code>0</code><width>500</width></job>'), undefined, 200, 'output', 'text/xml'],
      ['settings', Buffer.from('<?xml version="1.0"?><job><seed>42</seed></job>'), 'application/xml', 200, 'output'],
      ['prompt', Buffer.from('Locked camera overlooking a boat on a lake'), 'text/plain', 200, 'output'],
      ['dither', Buffer.from('Error diffusion dithering'), 'text/plain', 200, 'output'],
      ['neon', Buffer.from('Error 404 on a neon sign'), 'text/plain', 200, 'output'],
      ['city', Buffer.from('Forbidden City at dusk'), 'text/plain', 200, 'output'],
      ['love', Buffer.from('Forbidden love'), 'text/plain', 200, 'output'],
      ['film', Buffer.from('400 ISO film photo'), 'text/plain', 200, 'output'],
      ['scene', Buffer.from('500 soldiers ride downhill'), 'text/plain', 200, 'output'],
      ['style', Buffer.from('<lora:film:0.75> A boat on a lake'), 'text/plain', 200, 'output'],
      ['camera', Buffer.from('[wide shot] A boat on a lake'), 'text/plain', 200, 'output'],
      ['choice', Buffer.from('{red|blue} boat on a lake'), 'text/plain', 200, 'output'],
      ['shots', Buffer.from('[{"shot":"wide"},{"shot":"close"}]'), 'text/plain', 200, 'output'],
      ['params', Buffer.from('seed: 42\nprompt: rain'), 'application/yaml', 200, 'output'],
      ['steps', Buffer.from('{"step":1}\n{"step":2}\n'), 'application/x-ndjson', 200, 'output'],
      ['log', Buffer.from('{"errors":[],"seed":42}'), 'application/json', 200, 'output'],
      ['info', Buffer.from('<!-- generated --><meta fps="24"/>'), 'text/xml', 200, 'output'],
      ['notes', Buffer.from('# Shots\n\nWater and sky'), 'text/markdown', 200, 'output'],
      ['timing', Buffer.from('clip,start\nA,0'), 'text/csv', 200, 'output'],
      ['subtitles', Buffer.from('1\r\n00:00:00,000 --> 00:00:01,000\r\nHello\r\n'), 'application/x-subrip', 200, 'output'],
      ['captions', Buffer.from('WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n'), 'text/vtt', 200, 'output'],
    ];
    for (const header of [undefined, 'application/octet-stream', 'application/x-download']) {
      extras.push(
        ['yaml-' + header, Buffer.from('seed: 42'), header, 200, 'output', 'application/yaml'],
        ['xml-' + header, Buffer.from('<job><note><![CDATA[2 < 3]]></note><fps>24</fps></job>'), header, 200, 'output', 'text/xml'],
        ['steps-' + header, Buffer.from('{"step":1}\n{"step":2}'), header, 200, 'output', 'application/x-ndjson'],
      );
    }
    await checkVideoSidecars(t, engine, extras);
    for (const bad of [
      ['middle', Buffer.from('<job><status>500</status></job>'), 'application/octet-stream', 200, 'output', 'application/xml'],
      ['middle', Buffer.from('<job><code>404</code></job>'), undefined, 200, 'output', 'text/xml'],
      ['middle', Buffer.from('<job><statusCode>503</statusCode></job>'), 'text/xml'],
      ['middle', Buffer.from('<job><success>false</success></job>'), 'text/xml'],
      ['middle', Buffer.from('<job><status_code>failed</status_code></job>'), 'application/xml'],
      ['middle', Buffer.from('<job><message>Failed to load video</message></job>'), undefined, 200, 'output', 'text/xml'],
      ['middle', Buffer.from('seed: ['), undefined, 200, 'output', 'text/yaml'],
      ['middle', Buffer.from('<job><fps></job>'), 'application/octet-stream', 200, 'output', 'application/xml'],
      ['middle', Buffer.from('{"step":1}\n{"step":'), undefined, 200, 'output', 'application/x-ndjson'],
      ['middle', Buffer.from('{"step":1}\n{"message":"Failed to load video"}'), undefined, 200, 'output', 'application/ndjson'],
      ['middle', Buffer.from('message: Failed to load video'), undefined, 200, 'output', 'application/yaml'],
      ['video_codec', Buffer.from('h264'), undefined, 200, 'output', 'video/mp4'],
      ['model', Buffer.from('Error reading file rain.safetensors'), 'application/octet-stream'],
      ['checkpoint', Buffer.from('{"detail":"Video not found"}')],
      ['resolution', Buffer.from('4K'), 'video/mp4'],
      ['video_codec', Buffer.from('failed'), 'application/octet-stream'],
      ['size', Buffer.from('1280x720'), 'video/mp4'],
      ['take.mp4', json, 'application/json'],
      ['take.mp4', Buffer.from('123456789'), 'application/json'],
      ['take.mp4', Buffer.from('true'), 'application/json'],
      ['middle', Buffer.from('false'), 'video/mp4'],
      ['take.mp4', Buffer.from('null'), 'application/octet-stream'],
      ['middle', Buffer.from('false'), undefined, 200, 'output', 'video/mp4'],
      ['middle', Buffer.from('{"success":false}'), 'application/json'],
      ['middle', Buffer.from('nul'), 'application/json'],
      ['middle', Buffer.from('""'), 'application/octet-stream', 200, 'output', 'video/mp4'],
      ['middle', Buffer.from('416'), 'application/json'],
      ['duration_ms', Buffer.from('500.'), 'application/json'],
      ['prompt', Buffer.from('[{"error":"clip unavailable"')],
      ['prompt', Buffer.from('[{"error":"retry|failed"}')],
      ['resolution', Buffer.from('1920x1080'), 'application/json'],
      ['sampler', Buffer.from('euler'), 'application/json'],
      ['sampler', Buffer.from('DPM++ 2M Karras'), 'application/json'],
      ['fps', Buffer.from('24000/1001'), 'application/json'],
      ['fps', Buffer.from('24000/0'), 'application/octet-stream'],
      ['model', Buffer.from('flux1-dev.safetensors'), 'application/json'],
      ['checkpoint', Buffer.from('checkpoints/foo.safetensors'), 'video/mp4'],
      ['duration', Buffer.from('00:00:03.500'), 'application/json'],
      ['duration', Buffer.from('00:61:03.500'), 'application/octet-stream'],
      ['vae', Buffer.from('ENOENT: no such file or directory, open model.safetensors'), 'application/octet-stream'],
      ['duration', Buffer.from('3.5s'), undefined, 200, 'output', 'video/mp4'],
      ['prompt', Buffer.from('{"error":"retry|failed"} extra')],
      ['prompt', Buffer.from('{"Stay"|"Go"}'), 'application/json'],
      ['sampler', Buffer.from('Forbidden'), 'application/octet-stream'],
      ['aspect_ratio', Buffer.from('16:9'), undefined, 200, 'output', 'video/mp4'],
      ['resolution', Buffer.from('1920x1080'), 'application/octet-stream', 200, 'output', 'video/mp4'],
      ['prompt', Buffer.from('[{"status":"Not Found"}]'), 'application/octet-stream'],
      ['middle', Buffer.from('"Not Found".'), 'text/plain'],
      ['middle', Buffer.from('503 Service Unavailable!'), 'text/plain'],
      ['seed', Buffer.from('00042'), 'application/json'],
      ['frame_count', Buffer.from('0048'), 'text/plain', 200, 'output', 'video/mp4'],
      ['resolution', Buffer.from('1e999')],
      ['frame_count', Buffer.from('4e2'), undefined, 200, 'output', 'video/mp4'],
      ['prompt', Buffer.from('HTTP 404 Not Found'), 'application/octet-stream'],
      ['prompt', Buffer.from('"Error reading file"')],
      ['prompt', Buffer.from('["Error reading file"]'), 'text/plain'],
      ['prompt', Buffer.from('"Stay here," she says.'), undefined, 200, 'output', 'video/mp4'],
      ['prompt', Buffer.from('{"code":"404","message":"Clip unavailable"}')],
      ['prompt', Buffer.from('Wide shot'), undefined, 200, 'output', 'video/mp4'],
      ['middle', Buffer.from('WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n\n00:01.000 -->')],
      ['middle', Buffer.from('1\n00:00:00,000 --> 00:00:01,000')],
      ['middle', Buffer.from('WEBVTT\n\n00:00.000 --> 00:01.000\nHi'), undefined, 200, 'output', 'video/mp4'],
      ['width', Buffer.from('HTTP 416'), 'text/plain'],
      ['resolution', Buffer.from('HTTP 400'), 'text/plain'],
      ['duration_ms', Buffer.from('{"status":500}'), 'application/json'],
      ['frame_count', Buffer.from('400'), 'application/octet-stream', 200, 'output', 'video/mp4'],
      ['height', Buffer.from('{"status":400}'), 'application/json'],
      ['width', Buffer.from('416'), 'application/json', 200, 'output', 'video/mp4'],
      ['middle', Buffer.alloc(0), 'text/plain'],
      ['negative_prompt', Buffer.alloc(0), 'text/plain', 200, null, 'video/mp4'],
      ['negative_prompt', Buffer.from('\n'), 'application/octet-stream'],
      ['negative_prompt', Buffer.from('Error reading file'), 'text/plain'],
      ['middle', Buffer.from('404'), 'application/json'],
      ['middle', Buffer.from('500'), 'application/json'],
      ['middle', Buffer.from('{"status":512}'), 'application/json'],
      ['middle', Buffer.from('HTTP 512'), 'text/plain'],
      ['take.mp4', Buffer.from('512'), 'application/json'],
      ['middle', Buffer.from('503'), 'application/octet-stream'],
      ['middle', Buffer.from('"500"')],
      ['take.mp4', json, 'application/x-download'],
      ['middle', json, 'application/force-download', 200, 'output', 'video/mp4'],
      ['middle', Buffer.from('["","Error reading file"]'), 'application/json'],
      ['middle', Buffer.from('{"detail":"Not Found"}'), 'application/x-binary'],
      ['middle', Buffer.from('{"success":false}'), 'application/force-download'],
      ['middle', Buffer.from('render failed'), 'text/plain', 200, 'output', 'video/mp4'],
      ['middle', Buffer.from('Error'), 'text/plain'],
      ['middle', Buffer.from('Error: missing clip'), 'text/plain'],
      ['middle', Buffer.from('Error 404 Not Found'), 'text/plain'],
      ['middle', Buffer.from('Error loading video'), 'text/plain'],
      ['middle', Buffer.from('Error 404 - file missing'), 'text/plain'],
      ['middle', Buffer.from('Error reading file'), 'text/plain'],
      ['middle', Buffer.from('Error code: 404'), 'text/plain'],
      ['middle', Buffer.from('"Error reading file"'), 'application/json'],
      ['middle', Buffer.from('{"error":"missing clip"}'), 'application/octet-stream'],
      ['middle', Buffer.from('{"status":"failed"}'), 'application/download'],
      ['middle', Buffer.from('{"status":404,"message":"Not Found"}'), 'application/octet-stream'],
      ['middle', Buffer.from('{"message":"Error reading file"}'), 'application/download'],
      ['middle', Buffer.from('["Error code: 404"]'), 'application/json'],
      ['middle', Buffer.from('{"errors":["file missing"]}')],
      ['middle', Buffer.from('{"seed":'), 'application/download'],
      ['middle', Buffer.from('just text'), 'application/octet-stream'],
      ['middle', Buffer.from('shot: *absent'), 'application/yaml'],
      ['middle', Buffer.from('detail: &why missing\nerror: *why'), 'application/yaml'],
      ['middle', json, 'application/octet-stream', 200, 'output', 'video/mp4'],
      ['middle', json, undefined, 206, 'output', undefined, { range: 'bytes 0-10/18' }],
      ['middle', Buffer.from('Error 404'), 'text/plain', 206, 'output', undefined, { range: 'bytes 0-8/9' }],
      ['middle', Buffer.from('Forbidden'), 'text/plain'],
      ['middle', Buffer.from('403 Forbidden: no access'), 'text/plain'],
      ['middle', Buffer.from('500'), 'text/plain'],
      ['middle', Buffer.from('HTTP/1.1 502 Bad Gateway'), 'text/plain'],
      ['middle', Buffer.from('Internal Server Error'), 'text/plain', 200, 'output'],
      ['middle', Buffer.from('Bad Gateway'), 'text/plain', 206, 'output', undefined, { range: 'bytes 0-10/11' }],
      ['middle', Buffer.from('gateway timeout: upstream unavailable'), 'text/plain; charset=utf-8'],
      ['middle', Buffer.from('{"error":"missing clip"}'), 'application/json'],
      ['middle', Buffer.from('{"seed":'), 'application/json'],
      ['middle', Buffer.from('<html>not found</html>'), 'application/xml'],
      ['middle', Buffer.from('not found'), 'text/vtt'],
      ['middle', Buffer.from('{"errors":["render failed"]}'), 'application/json'],
      ['middle', Buffer.from('{"error":"missing clip"}'), 'text/plain'],
      ['middle', Buffer.from('[{"error":"missing clip"}]'), 'text/plain'],
      ['middle', Buffer.from('{"step":1}\n{"error":"failed"}'), 'application/x-ndjson'],
      ['middle', Buffer.from('{"step":1}\n{"step":'), 'application/x-ndjson'],
      ['middle', Buffer.from('error: missing clip'), 'application/yaml'],
      ['middle', Buffer.from('{red|blue} boat'), 'text/plain', 200, 'output', 'video/mp4'],
      ['middle', Buffer.from('seed: 42'), 'application/yaml', 206, 'output', undefined, { range: 'bytes 0-7/16' }],
      ['middle', Buffer.from('<html>Bad Gateway</html>'), 'text/plain'],
      ['middle', Buffer.from('render failed'), 'application/x-subrip'],
      ['middle', Buffer.from('[wide shot] A boat'), 'text/plain', 200, 'output', 'video/mp4'],
      ['middle', Buffer.from([0xff, 0, 1]), 'text/plain'],
      ['middle', VALID_MP4_BUFFER.subarray(0, 32), 'text/plain', 206, 'output', undefined,
        { range: 'bytes 0-31/' + VALID_MP4_BUFFER.length }],
      ['middle', json, 'application/json', 206, 'output', undefined, { range: 'bytes 0-10/30' }],
    ] satisfies Candidate[]) {
      const opts = await workflow(t, [['first.mp4', mp4, 'video/mp4'], bad, ['last.mp4', mp4, 'video/mp4']]);
      await assert.rejects(generateLocalVideo({ ...opts, notes: 'engine=' + engine }),
        { code: 'LOCAL_OUTPUT_INVALID' }, bad[0] + ' ' + bad[2]);
    }
    const failed = await workflow(t, [['first.mp4', mp4], ['middle', Buffer.from('512'), 'application/json', 500], ['last.mp4', mp4]]);
    await assert.rejects(generateLocalVideo({ ...failed, notes: 'engine=' + engine }), /HTTP 500/);
    for (const first of [
      ['first.mp4', Buffer.from('null')],
      ['unknown', Buffer.from('416'), 'application/json'],
      ['width', Buffer.from('HTTP 416'), 'text/plain', 200, null],
      ['negative_prompt', Buffer.from('Error reading file'), 'text/plain'],
    ] satisfies Candidate[]) {
      const opts = await workflow(t, [first, ['last.mp4', mp4]]);
      await assert.rejects(generateLocalVideo({ ...opts, notes: 'engine=' + engine }), { code: 'LOCAL_OUTPUT_INVALID' });
    }
    // A misleading text label cannot turn a real MP4 into a prompt.
    const opts = await workflow(t, [['first.mp4', mp4], ['middle', VALID_MP4_BUFFER, 'text/plain'], ['last.mp4', mp4]]);
    const result = await generateLocalVideo({ ...opts, notes: 'engine=' + engine });
    assert.deepEqual(result.outputs.map(output => output.buffer), [mp4, VALID_MP4_BUFFER, mp4]);
  });

  it(engine + ' identifies extensionless audio by its streams without dropping an audio-first movie', async t => {
    const { ffmpeg } = await resolveMediaBinaries();
    assert.ok(ffmpeg);
    const dir = await mkdtemp(join(tmpdir(), 'comfy-sound-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const audio = ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=0.5'];
    const extras: Candidate[] = [];
    for (const [ext, codec, type] of [
      ['wav', 'pcm_s16le', 'audio/wav'], ['mp3', 'libmp3lame', 'audio/mpeg'],
      ['flac', 'flac', 'audio/flac'], ['aac', 'aac', 'audio/aac'],
      ['caf', 'pcm_s16le', 'audio/x-caf'], ['ac3', 'ac3', 'audio/ac3'],
      ['mka', 'flac', 'audio/x-matroska'],
    ]) {
      const file = join(dir, 'sound.' + ext);
      execFileSync(ffmpeg, ['-v', 'error', ...audio, '-c:a', codec, file]);
      extras.push(['sound-' + extras.length, await readFile(file), type, 200, 'output']);
    }
    const mixed = extras[extras.length - 1];
    // An empty tar consists of two zero-filled end blocks.
    extras.push(['bundle', Buffer.alloc(1024), 'application/x-tar', 200, 'output']);
    await checkVideoSidecars(t, engine, extras);
    const { run, last } = await checkVideoSidecars(t, engine, [mixed]);
    mixed[1] = execFileSync(ffmpeg, ['-v', 'error', ...audio, '-f', 'lavfi', '-i', 'color=blue:s=64x64:r=10:d=0.5',
      '-map', '0:a', '-map', '1:v', '-c:a', 'flac', '-c:v', 'libvpx', '-f', 'matroska', 'pipe:1']);
    const movie = mixed[1];
    mixed[1] = movie.subarray(0, 32);
    mixed[6] = { range: 'bytes 0-31/' + movie.length };
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    mixed[1] = movie;
    mixed[3] = 200;
    mixed[6] = undefined;
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    mixed[2] = 'video/x-matroska';
    assert.deepEqual((await run()).outputs.map(output => output.buffer), [VALID_MP4_BUFFER, mixed[1], last]);
  });

  it(engine + ' saves clips around complete audio and archives without dropping a video slot', async t => {
    const { ffmpeg } = await resolveMediaBinaries();
    assert.ok(ffmpeg);
    const ogg = (extra: string[]) => execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i',
      'anullsrc=r=48000:cl=stereo:d=0.5', ...extra, '-c:a', 'libvorbis', '-f', 'ogg', 'pipe:1']);
    const audio = ogg([]);
    const movie = ogg(['-f', 'lavfi', '-i', 'color=blue:s=64x64:r=10:d=0.5', '-map', '0:a', '-map', '1:v', '-c:v', 'libvpx']);
    assert.equal(movie.toString('latin1', 27 + movie[26], 34 + movie[26]), '\x01vorbis');
    const zip = await new JSZip().file('notes.txt', 'take 1').generateAsync({ type: 'nodebuffer' });
    const sound: Candidate = ['sound.ogg', audio, 'audio/ogg', 200, 'output'];
    const archive: Candidate = ['notes.zip', zip, 'application/zip', 200, 'output'];
    // AIFF needs a seekable output to finalize its FORM size.
    const dir = await mkdtemp(join(tmpdir(), 'comfy-sidecar-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const encode = async (name: string, codec: string) => {
      const file = join(dir, name);
      execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=0.25', '-c:a', codec, file]);
      return readFile(file);
    };
    const wma: Candidate = ['voice.wma', await encode('voice.wma', 'wmav2'), 'audio/x-ms-wma', 200, 'output'];
    const extras: Candidate[] = [
      sound, archive, wma,
      ['take.aiff', await encode('take.aiff', 'pcm_s16be'), 'audio/aiff', 200, 'output'],
      ['extras.tar.gz', gzipSync(Buffer.alloc(1024)), 'application/gzip', 200, 'output'],
    ];
    const { run, last } = await checkVideoSidecars(t, engine, extras);
    const original = wma[1];
    wma[1] = execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=64x64:r=10:d=0.5',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=0.5', '-map', '1:a', '-map', '0:v',
      '-c:a', 'wmav2', '-c:v', 'wmv2', '-f', 'asf', 'pipe:1']);
    wma[3] = 200;
    wma[6] = undefined;
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    wma[1] = original;
    sound[1] = movie.subarray(0, 32);
    sound[6] = { range: 'bytes 0-31/' + movie.length };
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    // Even with a matching transfer length, the audio stream alone cannot prove completeness.
    sound[1] = movie.subarray(0, movie.lastIndexOf('OggS'));
    sound[6] = { range: 'bytes 0-' + (sound[1].length - 1) + '/' + sound[1].length };
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    sound[1] = movie;
    sound[6] = { range: 'bytes 0-' + (movie.length - 1) + '/' + movie.length };
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    sound[2] = 'video/ogg';
    assert.deepEqual((await run()).outputs.map(output => output.buffer), [VALID_MP4_BUFFER, movie, last]);
  });

  it(engine + ' saves clips in order with JSON metadata between them', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'comfy-metadata-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const first = VALID_MP4_BUFFER;
    const last = Buffer.concat([first, Buffer.from('0000000866726565', 'hex')]);
    const types = [
      'application/octet-stream', 'application/x-octet-stream', 'binary/octet-stream', 'application/binary',
      'application/x-binary', 'application/download', 'application/x-download', 'application/force-download',
    ];
    const metadata: Candidate[] = types.map((type, i) =>
      ['seed-' + i + ['', '.metadata', '.bin'][i % 3], Buffer.from('{"seed":42}'), type]);
    metadata.push(['prompts', Buffer.from('["day",""]'), 'application/json']);
    for (const [i, type] of ['application/json', 'application/octet-stream', undefined].entries()) {
      for (const [j, value] of [123456789, '', true, false, null, 480, 512, 540, 576, '512'].entries()) {
        metadata.push(['setting-' + i + '-' + j, Buffer.from(JSON.stringify(value)), type]);
      }
    }
    metadata.push(['night', Buffer.from('File not found on a neon sign'), 'text/plain'],
      ['title', Buffer.from('{"detail":"Permission denied by the king"}'), 'application/json'],
      ['story', Buffer.from('Failed to fetch water before sunset'), 'text/plain']);
    const { baseUrl } = await workflow(t, [['first.mp4', first], ...metadata, ['last.mp4', last]]);
    const service = new ProviderService(join(dir, 'config.json'));
    const providerId = 'local-minimax-h3';
    await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
      baseUrl, notes: 'engine=' + engine });
    for (const status of [200, 206]) {
      setCompleteResponse(metadata, status);
      const saveToPath = join(dir, status + '.mp4');
      await service.generateVideo({ providerId, model: 'local-h3', prompt: 'rain', saveToPath });
      assert.deepEqual(await readFile(saveToPath), first);
      assert.deepEqual(await readFile(join(dir, status + '-2.mp4')), last);
    }
  });

  it(engine + ' keeps clips in order around named dimensions and blank prompts', async t => {
    const first: Candidate = ['first.mp4', mp4, 'video/mp4'];
    const last: Candidate = ['last.mp4', VALID_MP4_BUFFER, 'video/mp4'];
    for (const setting of [
      ['width', Buffer.from('416'), 'application/json'],
      ['height', Buffer.from('"400"'), 'application/octet-stream'],
      ['frame_width', Buffer.from('400')],
      ['seed', Buffer.from('500'), 'text/plain'],
      ['resolution', Buffer.from('"416"'), 'application/json'],
      ['duration_ms', Buffer.from('500'), 'text/plain'],
      ['frame_count', Buffer.from('400'), 'application/octet-stream'],
      ['duration_ms', Buffer.from('500.0'), 'application/json'],
      ['resolution', Buffer.from('416.0')],
      ['frame_count', Buffer.from('4e2'), 'application/octet-stream'],
      ['prompt', Buffer.from('Locked camera overlooking a lake')],
      ['prompt', Buffer.from('"Stay here," she says, watching the train.')],
      ['positive_prompt', Buffer.from('["street":"station":0.6] at dusk'), 'application/octet-stream'],
      ['prompt', Buffer.from('[{storm|rain}:clear:0.3]')],
      ['prompt', Buffer.from('[{rain|{fog|snow}}:clear:0.3]')],
      ['negative_prompt', Buffer.from('[{|rain}:sun:0.3]'), 'application/octet-stream'],
      ['resolution', Buffer.from('1920x1080')],
      ['aspect_ratio', Buffer.from('16:9'), 'application/octet-stream'],
      ['sampler', Buffer.from('euler'), 'application/x-download'],
      ['sampler_name', Buffer.from('DPM++ 2M Karras'), 'application/octet-stream'],
      ['fps', Buffer.from('24000/1001')],
      ['frame_rate', Buffer.from('23.976 fps'), 'application/x-download'],
      ['duration', Buffer.from('3.5s')],
      ['duration', Buffer.from('00:00:03.500'), 'application/octet-stream'],
      ['model', Buffer.from('flux1-dev.safetensors')],
      ['checkpoint', Buffer.from('checkpoints/foo.safetensors'), 'application/octet-stream'],
      ['ckpt_name', Buffer.from('SDXL\\Model (1).ckpt'), 'application/x-download'],
      ['vae', Buffer.from('vae/model.safetensors')],
      ['unet_name', Buffer.from('diffusion_models/core.gguf')],
      ['clip_name', Buffer.from('clip_l.safetensors'), 'application/octet-stream'],
      ['lora_name', Buffer.from('style.safetensors'), 'application/x-download'],
      ['resolution', Buffer.from('1080p')],
      ['resolution', Buffer.from('4K'), 'application/octet-stream'],
      ['model', Buffer.from('[v2] rain.safetensors')],
      ['ckpt_name', Buffer.from('sdxl.safetensors [31aa22bc4d]'), 'application/x-download'],
      ['checkpoint', Buffer.from('C:\\Models\\rain.safetensors')],
      ['size', Buffer.from('1280x720'), 'application/octet-stream'],
      ['video_codec', Buffer.from('h264'), 'application/x-download'],
      ['prompt', Buffer.from('{"Stay here"|"Come back"}')],
      ['negative_prompt', Buffer.from('[{"No"|"Never"}:rain:0.5]'), 'application/octet-stream'],
      ['positive_prompt', Buffer.from('[{rain|"Run"}:sun:0.5]'), 'text/plain'],
      ['seed', Buffer.from('00042'), 'application/octet-stream'],
      ['negative_prompt', Buffer.from('[{fog|haze}:clear:0.5]'), 'application/octet-stream'],
      ['seed', Buffer.from('00042'), 'text/plain'],
      ['frame_count', Buffer.from('0048'), 'text/plain'],
      ['negative_prompt', Buffer.from('blur, camera shake'), 'application/octet-stream'],
      ['captions', Buffer.from('WEBVTT\n\nshot 1\n00:00.000 --> 00:01.000 align:start\nHi\n')],
      ['subtitles', Buffer.from('1\r\n00:00:00,000 --> 00:00:01,000\r\nHi\r\n'), 'application/octet-stream'],
      ['prompt', Buffer.alloc(0), undefined, 200, 'output', 'text/plain'],
      ['negative_prompt', Buffer.alloc(0), 'text/plain'],
      ['negative-prompt.txt', Buffer.from(' \r\n'), 'text/plain; charset=utf-8'],
    ] satisfies Candidate[]) {
      for (const position of [0, 1, 2]) {
        const files = [first, last];
        files.splice(position, 0, setting);
        const opts = await workflow(t, files);
        const result = await generateLocalVideo({ ...opts, notes: 'engine=' + engine });
        assert.deepEqual(result.outputs.map(o => o.buffer), [mp4, VALID_MP4_BUFFER]);
      }
    }
  });

  it(engine + ' skips expired sidecars unless the server identifies a video', async t => {
    const empty = Buffer.alloc(0);
    const run = async (...extras: Candidate[]) => {
      const opts = await workflow(t, [['first.mp4', mp4], ...extras, ['last.mp4', VALID_MP4_BUFFER]]);
      return generateLocalVideo({ ...opts, notes: 'engine=' + engine });
    };
    for (const status of [404, 410]) {
      const result = await run(['notes.zip', empty, undefined, status], ['notes.tar.gz', empty, 'application/gzip', status],
        ['notes.yaml', empty, undefined, status, 'output', 'application/yaml'],
        ['notes.yml', empty, undefined, status, 'output', 'text/yaml'],
        ['notes.xml', empty, undefined, status, 'output', 'application/xml'],
        ['notes.jsonl', empty, undefined, status, 'output', 'application/x-ndjson']);
      assert.deepEqual(result.outputs.map(o => o.buffer), [mp4, VALID_MP4_BUFFER]);
    }
    await assert.rejects(run(['notes.zip', empty, 'video/mp4', 404]), /HTTP 404/);
    await assert.rejects(run(['notes.tar.gz', empty, 'application/gzip', 404, 'output', 'video/mp4']), /HTTP 404/);
    await assert.rejects(run(['notes.yml', empty, 'video/mp4', 410, 'output', 'text/yaml']), /HTTP 410/);
    await assert.rejects(run(['notes.xml', empty, undefined, 404, 'output', 'video/mp4']), /HTTP 404/);
    await assert.rejects(run(['notes.yaml', empty, undefined, 500, 'output', 'application/yaml']), /HTTP 500/);
  });

  it(engine + ' keeps the original takes when an unlabelled download returns an HTTP error', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'comfy-http-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const paths = ['take.mp4', 'take-2.mp4', 'take-3.mp4'].map(name => join(dir, name));
    const clips = paths.map((_, i) => Buffer.concat([VALID_MP4_BUFFER, Buffer.from([0, 0, 0, 9, 102, 114, 101, 101, i])]));
    const originals = paths.map((_, i) => Buffer.from('original ' + i));
    const read = () => Promise.all(paths.map(path => readFile(path)));
    const middle: Candidate = ['middle', clips[1]];
    const { baseUrl } = await workflow(t, [
      ['first.mp4', clips[0], 'video/mp4'], middle, ['last.mp4', clips[2], 'video/mp4'],
    ]);
    const service = new ProviderService(join(dir, 'config.json'));
    const providerId = 'local-minimax-h3';
    await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
      baseUrl, notes: 'engine=' + engine });
    const run = () => service.generateVideo({ providerId, model: 'local-h3', prompt: 'rain', saveToPath: paths[0] });
    for (const status of [200, 206]) {
      const respond = (body: Buffer) => {
        middle[1] = body;
        setCompleteResponse([middle], status);
      };
      await Promise.all(paths.map((path, i) => writeFile(path, originals[i])));
      const failures = ['File not found', 'Permission denied', 'Failed to fetch',
        'Traceback (most recent call last):\n  File "worker.py"\nValueError: missing clip',
        'upstream connect error or disconnect/reset before headers. reset reason: connection failure',
        'Video not found', 'No healthy upstream', '\x1b[31mError reading file\x1b[0m',
        'The requested URL was not found on this server.', 'Missing URL', 'Failed to load video',
        'The requested URL was not found on the server. Check the address and try again.',
        '404 page not found', '503 Service Temporarily Unavailable', 'No such file or directory',
        "[Errno 2] No such file or directory: 'clip.mp4'", "ENOENT: no such file or directory, open 'clip.mp4'"];
      middle[2] = 'text/plain';
      for (const message of [
        ...failures,
        '404 Not Found - file missing', '403 Forbidden (expired)', 'HTTP 404 Not Found', 'Error reading file', 'Error code: 404',
        '["HTTP/1.1 404 Not Found"]', '["Error reading file"]', '502 Bad Gateway.\nproxy trace',
        '"Not Found"\r\nrequest details',
      ]) {
        respond(Buffer.from(message));
        await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' }, message);
        assert.deepEqual(await read(), originals);
      }
      middle[2] = 'application/json';
      for (const message of [
        '{"detail":"Not Found"}', '{"success":false}', '{"ok":false}', '{"status":"failure"}', '{"status":"fail"}',
        '{"detail":[{"loc":["body","filename"],"msg":"Field required","type":"missing"}]}',
        '{"statusCode":404,"message":"Clip unavailable"}', '{"code":500,"message":"Clip unavailable"}',
        '{"status_code":"403","message":"Clip unavailable"}',
        '{"status":"404 Not Found","message":"Clip unavailable"}',
        '{"statusCode":"HTTP 502 Bad Gateway"}', '{"status_code":"HTTP/1.1 401 Unauthorized"}',
        '{"code":"503 Service Unavailable","message":"Clip unavailable"}',
        '{"message":"HTTP/1.1 404 Not Found"}', '{"detail":"HTTP/2 503 Service Unavailable"}',
        JSON.stringify({ message: '502 Bad Gateway.\nproxy trace' }),
        JSON.stringify({ detail: '"Not Found"\r\nrequest details' }),
        '{"status":"Not Found"}', '{"statusCode":"Forbidden!"}', '{"code":"Bad Gateway.","message":"Clip unavailable"}',
        ...failures.flatMap(text => [JSON.stringify({ detail: text }), JSON.stringify({ message: text })]),
      ]) {
        respond(Buffer.from(message));
        await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' }, message);
        assert.deepEqual(await read(), originals);
      }
      respond(clips[1]);
      await run();
      assert.deepEqual(await read(), clips);
    }
  });

  it(engine + ' keeps all three images when a middle download with a sidecar name disconnects', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'comfy-interrupted-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const paths = ['frame.png', 'frame-2.png', 'frame-3.png'].map(name => join(dir, name));
    const previous = paths.map((_, i) => makeValidPng(i, 0, 0));
    const frames = paths.map((_, i) => makeValidPng(i + 3, 0, 0, 64, 64));
    const read = () => Promise.all(paths.map(path => readFile(path)));
    const providerId = 'local-minimax-h3';
    const service = new ProviderService(join(dir, 'config.json'));
    for (const ext of ['latent', 'npz', 'npy', 'ass', 'ssa', 'safetensors']) {
      const middle: Candidate = ['middle.' + ext, frames[1], 'application/octet-stream', 200, 'output'];
      const { baseUrl } = await workflow(t, [['a.png', frames[0]], middle, ['c.png', frames[2]]]);
      await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
        baseUrl, notes: 'engine=' + engine });
      const run = () => service.generateImage({ providerId, model: 'local/minimax-h3-image', prompt: 'blue', saveToPath: paths[0] });
      for (const status of [200, 206]) {
        await Promise.all(paths.map((path, i) => writeFile(path, previous[i])));
        const size = frames[1].length;
        middle[3] = status;
        middle[6] = { range: status === 206 ? 'bytes 0-' + (size - 1) + '/' + size : undefined, cutAt: 64 };
        await assert.rejects(run());
        assert.deepEqual(await read(), previous);
        middle[6].cutAt = undefined;
        await run();
        assert.deepEqual(await read(), frames);
      }
    }
  });

  for (const [image, stale] of [[true, '1.mp4'], [false, '1.png'], [false, '1.json'], [false, '1.npz']] as const) {
    const ext = image ? '.png' : '.mp4';
    it(engine + ' preserves the middle ' + ext + ' slot when the filename is ' + stale, async t => {
      const dir = await mkdtemp(join(tmpdir(), 'comfy-label-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const paths = ['take', 'take-2', 'take-3'].map(name => join(dir, name + ext));
      const media = (id: number) => image ? makeValidPng(id, 0, 0)
        : Buffer.concat([VALID_MP4_BUFFER, Buffer.from([0, 0, 0, 9, 102, 114, 101, 101, id])]);
      const previous = paths.map((_, i) => media(i));
      const incoming = paths.map((_, i) => media(i + 3));
      const read = () => Promise.all(paths.map(path => readFile(path)));
      const files: Candidate[] = incoming.map((body, i) => [i + ext, body, image ? undefined : 'video/mp4']);
      const middle = files[1];
      middle[0] = stale;
      const { baseUrl } = await workflow(t, files);
      const service = new ProviderService(join(dir, 'config.json'));
      const providerId = 'local-minimax-h3';
      await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
        baseUrl, notes: 'engine=' + engine });
      const opts = { providerId, requiredProviderId: providerId, prompt: 'blue', saveToPath: paths[0] };
      const run = () => image ? service.generateImage({ ...opts, model: 'local/minimax-h3-image' })
        : service.generateVideo({ ...opts, model: 'local-h3' });
      const size = incoming[1].length;
      const range = 'bytes 0-' + (size - 1) + '/' + size;
      for (const header of [undefined, 'application/octet-stream', 'image/png', 'video/mp4']) {
        middle[2] = header;
        await Promise.all(paths.map((path, i) => writeFile(path, previous[i])));
        middle[3] = 206;
        for (const end of [1, 4, 8, 11, 32]) {
          middle[1] = incoming[1].subarray(0, end);
          middle[6] = { range: 'bytes 0-' + (end - 1) + '/' + size };
          await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
          assert.deepEqual(await read(), previous);
        }
        middle[1] = incoming[1];
        for (const status of [200, 206]) {
          await Promise.all(paths.map((path, i) => writeFile(path, previous[i])));
          middle[3] = status;
          middle[6] = { range: status === 206 ? range : undefined };
          for (const cutAt of [0, 1, 4, 8, 11, 64]) {
            middle[6].cutAt = cutAt;
            await assert.rejects(run());
            assert.deepEqual(await read(), previous);
          }
          middle[6].cutAt = undefined;
          await run();
          assert.deepEqual(await read(), incoming);
        }
      }
    });
  }
}

for (const [engine, type, slot] of [
  ['comfyui', 'output', 1], ['freevideo', 'output', 0],
  ['comfyui', 'temp', 1], ['freevideo', 'temp', 1],
] as const) {
  it(engine + ' leaves all saved frames intact when a failed image would shift the ' + type + ' batch', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'comfy-batch-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const paths = ['frame.png', 'frame-2.png', 'frame-3.png'].map(name => join(dir, name));
    const previous = paths.map((_, i) => makeValidPng(0, 0, i + 1));
    await Promise.all(paths.map((path, i) => writeFile(path, previous[i])));
    const frames = paths.map((_, i) => makeValidPng(i + 1, 0, 0));
    const files: Candidate[] = frames.map((frame, i) => [i + '.png', frame, 'image/png', 200, type]);
    if (engine === 'freevideo') files[slot] = ['unlabelled', frames[slot], 'application/octet-stream', 200, type, 'application/octet-stream'];
    if (type === 'output') files.push(['preview.png', png, 'image/png', 200, 'temp']);
    const { baseUrl } = await workflow(t, files);
    const service = new ProviderService(join(dir, 'config.json'));
    const providerId = 'local-minimax-h3';
    await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
      baseUrl, notes: 'engine=' + engine });
    const run = () => service.generateImage({
      providerId, model: 'local/minimax-h3-image', prompt: 'blue', saveToPath: paths[0],
    });
    const saved = () => Promise.all(paths.map(path => readFile(path)));
    for (const body of ['<html>private-detail</html>', '{"error":"private-detail"}']) {
      files[slot][1] = Buffer.from(body);
      await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
      assert.deepEqual(await saved(), previous);
    }
    files[slot][1] = frames[slot].subarray(0, 32);
    files[slot][3] = 206;
    files[slot][6] = { range: 'bytes 0-31/' + frames[slot].length };
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    assert.deepEqual(await saved(), previous);
    files[slot][6] = undefined;
    files[slot][1] = frames[slot];
    files[slot][3] = 502;
    await assert.rejects(run(), /HTTP 502/);
    assert.deepEqual(await saved(), previous);
    files[slot][3] = 200;
    await run();
    assert.deepEqual(await saved(), frames);
  });
}

for (const engine of ['comfyui', 'freevideo']) {
  for (const extra of [
    ['metadata.json', Buffer.from('{"seed":42}'), 'application/json'],
    ['caption.TXT', Buffer.alloc(0), 'text/plain', 404],
    ['clip.mkv', Buffer.alloc(0), undefined, 404, 'output', 'video/h264-mkv'],
    ['extra.MKV', Buffer.alloc(0), undefined, 404],
    ['clip.AVI', Buffer.alloc(0), undefined, 502],
    ['sound.wav', Buffer.alloc(0), undefined, 404],
    ['movie', Buffer.alloc(0), undefined, 404, 'output', 'video/h264-mkv'],
    ['sound', Buffer.alloc(0), undefined, 502, 'output', 'audio/flac'],
    ['track', Buffer.from('{"error":true}'), 'audio/wav'],
  ] satisfies Candidate[]) {
    it(engine + ' saves the PNG alongside ' + extra[0], async t => {
      const dir = await mkdtemp(join(tmpdir(), 'comfy-sidecar-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const saveToPath = join(dir, 'frame.png');
      const frame = makeValidPng(0, 255, 0);
      const { baseUrl } = await workflow(t, [extra, ['frame.png', frame, 'image/png']]);
      const service = new ProviderService(join(dir, 'config.json'));
      const providerId = 'local-minimax-h3';
      await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
        baseUrl, notes: 'engine=' + engine });
      const result = await service.generateImage({
        providerId, model: 'local/minimax-h3-image', prompt: 'blue', saveToPath,
      });
      assert.deepEqual(result.outputs.map(output => output.savedPath), [saveToPath]);
      assert.deepEqual(await readFile(saveToPath), frame);
    });
  }
}

it('uses a complete preview batch when all saved images fail and previews include sidecars', async t => {
  const frames = [makeValidPng(1), makeValidPng(2)];
  const result = await generateLocalImage(await workflow(t, [
    ['failed.png', Buffer.from('{"error":true}'), 'image/png', 200, 'output'],
    ['first.png', frames[0], 'image/png', 200, 'temp'],
    ['metadata.json', Buffer.from('{"seed":42}'), 'application/json', 200, 'temp'],
    ['caption.txt', Buffer.alloc(0), 'text/plain', 404, 'temp'],
    ['mix.opus', Buffer.alloc(0), undefined, 404, 'temp'],
    ['render', Buffer.alloc(0), undefined, 502, 'temp', 'video/h264-mkv'],
    ['second.png', frames[1], 'image/png', 200, 'temp'],
  ]));
  assert.deepEqual(result.outputs.map(output => output.buffer), frames);
});

it('retains SVG image outputs with an XML declaration', async t => {
  const svg = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>');
  const result = await generateLocalImage(await workflow(t, [['art.svg', svg, 'image/svg+xml']]));
  assert.deepEqual(result.outputs.map(o => o.buffer), [svg]);
});

it('keeps the previous clip when a ComfyUI video download returns an error document', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'comfy-video-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const saveToPath = join(dir, 'take.mp4');
  await writeFile(saveToPath, mp4);
  const files: Candidate[] = [
    ['clip.mp4', Buffer.from('<html>private-detail</html>'), 'application/octet-stream'],
    ['other.mp4', Buffer.from('{"error":"private-detail"}'), 'video/mp4'],
  ];
  const { baseUrl, notes } = await workflow(t, files);
  const service = new ProviderService(join(dir, 'config.json'));
  const id = 'local-minimax-h3';
  await service.upsertProvider({ id, kind: 'local-video', name: 'Test', enabled: true, baseUrl, notes });
  await assert.rejects(service.generateVideo({
    model: 'local-h3', prompt: 'blue', providerId: id, requiredProviderId: id, saveToPath,
  }), { code: 'LOCAL_OUTPUT_INVALID' });
  assert.deepEqual(await readFile(saveToPath), mp4);
  files[1][1] = mp4;
  const retry = () => generateLocalVideo({ baseUrl, notes, model: 'local-h3', prompt: 'blue' });
  await assert.rejects(retry(), { code: 'LOCAL_OUTPUT_INVALID' });
  files[0][1] = mp4;
  assert.deepEqual((await retry()).outputs.map(o => o.buffer), [mp4, mp4]);
});

for (const engine of ['comfyui', 'freevideo']) {
  for (const type of [undefined, null, 'output']) {
    for (const status of [200, 206]) {
      it(`${engine} leaves all saved clips intact when one of them is an error page (type ${type}, HTTP ${status})`, async t => {
        const dir = await mkdtemp(join(tmpdir(), 'comfy-clips-'));
        t.after(() => rm(dir, { recursive: true, force: true }));
        const paths = ['take.mp4', 'take-2.mp4', 'take-3.mp4'].map(name => join(dir, name));
        const clip = (id: number) => Buffer.concat([mp4, Buffer.from([id])]);
        const previous = paths.map((_, i) => clip(i));
        const clips = paths.map((_, i) => clip(i + 10));
        await Promise.all(paths.map((path, i) => writeFile(path, previous[i])));
        const files: Candidate[] = clips.map((body, i) => [i + '.mp4', body, 'video/mp4', status, type]);
        const { baseUrl } = await workflow(t, files);
        const service = new ProviderService(join(dir, 'config.json'));
        const id = 'local-minimax-h3';
        await service.upsertProvider({ id, kind: 'local-video', name: 'Test', enabled: true, baseUrl, notes: 'engine=' + engine });
        const run = () => service.generateVideo({
          model: 'local-h3', prompt: 'blue', providerId: id, requiredProviderId: id, saveToPath: paths[0],
        });
        const saved = () => Promise.all(paths.map(path => readFile(path)));
        for (const slot of [0, 1]) {
          for (const [body, mime] of [
            [Buffer.from('<html>private-detail</html>'), 'text/html'],
            [Buffer.from('\x1b[31mError reading file\x1b[0m'), 'video/mp4'],
            [Buffer.from('Bad gateway\0', 'utf16le'), 'video/mp4'],
            [Buffer.from('Bad gateway\0', 'utf16le').swap16(), 'text/plain'],
            ...['text/plain', 'video/mp4', 'application/octet-stream', undefined].map(mime => [Buffer.from('Bad gateway'), mime] as const),
            [Buffer.from('Passerelle défaillante', 'utf16le'), 'text/plain; charset=utf-16le'],
            [Buffer.from('\ufeffBad gateway', 'utf16le'), 'video/mp4'],
            [Buffer.from('\ufeffBad gateway', 'utf16le').swap16(), undefined],
          ] as const) {
            files[slot] = [slot + '.mp4', body, mime, status, type];
            setCompleteResponse(files, status);
            await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
            assert.deepEqual(await saved(), previous);
          }
          files[slot] = [slot + '.mp4', clips[slot], 'video/mp4', status, type];
        }
        setCompleteResponse(files, status);
        await run();
        assert.deepEqual(await saved(), clips);
        // An empty placeholder has no valid byte range. Keep the other two clips at their original status.
        files[0] = ['0.mp4', Buffer.alloc(0), 'video/mp4', 200, type];
        const result = await run();
        assert.deepEqual(result.outputs.map(o => o.savedPath), paths.slice(0, 2));
        assert.deepEqual(await saved(), [clips[1], clips[2], clips[2]]);
      });
    }
  }
}

it('keeps a clip next to a container it cannot recognize', async t => {
  // mkvmerge writes short sizes, so the start of the file can have no zero byte.
  for (const head of ['1a45dfa3010000000000001f', '1a45dfa39f']) {
    const mkv = Buffer.concat([Buffer.from(head + '4286810142f7810142f2810442f381084282886d6174726f736b61', 'hex'), Buffer.alloc(600, 0xec)]);
    const result = await generateLocalVideo(await workflow(t, [['clip.mp4', mp4], ['copy.mkv', mkv, 'application/octet-stream']]));
    assert.deepEqual(result.outputs.map(o => o.buffer), [mp4]);
  }
});

it('rejects a text response with a video MIME type for a file without an extension', async t => {
  await assert.rejects(generateLocalVideo(await workflow(t, [
    ['clip.mp4', mp4], ['render', Buffer.from('Bad gateway'), 'video/mp4'],
  ])), { code: 'LOCAL_OUTPUT_INVALID' });
});

it('keeps a usable FreeVideo preview when the saved clip contains a JSON error', async t => {
  const opts = await workflow(t, [
    ['clip.mp4', Buffer.from('{"error":"private-detail"}')],
    ['preview.mp4', mp4, 'video/mp4', 200, 'temp'],
  ]);
  const result = await generateLocalVideo({ ...opts, notes: 'engine=freevideo' });
  assert.deepEqual(result.outputs.map(o => o.buffer), [mp4]);
});

it('downloads a ComfyUI file once when videos and gifs both reference it', async t => {
  let downloads = 0;
  const opts = await workflow(t, [['clip.mp4', mp4]], () => { downloads++; }, true);
  const result = await generateLocalVideo(opts);
  assert.deepEqual(result.outputs.map(o => o.buffer), [mp4]);
  assert.equal(downloads, 1);
});

it('reports invalid formal output instead of an expired temp preview failure', async t => {
  const temp: Candidate = ['preview.png', Buffer.alloc(0), undefined, 404, 'temp'];
  const output: Candidate = ['clip.mp4', Buffer.alloc(0), 'video/mp4'];
  await assert.rejects(generateLocalVideo(await workflow(t, [temp, output])), { code: 'LOCAL_OUTPUT_INVALID' });
});

it('preserves formal ComfyUI download errors and diagnostics', async t => {
  let caught: unknown;
  try {
    await generateLocalVideo(await workflow(t, [['clip.mp4', Buffer.alloc(0), 'video/mp4', 502, 'output']]));
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error);
  assert.match(caught.message, /HTTP 502/);
  assert.equal('code' in caught, false);
  assert.deepEqual(localDiagnostics('comfyui', caught, true), {
    local_engine: 'comfyui', local_failure_source: 'output', http_status: 502,
  });
});

it('treats formal image output as invalid before a temporary preview failure', async t => {
  await assert.rejects(
    generateLocalImage(await workflow(t, [
      ['preview.png', Buffer.alloc(0), undefined, 404, 'temp'],
      ['still.png', Buffer.alloc(0), 'image/png', 200, 'output'],
    ])),
    { code: 'LOCAL_OUTPUT_INVALID' },
  );
});

it('treats formal GIF video output as invalid before a temporary preview failure', async t => {
  await assert.rejects(
    generateLocalVideo(await workflow(t, [
      ['preview.png', Buffer.alloc(0), undefined, 404, 'temp'],
      ['clip.gif', Buffer.alloc(0), 'image/gif', 200, 'output'],
    ])),
    { code: 'LOCAL_OUTPUT_INVALID' },
  );
});

it('does not let an unrelated formal video hide an image download error', async t => {
  let caught: unknown;
  try {
    await generateLocalImage(await workflow(t, [
      ['still.png', Buffer.alloc(0), 'image/png', 500, 'output'],
      ['clip.mp4', Buffer.alloc(0), 'video/mp4', 200, 'output'],
    ]));
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error);
  assert.match(caught.message, /HTTP 500/);
  assert.deepEqual(localDiagnostics('comfyui', caught, true), {
    local_engine: 'comfyui', local_failure_source: 'output', http_status: 500,
  });
});

for (const type of ['', null]) {
  it(`treats ${type === null ? 'null' : 'empty'} ComfyUI output types as formal outputs`, async t => {
    await assert.rejects(
      generateLocalVideo(await workflow(t, [
        ['preview.mp4', Buffer.alloc(0), 'video/mp4', 502, 'temp'],
        ['clip.mp4', Buffer.alloc(0), 'video/mp4', 200, type],
      ])),
      { code: 'LOCAL_OUTPUT_INVALID' },
    );
  });
}

it('does not let a valid opposite-moda formal output hide a temporary video failure', async t => {
  let caught: unknown;
  try {
    await generateLocalVideo(await workflow(t, [
      ['still.png', png, 'image/png', 200, 'output'],
      ['preview.mp4', Buffer.alloc(0), 'video/mp4', 500, 'temp'],
    ]));
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error);
  assert.match(caught.message, /HTTP 500/);
  assert.equal('code' in caught, false);
  assert.deepEqual(localDiagnostics('comfyui', caught, true), {
    local_engine: 'comfyui', local_failure_source: 'output', http_status: 500,
  });
});

for (const [label, filename, mime] of [['extension', 'clip.mp4', undefined], ['content type', 'clip.bin', 'video/mp4']] as const) {
  it(`rejects a target-declared but byte-mislabeled formal output before ${label} preview failure`, async t => {
    await assert.rejects(
      generateLocalVideo(await workflow(t, [
        ['preview.png', Buffer.alloc(0), undefined, 404, 'temp'],
        [filename, png, mime, 200, 'output'],
      ])),
      { code: 'LOCAL_OUTPUT_INVALID' },
    );
  });
}

for (const failure of ['disconnect', 'truncated'] as const) {
  it(`keeps a usable clip after a preview ${failure} and rejects isolated failures`, async t => {
    const bad: Candidate = ['broken.png', png, undefined, failure];
    const opts = await workflow(t, [['clip.mp4', mp4], bad]);
    const result = await generateLocalVideo(opts);
    assert.deepEqual(result.outputs.map(o => o.buffer), [mp4]);
    await assert.rejects(generateLocalImage(await workflow(t, [bad])), TypeError);
  });
}

for (const [engine, generate, status] of [
  ['comfyui', generateLocalImage, 401],
  ['freevideo', generateLocalVideo, 403],
] as const) {
  it(`stops ${engine} history polling on HTTP ${status} without exposing the response`, async t => {
    let polls = 0;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/object_info')) return Response.json({ FreeVideoGenerate: {}, SaveVideo: {} });
      if (url.endsWith('/prompt')) return Response.json({ prompt_id: 'job' });
      assert.ok(url.endsWith('/history/job'));
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer synthetic-key');
      assert.equal(++polls, 1, 'unexpected retry after access was denied');
      return new Response('private response with synthetic-key', { status });
    });
    const request = { notes: 'engine=' + engine, model: 'local-h3', prompt: 'blue', apiKey: 'synthetic-key' };
    await assert.rejects(generate(request), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, new RegExp('/history.*HTTP ' + status));
      assert.doesNotMatch(error.message, /private response|synthetic-key/);
      assert.deepEqual(localDiagnostics(engine, error, true), {
        local_engine: engine, local_failure_source: 'backend_response', http_status: status,
      });
      return true;
    });
    assert.equal(polls, 1);
  });
}

for (const [engine, generate, code] of [
  ['comfyui', generateLocalVideo, 'local_video_backend_response'],
  ['freevideo', generateLocalImage, 'local_image_backend_response'],
] as const) {
  it(engine + ' rejects unusable prompt replies before announcing or polling a job', async t => {
    const calls: string[] = [], progress: string[] = [];
    let reply = '';
    const server = createServer((req, res) => {
      req.resume();
      if (req.url === '/object_info') return res.end(JSON.stringify({ FreeVideoGenerate: {}, SaveVideo: {} }));
      calls.push(req.url!);
      if (req.url === '/prompt') return res.end(reply);
      res.writeHead(403).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.close(); server.closeAllConnections(); });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = 'http://127.0.0.1:' + address.port;
    const invalidIds = [{}, ['private-input'], true, 0, -1, 1.5, '', '  ', '.', '..', '\ud800'];
    for (reply of [...invalidIds.map(prompt_id => JSON.stringify({ prompt_id })),
      '<html>private-input</html>', 'null', '{}', '']) {
      calls.length = progress.length = 0;
      await assert.rejects(generate({
        baseUrl, notes: 'engine=' + engine, model: 'local-h3', prompt: 'blue',
        onProgress: message => { progress.push(message); },
      }), error => {
        assert.deepEqual(calls, ['/prompt']);
        assert.ok(error instanceof Error);
        assert.doesNotMatch(error.message, /private-input/);
        assert.equal(localDiagnostics(engine, error, true).local_failure_source, 'backend_response');
        return 'code' in error && error.code === code;
      });
      assert.ok(!progress.some(message => message.includes('Queued') || message.includes('private-input')));
    }
  });
}

it('retains numeric job IDs and accepts node warnings alongside a usable prompt ID', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path === '/prompt') return Response.json({ prompt_id: 42, node_errors: { 9: {} } });
    if (path === '/history/42') return Response.json({ 42: { outputs: { 1: { images: [{ filename: 'out.png' }] } } } });
    assert.equal(path, '/view');
    return new Response(png);
  });
  const result = await generateLocalImage({ notes: 'engine=comfyui', model: 'local-h3', prompt: 'blue' });
  assert.equal(result.predictionId, '42');
  assert.deepEqual(calls, ['/prompt', '/history/42', '/view']);
});

it('preserves cancellation while reading a successful prompt response', async t => {
  const controller = new AbortController();
  const response = new Response();
  t.mock.method(response, 'json', async () => {
    controller.abort();
    controller.signal.throwIfAborted();
  });
  t.mock.method(globalThis, 'fetch', async () => response);
  await assert.rejects(generateLocalImage({
    notes: 'engine=freevideo', model: 'local-h3', prompt: 'blue', signal: controller.signal,
  }), error => error === controller.signal.reason);
});

it('keeps polling after a transient history failure without resubmitting the prompt', async t => {
  let submissions = 0;
  let polls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/prompt')) {
      submissions++;
      return Response.json({ prompt_id: 'job' });
    }
    if (url.includes('/view?')) return new Response(png);
    assert.ok(url.endsWith('/history/job'));
    polls++;
    if (polls === 1) return new Response('unavailable', { status: 503 });
    if (polls === 2) return new Response('{"job":');
    if (polls === 3) return Response.json({});
    return Response.json({ job: { outputs: { 2: { images: [{ filename: 'still.png' }] } } } });
  });
  const result = await generateLocalImage({ notes: 'engine=comfyui', model: 'local-h3', prompt: 'blue' });
  assert.deepEqual(result.outputs.map(o => o.buffer), [png]);
  assert.equal(submissions, 1);
  assert.equal(polls, 4);
});

for (const [engine, generate] of [['comfyui', generateLocalVideo], ['freevideo', generateLocalImage]] as const) {
  it(engine + ' reports the failing node without copying inputs or tracebacks into the canvas error', async t => {
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path === '/object_info') return Response.json({});
      // ComfyUI can accept a prompt even when another output failed validation.
      if (path === '/prompt') return Response.json({ prompt_id: 'private-job', node_errors: { 7: { errors: [] } } });
      assert.equal(path, '/history/private-job');
      return Response.json({ 'private-job': {
        status: { status_str: 'error', messages: [
          ['execution_start', { prompt_id: 'private-job' }],
          ['execution_error', {
            node_id: '402', exception_message: 'private-exception', traceback: ['private-trace'],
            current_inputs: { text: ['private-prompt API key is missing'] },
          }],
        ] },
        outputs: { 2: { images: [{ filename: 'partial.png' }] } },
      } });
    });
    await assert.rejects(generate({ notes: 'engine=' + engine, model: 'local-h3', prompt: 'blue' }), error => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /private-|API key/i);
      assert.match(error.message, /^#402 · Local generation failed/);
      assert.equal(classifyTrackingError(error), 'runtime');
      assert.equal(operationFailure(error), undefined);
      assert.equal(localDiagnostics(engine, error, true).local_failure_source, 'backend_response');
      const messages = new Set<string>();
      for (const locale of ['en-US', 'zh-CN', 'ja-JP', 'ko-KR'] as const) {
        const displayed = formatUserError(error.message, locale, { context: 'node' });
        assert.equal(displayed, localMediaMessage(error.message, locale));
        assert.match(displayed, /^#402 · /);
        messages.add(displayed);
      }
      assert.equal(messages.size, 4);
      return true;
    });
    assert.deepEqual(calls.filter(path => path !== '/object_info'), ['/prompt', '/history/private-job']);
  });
}

for (const [status, body, prefix] of [
  [400, { error: { type: 'prompt_outputs_failed_validation', details: 'private-input API key is missing' },
    node_errors: { 42: { errors: [{ extra_info: { received_value: 'private-input' } }] } } }, '#42 · '],
  [400, { error: { type: 'missing_node_type', extra_info: { node_id: '17' } }, node_errors: {} }, '#17 · '],
  [422, { error: { message: 'private-input' }, node_errors: ['private-id'] }, 'HTTP 422'],
  [422, { error: { extra_info: { node_id: '' } }, node_errors: { 402: {} } }, '#402 · '],
  [400, { error: { extra_info: { node_id: 'private-id' } }, node_errors: { 'private-id': {}, '041': {} } }, '#041 · '],
  [200, { node_errors: { 1429: {} } }, '#1429 · '],
  [200, { error: { extra_info: { node_id: 0 } }, node_errors: { 401: {} } }, '#0 · '],
  [200, { error: { message: 'private-text' }, node_errors: { 'private-id': {} } }, 'Local H3 rejected'],
] as const) {
  it(`reports rejected video prompts without echoing inputs (HTTP ${status}, ${prefix.trim()})`, async t => {
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url.endsWith('/object_info')) return Response.json({});
      calls.push(new URL(url).pathname);
      return Response.json(body, { status });
    });
    await assert.rejects(generateLocalVideo({ notes: 'engine=comfyui', model: 'local-h3', prompt: 'test' }), error => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /private-|API key/i);
      assert.ok(error.message.startsWith(prefix));
      assert.equal(classifyTrackingError(error), 'validation');
      assert.deepEqual(operationFailure(error), { status: 400, code: 'local_video_invalid_request' });
      const detail = localDiagnostics('comfyui', error, true);
      assert.equal(detail.local_failure_source, 'invalid_request');
      assert.equal(detail.http_status, status === 200 ? undefined : status);
      assert.match(formatUserError(error.message, 'zh-CN', { context: 'node' }), /本地 H3 拒绝/);
      return true;
    });
    assert.deepEqual(calls, ['/prompt']);
  });
}

for (const [status, category] of [[401, 'auth'], [402, 'runtime'], [403, 'auth'], [429, 'rate_limit'], [500, 'server_error']] as const) {
  it('cancels a non-validation prompt response without reading it, HTTP ' + status, async t => {
    let cancelled = false;
    const body = new ReadableStream({ cancel() { cancelled = true; } });
    const response = new Response(body, { status });
    const json = t.mock.method(response, 'json', async () => assert.fail('unexpected JSON read'));
    t.mock.method(globalThis, 'fetch', async (url: string) => url.endsWith('/object_info') ? Response.json({}) : response);
    await assert.rejects(generateLocalVideo({ notes: 'engine=freevideo', model: 'local-h3', prompt: 'test' }), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, new RegExp('HTTP ' + status));
      assert.equal(localDiagnostics('freevideo', error, true).http_status, status);
      assert.equal(classifyTrackingError(error), category);
      return true;
    });
    assert.equal(json.mock.callCount(), 0);
    assert.equal(cancelled, true);
  });
}

it('preserves cancellation while reading a rejected ComfyUI prompt', async t => {
  const controller = new AbortController();
  const response = new Response(null, { status: 422 });
  t.mock.method(response, 'json', async () => {
    controller.abort(new Error('cancelled by caller'));
    throw new DOMException('interrupted read', 'AbortError');
  });
  t.mock.method(globalThis, 'fetch', async (url: string) => url.endsWith('/object_info') ? Response.json({}) : response);
  await assert.rejects(generateLocalVideo({
    notes: 'engine=comfyui', model: 'local-h3', prompt: 'test', signal: controller.signal,
  }), error => controller.signal.aborted && error === controller.signal.reason);
});

it('ignores malformed validation JSON without leaking the response', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string) => url.endsWith('/object_info')
    ? Response.json({}) : new Response('private-response', { status: 400 }));
  await assert.rejects(generateLocalVideo({ notes: 'engine=comfyui', model: 'local-h3', prompt: 'test' }), error => {
    assert.ok(error instanceof Error);
    assert.doesNotMatch(error.message, /private-|#/);
    assert.equal(classifyTrackingError(error), 'validation');
    return true;
  });
});

it('reports a failed history entry before downloading any partial outputs', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/prompt')) return Response.json({ prompt_id: 'job' });
    assert.ok(url.endsWith('/history/job'));
    return Response.json({ job: {
      status: { status_str: 'failed', messages: ['private detail', ['execution_error', { node_id: 'private-id' }]] },
      outputs: { 2: { images: [{ filename: 'partial.png' }] } },
    } });
  });
  await assert.rejects(
    generateLocalImage({ notes: 'engine=comfyui', model: 'local-h3', prompt: 'blue' }),
    error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^Local generation failed/);
      assert.doesNotMatch(error.message, /private/);
      return true;
    },
  );
});

it('propagates cancellation even after a usable clip', async t => {
  const controller = new AbortController();
  let downloads = 0;
  const opts = await workflow(t, [['clip.mp4', mp4], ['preview.png', png]], () => {
    if (++downloads === 2) controller.abort();
  });
  await assert.rejects(generateLocalVideo({ ...opts, signal: controller.signal }), { name: 'AbortError' });
});
