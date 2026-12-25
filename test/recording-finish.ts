import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { NTgCalls, StreamMode } from 'ntgcalls';
import { TgCallsClient } from '../src/index.js';
import { ffmpegRecording } from '../src/media.js';

// ntgcalls 3.x kills the recorder command; ffmpeg must still complete the file.
if (process.platform === 'win32') {process.exit(0);}
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tgcalls-finish-'));
const leftovers = async () => (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith('tgcalls-recording-')).sort();
const before = await leftovers();
try {
  { // Kill the command like ntgcalls does, while ffmpeg still buffers everything it received.
    const { spawn } = await import('node:child_process');
    for (const name of ["it's a $HOME file.wav", 'song.mp3', 'song.m4a']) {
      const file = path.join(dir, name), recording = ffmpegRecording(file);
      // Let a shell parse the command, but make the recorder itself the process that is killed.
      const child = spawn('sh', ['-c', `exec ${recording.microphone.input}`], { stdio: ['pipe', 'ignore', 'inherit'] });
      const pcm = Buffer.alloc(96_000); // 1 s
      for (let i = 0; i < 48_000; i++) {pcm.writeInt16LE(Math.round(9000 * Math.sin(i / 20)), i * 2);}
      await new Promise((resolve) => child.stdin.write(pcm, resolve));
      const marker = /tgcalls-recording-[0-9a-f-]+/.exec(recording.microphone.input)![0];
      while (!(await leftovers()).includes(marker)) {await new Promise((r) => setTimeout(r, 5));} // ffmpeg is starting
      child.kill('SIGKILL');
      child.stdin.end();
      await recording.finished();
      const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' });
      assert.ok(Math.abs(Number(probe.stdout) - 1) < 0.1, `${name}: complete, got ${probe.stdout}`);
    }
  }
  { // The real native recorder, through the client.
    const chat = -100444n;
    const adapter: any = { isAdapter: true, resolveChatId: async (id: bigint) => id, getGroupCall: async () => ({ id: 1n, accessHash: 2n }), joinGroupCall: async () => '{}',
      extractConnectionParams: (x: string) => x, leaveGroupCall: async () => {}, installUpdateHandler: () => () => {}, dispose: () => {} };
    const tg = new TgCallsClient({ client: adapter }), errors: string[] = [];
    Object.defineProperty(tg.ntg, 'connect', { configurable: true, value: async () => {} });
    const native = NTgCalls.prototype.setStreamSources;
    Object.defineProperty(tg.ntg, 'setStreamSources', { configurable: true,
      value: async (id: bigint, mode: StreamMode, media: any) => mode === StreamMode.PLAYBACK ? native.call(tg.ntg, id, mode, media) : undefined });
    tg.on('recordingError', (_id, error) => { errors.push(error.message); });
    await tg.join(chat, { kind: 'external' }, { autoLeave: false });
    const file = path.join(dir, 'native.wav');
    await tg.startRecording(chat, file);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await tg.stopRecording(chat), file);
    assert.ok((await fs.stat(file)).size > 0, 'the file is complete when stopRecording() returns');
    assert.deepEqual(errors, []);
    await tg.startRecording(chat, path.join(dir, 'x.unknownformat'));
    await new Promise((r) => setTimeout(r, 300));
    await tg.stopRecording(chat);
    await new Promise((r) => setTimeout(r, 5));
    assert.match(errors.join(), /ffmpeg could not write .*unknownformat/);
    await tg.dispose();
  }
  { // A command that never started does not block.
    const started = Date.now();
    await ffmpegRecording(path.join(dir, 'never.wav')).finished();
    assert.ok(Date.now() - started < 2000);
  }
  assert.deepEqual(await leftovers(), before, 'no marker files are left');
} finally {
  await fs.rm(dir, { recursive: true, force: true });
}
console.log('Recording finish: killed recorder, native recorder, ffmpeg failure and cleanup passed.');
process.exit(0);
