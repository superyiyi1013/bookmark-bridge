import { generateKeyPairSync, createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

// Chrome 扩展 ID 算法：SHA256(SPKI DER 公钥) 取前 16 字节，每字节高低半字节映射到 a-p
const { publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'der' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const b64 = publicKey.toString('base64');
const hash = createHash('sha256').update(publicKey).digest();

let id = '';
for (let i = 0; i < 16; i++) {
  id += String.fromCharCode(97 + (hash[i] >> 4));
  id += String.fromCharCode(97 + (hash[i] & 15));
}

writeFileSync(new URL('./_pinned_key.txt', import.meta.url), b64);
writeFileSync(new URL('./_pinned_id.txt', import.meta.url), id);

console.log('PINNED_ID  =', id);
console.log('ID length  =', id.length, '(must be 32)');
console.log('ID charset =', /^[a-p]{32}$/.test(id) ? 'valid a-p' : 'INVALID');
console.log('KEY length =', b64.length, 'chars');