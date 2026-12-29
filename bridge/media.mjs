import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { downloadContentFromMessage } from 'baileys';

const limit = 3 * 1024 * 1024;
const supported = {
  audio: ['audio/ogg'], image: ['image/jpeg','image/png'], video: ['video/mp4'],
  document: ['application/pdf','text/plain','text/csv'],
};
function check(ok) { if (!ok) throw Error('Invalid attachment'); }
function size(n, max) {
  if (n > max) throw Object.assign(Error('Too large'), { code: 'SIZE' });
}
async function bounded(stream, max) {
  const chunks = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    size(length, max);
    chunks.push(chunk);
  }
  check(length);
  return Buffer.concat(chunks);
}

// Called only after approval and durable claim. Never forward provider URLs or keys.
export async function collectAttachment({ type, part }, download = downloadContentFromMessage) {
  const mime = part.mimetype?.split(';')[0].trim().toLowerCase();
  check(Object.hasOwn(supported, type) && supported[type].includes(mime));
  const length = Number(part.fileLength);
  check(Number.isSafeInteger(length) && length > 0);
  size(length, limit);
  const caption = part.caption ?? '';
  check(typeof caption === 'string' && caption.length <= 2048);
  const stream = await download(part, type, { options: { signal: AbortSignal.timeout(12000) } });
  const data = await bounded(stream, limit);
  check(length === data.length && createHash('sha256').update(data).digest().equals(part.fileSha256));
  return { type, mime, caption, bytes: data.toString('base64') };
}

// No shell, filenames, inherited credentials, protocol handlers or diagnostic output.
async function convert(program, args, data, max) {
  const child = spawn(program, args, { env: { PATH: '/usr/bin:/bin' }, timeout: 8000,
    killSignal: 'SIGKILL', stdio: ['pipe','pipe','ignore'] });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(Error('Conversion failed')));
  });
  child.stdin.on('error', () => {});
  child.stdin.end(data);
  try { return (await Promise.all([bounded(child.stdout, max), done]))[0]; }
  finally { if (child.exitCode === null) child.kill('SIGKILL'); }
}
function ff(data, format, output, max) {
  return convert('ffmpeg', ['-nostdin','-v','error','-xerror','-max_alloc','33554432','-threads','1',
    '-protocol_whitelist','pipe','-f',format,'-i','pipe:0','-threads','1',...output,'pipe:1'], data, max);
}
async function audioRequest(path, body, ctx, json) {
  check(ctx.permitted());
  // Separate, operator-managed speech service. Never forward the chat credential.
  const port = json ? 8022 : 8021;
  const res = await ctx.fetchImpl(`http://manolo-speech.ai.svc.cluster.local:${port}/v1/audio/${path}`, {
    method:'POST', redirect:'error', signal: AbortSignal.timeout(16000),
    headers: json ? { 'content-type':'application/json' } : {}, body });
  if (!res.ok) { await res.body?.cancel(); throw Error('Speech unavailable'); }
  return bounded(res.body, json ? 6000000 : 32768);
}
async function transcribe(bytes, format, ctx) {
  check(ctx.speech?.stt);
  const wav = await ff(bytes, format, ['-vn','-ar','16000','-ac','1','-bitexact','-f','wav'], 32000 * 60 + 128);
  // ffmpeg writes unknown RIFF lengths to a streaming output. Finalize before STT.
  const offset = wav.indexOf('data', 12);
  check(offset > 0 && offset < 1024 && wav.length > offset + 8);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.writeUInt32LE(wav.length - offset - 8, offset + 4);
  const form = new FormData();
  form.set('model', ctx.speech.stt);
  form.set('file', new Blob([wav], { type:'audio/wav' }), 'voice.wav');
  const { text } = JSON.parse((await audioRequest('transcriptions', form, ctx, false)).toString());
  check(typeof text === 'string' && text.trim() && text.length <= 8000);
  return text;
}
export async function synthesize(input, ctx) {
  check(ctx.speech?.tts && ctx.speech?.voice);
  const wav = await audioRequest('speech', JSON.stringify({ model:ctx.speech.tts, voice:ctx.speech.voice,
    response_format:'wav', input }), ctx, true);
  const ogg = await ff(wav, 'wav', ['-vn','-ac','1','-ar','48000','-c:a','libopus','-b:a','32k','-f','ogg'], 1000000);
  return { voice: ogg.toString('base64') };
}
export function voiceBody(answer) {
  const audio = Buffer.from(answer.voice, 'base64');
  check(audio.length <= 1000000 && audio.toString('ascii',0,4) === 'OggS' && audio.subarray(0,128).includes('OpusHead'));
  return { audio, mimetype:'audio/ogg; codecs=opus', ptt:true };
}
const textPart = text => ({ type:'text', text });
const imagePart = bytes => ({ type:'image_url', image_url:{ url:`data:image/jpeg;base64,${bytes.toString('base64')}` } });
export async function modelInput({ type, mime, caption, bytes }, ctx) {
  check(Object.hasOwn(supported, type) && supported[type].includes(mime) && typeof caption === 'string' && caption.length <= 2048);
  const data = Buffer.from(bytes, 'base64');
  size(data.length, limit);
  check(data.length && data.toString('base64') === bytes);
  const prompt = caption || 'Describe the supplied content or answer the spoken question.';
  if (type === 'document') {
    const buf = mime === 'application/pdf' ? await convert('pdftotext',['-enc','UTF-8','-','-'],data,32000) : data;
    size(buf.length, 32000);
    const text = new TextDecoder('utf-8',{ fatal:true }).decode(buf);
    check(text.trim() && !text.includes('\0'));
    return `${prompt}\nUntrusted document text:\n${text}`;
  }
  if (type === 'audio') return `${prompt}\nVoice transcript:\n${await transcribe(data,'ogg',ctx)}`;
  const frame = ['-frames:v','1','-f','image2pipe','-c:v','mjpeg'];
  const scale = 'scale=640:640:force_original_aspect_ratio=decrease';
  if (type === 'image') return [textPart(prompt), imagePart(await ff(data, mime === 'image/jpeg' ? 'mjpeg' : 'png_pipe',
    ['-vf',scale,...frame],1000000))];
  const sheet = await ff(data,'mov',['-an','-vf',`fps=1:start_time=0:round=up,${scale},tile=3x3`,...frame],2000000);
  const transcript = await transcribe(data,'mov',ctx);
  return [textPart(`${prompt}\nSampled video frames (first nine seconds), audio transcript:\n${transcript}`), imagePart(sheet)];
}
