import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { generateLocalVideo } from '../server/providers/local-video.ts';
import { ProviderService } from '../server/providers/store.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER } from './fixtures/media.ts';

type File = { filename: string; type?: string | null; format?: string; status?: number; clip?: Buffer; header?: string };
const source = { filename: 'source.mp4', type: 'input' };
const trim = { filename: 'trim.mp4', type: 'temp' };
const crop = { filename: 'crop.mp4', type: 'temp' };
const final = { filename: 'final.mp4', type: 'output' };
const baseUrl = 'http://127.0.0.1:8188';
const request = { model: 'local-h3', prompt: 'cut', baseUrl, notes: 'engine=comfyui' };

function history(t: TestContext, files: File[]) {
  const env = t.mock.property(process, 'env');
  env.env = { ...env.env, OPENTV_LOCAL_H3_WORKFLOW: '' };
  const downloads: string[] = [];
  // Native LoadVideo, VideoTrim, VideoCrop and SaveVideo all use the images key.
  const outputs = () => Object.fromEntries(files.map(({ filename, type, format }, i) => [i, { images: [{ filename, type, format }] }]));
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/object_info') return Response.json({ FreeVideoGenerate: {}, SaveVideo: {} });
    if (pathname === '/prompt') return Response.json({ prompt_id: 'job' });
    if (pathname === '/history/job') return Response.json({ job: { status: { completed: true }, outputs: outputs() } });
    assert.equal(pathname, '/view');
    const file = files.find(f => f.filename === searchParams.get('filename'));
    assert.ok(file);
    downloads.push(file.filename);
    const bytes = file.clip ?? (file.filename.endsWith('.png') ? VALID_PNG_BUFFER : VALID_MP4_BUFFER);
    if (file.status === 206) {
      return new Response(new Uint8Array(bytes.subarray(0, 32)), {
        status: 206, headers: {
          'Content-Range': 'bytes 0-31/' + bytes.length,
          'Content-Type': file.header ?? 'application/octet-stream',
        },
      });
    }
    return new Response(new Uint8Array(bytes), {
      status: file.status ?? 200, headers: file.header ? { 'Content-Type': file.header } : {},
    });
  });
  return downloads;
}

