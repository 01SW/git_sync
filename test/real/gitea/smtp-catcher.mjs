// Minimal SMTP catcher for real-environment tests: appends each received
// message (headers + decoded-enough body) to a JSONL file for assertions.
import fs from 'node:fs';
import { SMTPServer } from 'smtp-server';

const port = Number(process.env.SMTP_PORT ?? 2525);
const outFile = process.env.SMTP_OUT ?? '/tmp/git-sync-mails.jsonl';
fs.writeFileSync(outFile, '');

const server = new SMTPServer({
  authOptional: true,
  disabledCommands: ['STARTTLS', 'AUTH'],
  onData(stream, _session, callback) {
    let raw = '';
    stream.on('data', (chunk) => { raw += chunk.toString('utf8'); });
    stream.on('end', () => {
      const headerEnd = raw.indexOf('\r\n\r\n');
      const headers = (headerEnd >= 0 ? raw.slice(0, headerEnd) : raw).replace(/\r?\n[ \t]+/g, ' ');
      const bodyEncoded = headerEnd >= 0 ? raw.slice(headerEnd).replace(/^\r\n\r\n/, '') : '';
      const encoding = (/^Content-Transfer-Encoding:[ \t]*([\w-]+)/im.exec(headers)?.[1] ?? '').toLowerCase();
      let text = bodyEncoded;
      if (encoding === 'base64') text = Buffer.from(bodyEncoded.replace(/\s+/g, ''), 'base64').toString('utf8');
      else if (encoding === 'quoted-printable') {
        const bytes = [];
        const t = bodyEncoded.replace(/=\r?\n/g, '');
        for (let i = 0; i < t.length; i += 1) {
          const c = t[i];
          if (c === '=' && /^[0-9A-Fa-f]{2}$/.test(t.slice(i + 1, i + 3))) { bytes.push(parseInt(t.slice(i + 1, i + 3), 16)); i += 2; }
          else bytes.push(c.charCodeAt(0));
        }
        text = Buffer.from(bytes).toString('utf8');
      }
      const subjectRaw = (/^Subject:[ \t]*(.*)$/m.exec(headers)?.[1] ?? '').trim();
      const subject = subjectRaw.replace(/(\?=)\s+(=\?)/g, '$1$2').replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, _cs, enc, txt) => {
        if (enc.toUpperCase() === 'B') return Buffer.from(txt, 'base64').toString('utf8');
        const bytes = []; const t = txt.replace(/_/g, ' ');
        for (let i = 0; i < t.length; i += 1) {
          const c = t[i];
          if (c === '=' && /^[0-9A-Fa-f]{2}$/.test(t.slice(i + 1, i + 3))) { bytes.push(parseInt(t.slice(i + 1, i + 3), 16)); i += 2; }
          else bytes.push(c.charCodeAt(0));
        }
        return Buffer.from(bytes).toString('utf8');
      }).replace(/(\?=)\s+(=\?)/g, '$1$2');
      const to = (/^To:[ \t]*(.*)$/m.exec(headers)?.[1] ?? '').trim();
      fs.appendFileSync(outFile, JSON.stringify({ subject, to, text, at: new Date().toISOString() }) + '\n');
      console.log(`[mail] ${subject} -> ${to}`);
      callback();
    });
  },
});
server.listen(port, '127.0.0.1', () => console.log(`SMTP catcher on 127.0.0.1:${port}, writing ${outFile}`));
