/** Optional package check, using Node.js built-ins only. */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const references = [...html.matchAll(/(?:src|href)="([^"#]+)"/g)].map(match => match[1]).filter(value => !/^(https?:|data:|mailto:)/.test(value));
for (const reference of references) {
  if (!fs.existsSync(path.join(root, reference.split(/[?#]/)[0]))) throw new Error(`Missing asset: ${reference}`);
}
const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
if (new Set(ids).size !== ids.length) throw new Error('Duplicate HTML id');
for (const match of html.matchAll(/href="#([^"]+)"/g)) {
  if (!ids.includes(match[1])) throw new Error(`Missing anchor: ${match[1]}`);
}
const localScripts = [...html.matchAll(/<script\\b[^>]*\\bsrc="([^"]+)"/g)]
  .map(match => match[1])
  .filter(source => !/^(https?:|data:)/.test(source));
for (const source of localScripts) {
  const scriptPath = path.join(root, source.split(/[?#]/)[0]);
  new vm.Script(fs.readFileSync(scriptPath, 'utf8'), { filename: source });
}
const checksumFile = path.join(root, 'SHA256SUMS.txt');
if (fs.existsSync(checksumFile)) {
  for (const entry of fs.readFileSync(checksumFile, 'utf8').trim().split('\n')) {
    const match = entry.match(/^([a-f0-9]{64})  (.+)$/);
    if (!match) throw new Error('Invalid checksum entry');
    const actual = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, match[2]))).digest('hex');
    if (actual !== match[1]) throw new Error(`Checksum mismatch: ${match[2]}`);
  }
}
console.log(`PASS: ${references.length} local references, ${ids.length} unique IDs, valid anchors and JavaScript syntax.`);
if (fs.existsSync(checksumFile)) console.log('PASS: all file checksums match.');
