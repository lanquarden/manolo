import { prepareWAMessageMedia } from 'baileys';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { collectAttachment, voiceBody } from './media.mjs';
import { endpoint } from './transport.mjs';
import { homeReceiver } from './home.mjs';

const token = () => randomBytes(32).toString('hex');
const ff = (args,input) => execFileSync('ffmpeg',['-v','error',...args,'pipe:1'],{input,maxBuffer:16000000});
const audio = ['-f','lavfi','-i','sine=frequency=729:duration=1'];
const video = ['-f','lavfi','-i','color=blue:size=160x120:duration=1'];
function pdf(text) {
  const content = `BT /F1 14 Tf 50 700 Td (${text}) Tj ET`;
  let body = '%PDF-1.4\n';
  const offsets = [];
  for (const obj of ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',`<< /Length ${content.length} >>\nstream\n${content}\nendstream`]) {
    offsets.push(String(body.length).padStart(10,'0')+' 00000 n ');
    body += `${offsets.length} 0 obj\n${obj}\nendobj\n`;
  }
  return Buffer.from(`${body}xref\n0 6\n0000000000 65535 f \n${offsets.join('\n')}\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF`);
}
test('oversize and unsupported types never download; mismatched bytes rejected', async () => {
  let calls = 0;
  const collect = part => collectAttachment({ type:'document',part },async () => { calls++; return Readable.from([Buffer.from('x')]); });
  await assert.rejects(collect({mimetype:'text/plain',fileLength:4000000}),{code:'SIZE'});
  await assert.rejects(collect({mimetype:'application/octet-stream',fileLength:1}));
  assert.equal(calls,0);
  await assert.rejects(collect({mimetype:'text/plain',fileLength:1,fileSha256:Buffer.alloc(32)}));
  assert.equal(calls,1);
});

test('synthetic file bytes through signed receiver, real codecs and PDF extraction, simulated STT, vision chat and TTS', async t => {
  const dir = mkdtempSync(join(tmpdir(),'family-codec-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const config = { kind:'group',home:'shared',key:randomBytes(32),revision:'a',media:true };
  const client = endpoint(config), calls = [];
  const spoken = token(), response = token(), text = token(), caption = token();
  const receiver = homeReceiver({ ...config, family:true, model:'fixture',apiKey:token(), path:join(dir,'db'),
    permitted:()=>true, baseUrl:'https://mock.invalid', speech:{stt:'fixture',tts:'fixture',voice:'mock'},
    fetchImpl:async (url,{body,headers,redirect}) => {
      assert.equal(redirect,'error');
      if (url.includes('/audio/')) {
        assert.equal(new Headers(headers).has('authorization'),false);
        assert.equal(new URL(url).origin, 'http://manolo-speech.ai.svc.cluster.local:' + (url.endsWith('/speech') ? '8022' : '8021'));
      } else {
        assert.equal(url,'https://mock.invalid/v1/chat/completions');
        assert.ok(new Headers(headers).has('authorization'));
      }
      if (url.endsWith('/transcriptions')) {
        const wav = Buffer.from(await body.get('file').arrayBuffer());
        assert.equal(wav.toString('ascii',0,4),'RIFF'); assert.ok(wav.length>20000);
        return Response.json({text:spoken});
      }
      if (url.endsWith('/speech')) {
        assert.equal(JSON.parse(body).input,response);
        const wav = ff([...audio,'-f','wav']);
        wav.writeUInt32LE(wav.length-8,4);
        wav.writeUInt32LE(wav.length-wav.indexOf('data')-8,wav.indexOf('data')+4);
        return new Response(wav);
      }
      calls.push(JSON.parse(body).messages.at(-1).content);
      return Response.json({ choices:[{finish_reason:'stop',message:{role:'assistant',content:response}}] });
    } });
  t.after(receiver.close);
  for (const [type,mimetype,data] of [
    ['audio','audio/ogg',ff([...audio,'-c:a','libopus','-f','ogg'])],
    ['image','image/jpeg',ff([...video,'-frames:v','1','-c:v','mjpeg','-f','image2pipe'])],
    ['video','video/mp4',ff([...video,...audio,'-c:v','mpeg4','-c:a','aac','-movflags','frag_keyframe+empty_moov','-f','mp4'])],
    ['document','application/pdf',pdf(text.slice(0,20))], ['document','text/plain',Buffer.from(text)],
  ]) {
    const part = { mimetype, caption, fileLength:data.length, fileSha256:createHash('sha256').update(data).digest() };
    const attachment = await collectAttachment({type,part},async ()=>Readable.from([data]));
    const result = await client.send({kind:'group',sender:token(),conversation:token(),requestId:token(),text:'[attachment]',attachment},receiver.receive);
    if (type === 'audio') {
      const ptt = voiceBody(result);
      assert.equal(ptt.ptt,true);
      const prepared = await prepareWAMessageMedia(ptt, { upload: async () => ({ mediaUrl:'https://mock.invalid/a',directPath:'/a' }) });
      assert.equal(prepared.audioMessage.ptt,true);
      assert.equal(prepared.audioMessage.mimetype,'audio/ogg; codecs=opus');
      assert.ok(prepared.audioMessage.seconds >= 1);
      assert.ok(ff(['-i','pipe:0','-f','s16le'],ptt.audio).length>10000);
    } else assert.equal(result,response);
    const content = calls.at(-1);
    assert.ok(JSON.stringify(content).includes(caption));
    if (type==='document') assert.ok(content.includes(text.slice(0,20)));
    if (type==='video' || type==='audio') assert.ok(JSON.stringify(content).includes(spoken));
    if (type==='video' || type==='image') {
      const pixels = ff(['-i','pipe:0','-pix_fmt','rgb24','-f','rawvideo'],Buffer.from(content[1].image_url.url.split(',')[1],'base64'));
      assert.ok(pixels[2]>200 && pixels[0]<30);
    }
  }
  assert.equal(calls.length,5);
});
