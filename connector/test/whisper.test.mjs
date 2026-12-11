import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SendError } from '../lib/link.js';
import { createVoiceInbox, createWhisper } from '../lib/whisper.js';

async function fakeWhisper(opts = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pwis-w-'));
  const exe = path.join(dir, 'whisper-cli.exe');
  const model = path.join(dir, 'ggml-base.bin');
  await writeFile(exe, '');
  await writeFile(model, '');
  const calls = [];
  const runner = async (bin, args) => {
    calls.push([path.basename(bin), args]);
    if (bin === exe) {
      const of = args[args.indexOf('-of') + 1];
      await writeFile(`${of}.txt`, ' hello from the PC \n');
    }
    return { stdout: '', stderr: '' };
  };
  return { w: createWhisper({ exe, model, runner, ...opts }), calls };
}

test('whisper: status, direct wav, ffmpeg for other formats', async () => {
  assert.deepEqual(await createWhisper({}).status(), { ready: false, model: '' });
  const { w, calls } = await fakeWhisper();
  assert.deepEqual(await w.status(), { ready: true, model: 'ggml-base.bin' });
  assert.equal(await w.transcribe('C:/a.wav'), 'hello from the PC');
  assert.ok(calls[0][1].includes('-otxt') && calls[0][1].includes('-nt'));
  await assert.rejects(w.transcribe('C:/a.m4a'), /needs ffmpeg/);
  const { w: w2, calls: c2 } = await fakeWhisper({ ffmpeg: 'ffmpeg' });
  await w2.transcribe('C:/a.ogg');
  assert.equal(c2[0][0], 'ffmpeg');
  assert.ok(c2[0][1].includes('16000'));
});

test('voice inbox: waits until stable, posts once, retries sends without re-transcribing', async () => {
  const { w, calls } = await fakeWhisper();
  const dir = await mkdtemp(path.join(tmpdir(), 'pwis-voice-'));
  const file = path.join(dir, 'memo.wav');
  await writeFile(file, 'RIFFdata');
  const old = new Date(Date.now() - 60000);
  await utimes(file, old, old);
  const posts = [];
  let fail = true;
  const inbox = createVoiceInbox({ dir, whisper: w, post: async (text, meta) => {
    if (fail) { fail = false; throw new SendError('offline'); }
    posts.push({ text, ...meta });
    return { proposal: 'p_1' };
  } });
  await inbox.scan(); // first sight: not yet stable
  assert.equal(calls.length, 0);
  await inbox.scan(); // transcribed, send fails, sidecar kept
  assert.equal(calls.length, 1);
  assert.ok((await readdir(dir)).includes('memo.wav.transcript.txt'));
  await inbox.scan(); // send succeeds without a second transcription
  assert.equal(calls.length, 1);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].text, 'hello from the PC');
  assert.equal(posts[0].source, 'memo.wav');
  assert.match(posts[0].request_id, /^[0-9a-f]{24}$/);
  assert.deepEqual((await readdir(dir)).sort(), ['Done']);
  assert.equal(await readFile(path.join(dir, 'Done', 'memo.wav.txt'), 'utf8'), 'hello from the PC');
});

test('voice inbox: failures go to Failed with the reason', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pwis-voice-'));
  await writeFile(path.join(dir, 'x.m4a'), 'data');
  const old = new Date(Date.now() - 60000);
  await utimes(path.join(dir, 'x.m4a'), old, old);
  const { w } = await fakeWhisper();
  const inbox = createVoiceInbox({ dir, whisper: w, post: async () => ({}) });
  await inbox.scan();
  await inbox.scan();
  assert.deepEqual(await readdir(path.join(dir, 'Failed')), ['x.m4a', 'x.m4a.error.txt']);
});
