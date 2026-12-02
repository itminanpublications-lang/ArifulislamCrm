// A fake Chatwoot ("rails") for .github/scripts/stack-check.sh. It answers
// "RAILS <method> <url>" so the test can tell which upstream answered, and for a POST to
// /webhooks/whatsapp/* it reports exactly what it received (the SHA-256 of the body bytes,
// the signature header, the content type and the length), with status 202 and a header
// of its own, so the test can prove that the bridge's tee forwards the identical bytes and
// that the answer Meta would get is the one Chatwoot gave.
const http = require('node:http');
const crypto = require('node:crypto');

http.createServer((req, res) => {
  res.setHeader('x-upstream', 'rails');

  if (req.method === 'POST' && req.url.startsWith('/webhooks/whatsapp/')) {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      res.statusCode = 202;
      res.setHeader('x-rails-saw-length', String(body.length));
      res.setHeader('x-rails-saw-signature', String(req.headers['x-hub-signature-256'] || ''));
      res.setHeader('x-rails-saw-type', String(req.headers['content-type'] || ''));
      res.end(`RAILS-WA ${req.url} ${crypto.createHash('sha256').update(body).digest('hex')}`);
    });
    return;
  }

  res.end(`RAILS ${req.method} ${req.url}`);
}).listen(3000);
