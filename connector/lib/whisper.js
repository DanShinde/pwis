// Local speech-to-text with whisper.cpp (whisper-cli.exe). Audio never leaves
// the PC: only the text goes to PWIS, and only as a capture Dan approves.
//
// Voice inbox: drop or record audio into the link's voice folder (e.g.
// %USERPROFILE%\PWIS\Voice\Work). The agent transcribes each file once it has
// stopped growing, posts the text, then moves the audio and a .txt copy to Done\.
// Failures go to Failed\ with a .error.txt. whisper-cli reads WAV/MP3/FLAC itself;
// other formats (m4a, ogg/opus, webm, aac, amr) need ffmpeg on PATH or in config.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const DIRECT = new Set(['.wav', '.mp3', '.flac']);
const CONVERT = new Set(['.m4a', '.ogg', '.oga', '.opus', '.webm', '.aac', '.amr', '.wma', '.mp4']);
export const AUDIO = new Set([...DIRECT, ...CONVERT]);
const exists = (p) => access(p).then(() => true, () => false);

export function createWhisper({ exe = '', model = '', language = 'auto', threads = 4, ffmpeg = '', runner = run } = {}) {
  async function status() {
    const ready = !!exe && !!model && await exists(exe) && await exists(model);
    return { ready, model: model ? path.basename(model) : '' };
  }

  async function transcribe(file) {
    if (!(await status()).ready) throw new Error('whisper.cpp is not set up (whisper.exe / whisper.model in agent.json)');
    const ext = path.extname(file).toLowerCase();
    const work = await mkdtemp(path.join(tmpdir(), 'pwis-whisper-'));
    try {
      let input = file;
      if (!DIRECT.has(ext)) {
        if (!ffmpeg) throw new Error(`${ext} needs ffmpeg (set whisper.ffmpeg in agent.json) or save as WAV/MP3`);
        input = path.join(work, 'in.wav');
        await runner(ffmpeg, ['-nostdin', '-loglevel', 'error', '-y', '-i', file, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', input], { timeout: 300000, windowsHide: true });
      }
      const outBase = path.join(work, 'out');
      await runner(exe, ['-m', model, '-f', input, '-l', String(language || 'auto'), '-t', String(threads || 4), '-nt', '-np', '-otxt', '-of', outBase], { timeout: 30 * 60000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
      const text = (await readFile(`${outBase}.txt`, 'utf8')).replace(/\s+\n/g, '\n').trim();
      if (!text) throw new Error('no speech found');
      return text;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  return { status, transcribe };
}

/** Watches one voice folder; post(text, meta) sends a transcript to PWIS. */
export function createVoiceInbox({ dir, whisper, post, log = () => {} }) {
  const seen = new Map(); // name -> "size:mtime" from the last scan
  let busy = false;

  async function move(file, sub, extra) {
    const dest = path.join(dir, sub);
    await mkdir(dest, { recursive: true });
    const base = path.basename(file);
    await rename(file, path.join(dest, base)).catch(() => {});
    if (extra) await writeFile(path.join(dest, `${base}${extra.suffix}`), extra.text, 'utf8');
  }

  async function scan() {
    if (busy || !dir) return;
    busy = true;
    try {
      await mkdir(dir, { recursive: true });
      const names = (await readdir(dir, { withFileTypes: true })).filter((d) => d.isFile() && AUDIO.has(path.extname(d.name).toLowerCase())).map((d) => d.name);
      for (const name of names) {
        const file = path.join(dir, name);
        const st = await stat(file).catch(() => null);
        if (!st) continue;
        const sig = `${st.size}:${st.mtimeMs}`;
        const stable = seen.get(name) === sig && Date.now() - st.mtimeMs > 3000;
        seen.set(name, sig);
        if (!stable || !st.size) continue;
        const sidecar = `${file}.transcript.txt`;
        try {
          let text = await readFile(sidecar, 'utf8').catch(() => '');
          if (!text) {
            log(`voice: transcribing ${name}`);
            text = await whisper.transcribe(file);
            await writeFile(sidecar, text, 'utf8'); // survives a failed post; no second transcription
          }
          const id = createHash('sha256').update(await readFile(file)).digest('hex').slice(0, 24);
          const r = await post(text, { source: name, request_id: id });
          await move(file, 'Done', { suffix: '.txt', text });
          await rm(sidecar, { force: true });
          seen.delete(name);
          log(`voice: ${name} sent (${r?.proposal || 'ok'})`);
        } catch (e) {
          if (e.retry) { log(`voice: ${name} waiting to send (${e.message})`); continue; }
          log(`voice: ${name} failed: ${e.message}`);
          await move(file, 'Failed', { suffix: '.error.txt', text: String(e.message) });
          await rm(sidecar, { force: true });
          seen.delete(name);
        }
      }
    } finally {
      busy = false;
    }
  }

  return { scan };
}
