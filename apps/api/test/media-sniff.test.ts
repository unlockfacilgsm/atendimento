import { describe, expect, it } from 'vitest';
import { checkUpload, inboundMime, sniffMime } from '../src/lib/file-sniff.js';
import { auth, getApp, signup } from './helpers.js';

// F-06: o tipo do arquivo vinha do navegador (Content-Type) e era aceito sem conferir o conteúdo.
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4000000000049454e44ae426082', 'hex');
const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200, 1)]);
const HTML = Buffer.from('<!doctype html><html><script>alert(document.cookie)</script></html>');
const PDF = Buffer.from('%PDF-1.4\n%âãÏÓ\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');

function multipart(file: { name: string; mime: string; data: Buffer }) {
  const boundary = '----teste' + Math.random().toString(16).slice(2);
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.mime}\r\n\r\n`);
  return { payload: Buffer.concat([head, file.data, Buffer.from(`\r\n--${boundary}--\r\n`)]), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

describe('tipo de arquivo pelo conteúdo (F-06)', () => {
  it('detecta pelos bytes, não pelo nome nem pelo tipo informado', () => {
    expect(sniffMime(PNG)).toBe('image/png');
    expect(sniffMime(PDF)).toBe('application/pdf');
    expect(checkUpload(PNG, 'image/png')).toEqual({ ok: true, mime: 'image/png' });
    expect(checkUpload(PNG, 'application/octet-stream')).toEqual({ ok: true, mime: 'image/png' });
    expect(checkUpload(EXE, 'image/png').ok).toBe(false);
    expect(checkUpload(HTML, 'image/png').ok).toBe(false);
    expect(checkUpload(HTML, 'text/plain').ok).toBe(false);
    expect(checkUpload(PDF, 'image/jpeg').ok).toBe(false);
    expect(checkUpload(Buffer.from('nome;telefone\nAna;5511999990000\n'), 'text/csv')).toEqual({ ok: true, mime: 'text/csv' });
  });

  it('mídia do WhatsApp nunca é perdida, mas fica gravada com o tipo real', () => {
    expect(inboundMime(EXE, 'image/jpeg')).toBe('application/octet-stream');
    expect(inboundMime(PNG, 'application/octet-stream')).toBe('image/png');
    expect(inboundMime(PNG, 'image/png')).toBe('image/png');
  });

  it('pela API: executável disfarçado de imagem e HTML disfarçado de PDF são recusados; PNG real passa', async () => {
    const c = await signup('profissional');
    const app = await getApp();
    const up = (name: string, mime: string, data: Buffer) => { const mp = multipart({ name, mime, data }); return app.inject({ method: 'POST', url: '/api/chatbots/media', headers: { ...auth(c.token), ...mp.headers }, payload: mp.payload }); };
    const exe = await up('foto.png', 'image/png', EXE);
    expect(exe.statusCode).toBe(415);
    const html = await up('boleto.pdf', 'application/pdf', HTML);
    expect(html.statusCode).toBe(415);
    const ok = await up('foto.png', 'image/png', PNG);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().mime).toBe('image/png');
  });
});