it('saves only the finished ComfyUI clip to the requested path', async t => {
  const downloads = history(t, [source, trim, crop, final]);
  const dir = await mkdtemp(join(tmpdir(), 'comfy-export-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const saved = join(dir, 'cut.mp4');
  const service = new ProviderService(join(dir, 'config.json'));
  const id = 'local-minimax-h3';
  await service.upsertProvider({ id, kind: 'local-video', name: 'Test', enabled: true, baseUrl, notes: request.notes });
  const result = await service.generateVideo({
    model: request.model, prompt: request.prompt, providerId: id, requiredProviderId: id, saveToPath: saved,
  });
  assert.deepEqual(downloads, ['final.mp4']);
  assert.deepEqual(result.outputs.map(o => o.savedPath), [saved]);
  assert.deepEqual(await readFile(saved), VALID_MP4_BUFFER);
});

for (const engine of ['comfyui', 'freevideo']) {
  it(engine + ' never shifts later clips into a missing video slot', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'comfy-batch-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const paths = ['cut.mp4', 'cut-2.mp4', 'cut-3.mp4'].map(name => join(dir, name));
    // Distinct MP4 free boxes make any change to batch order observable.
    const clip = (id: number) => Buffer.concat([VALID_MP4_BUFFER, Buffer.from([0, 0, 0, 9, 102, 114, 101, 101, id])]);
    const previous = paths.map((_, i) => clip(i));
    await Promise.all(paths.map((path, i) => writeFile(path, previous[i])));
    const read = () => Promise.all(paths.map(path => readFile(path)));
    const saved = paths.map((_, i) => ({ filename: i + '.mp4', type: 'output', clip: clip(i + 3), status: 200 }));
    const previews = paths.map((_, i) => ({ filename: 'preview-' + i + '.mp4', type: 'temp', clip: clip(i + 6), status: 200 }));
    const downloads = history(t, [...saved, ...previews]);
    const service = new ProviderService(join(dir, 'config.json'));
    const id = 'local-minimax-h3';
    await service.upsertProvider({ id, kind: 'local-video', name: 'Test', enabled: true, baseUrl, notes: 'engine=' + engine });
    const run = () => service.generateVideo({
      model: request.model, prompt: request.prompt, providerId: id, requiredProviderId: id, saveToPath: paths[0],
    });
    const middle = { ...saved[1], format: undefined, header: undefined };
    for (const file of [
      { status: 206 },
      { status: 206, filename: '1.ogg', header: 'video/ogg' },
      { status: 206, filename: '1.ogg', format: 'video/ogg' },
      { status: 206, format: 'image/png' },
      { status: 206, filename: '1.png', format: 'image/png', header: 'VIDEO/MP4; codecs=avc1' },
      { header: 'text/html', clip: Buffer.from('<html>failed</html>') },
      { filename: '1.ogg', header: 'audio/ogg', clip: Buffer.from('OggS') },
    ]) {
      Object.assign(saved[1], middle, file);
      await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
      assert.deepEqual(await read(), previous);
    }
    Object.assign(saved[1], middle);
    const first = saved[0].clip;
    saved[0].clip = Buffer.from('<html>failed</html>');
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    assert.deepEqual(await read(), previous);
    saved[0].clip = first;
    assert.ok(!downloads.some(name => name.startsWith('preview-')));
    saved[1].status = 502;
    await assert.rejects(run(), /HTTP 502/);
    assert.deepEqual(await read(), previous);
    for (const file of saved) file.status = 206;
    previews[1].status = 206;
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    assert.deepEqual(await read(), previous);
    previews[1].status = 200;
    await run();
    assert.deepEqual(await read(), previews.map(file => file.clip));
    for (const file of saved) file.status = 200;
    await run();
    assert.deepEqual(await read(), saved.map(file => file.clip));
  });
}

for (const filename of ['clip.GIF', 'unlabelled']) {
  it('preserves the video slot for a failed download of ' + filename, async t => {
    history(t, [final, { filename, status: 206 }]);
    await assert.rejects(generateLocalVideo(request), { code: 'LOCAL_OUTPUT_INVALID' });
  });
}

for (const engine of ['comfyui', 'freevideo']) {
  it(engine + ' keeps both videos when unrelated sidecar downloads fail', async t => {
    history(t, [final, { filename: 'sound.ogg', format: 'audio/ogg', status: 404 },
      ...['cover.png', 'notes.json', 'audio.wav', 'dialogue.ass', 'data.NPZ', 'state.safetensors', 'frame.latent']
        .map(filename => ({ filename, status: 404 })),
      { filename: 'second.mp4' }]);
    const result = await generateLocalVideo({ ...request, notes: 'engine=' + engine });
    assert.deepEqual(result.outputs.map(output => new URL(output.sourceUrl!).searchParams.get('filename')), ['final.mp4', 'second.mp4']);
  });
}

it('keeps saved videos in order with interleaved previews and missing output types', async t => {
  const downloads = history(t, [{ filename: 'a.mp4' }, trim, { filename: 'b.mp4', type: null }, crop]);
  const result = await generateLocalVideo({ ...request, notes: 'engine=freevideo' });
  assert.deepEqual(downloads, ['a.mp4', 'b.mp4']);
  assert.equal(result.outputs.length, 2);
});

it('falls back to both previews if no saved video downloads successfully', async t => {
  const downloads = history(t, [trim, { filename: 'frame.png' }, { ...final, status: 502 }, crop, source]);
  const result = await generateLocalVideo(request);
  assert.deepEqual(downloads, ['frame.png', 'final.mp4', 'trim.mp4', 'crop.mp4']);
  assert.equal(result.outputs.length, 2);
});

it('rejects input-only history without downloading the original video', async t => {
  const downloads = history(t, [source]);
  await assert.rejects(generateLocalVideo(request), { code: 'LOCAL_OUTPUT_INVALID' });
  assert.deepEqual(downloads, []);
});
