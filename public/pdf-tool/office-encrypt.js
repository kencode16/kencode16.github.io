// 為 .docx 加上 Word 原生的「開啟密碼」（ECMA-376 Agile Encryption：AES-256 + SHA-512）。
// 規格：[MS-OFFCRYPTO] 2.3.4.10 – 2.3.4.15。全部在瀏覽器內用 Web Crypto 計算。
// 需要先載入 vendor/cfb.min.js（全域 CFB）來寫出 OLE 複合文件容器。

const subtle = globalThis.crypto.subtle;
const SPIN_COUNT = 100000;
const SEGMENT = 4096;

const BLOCK = {
  verifierInput: [0xfe, 0xa7, 0xd2, 0x76, 0x3b, 0x4b, 0x9e, 0x79],
  verifierValue: [0xd7, 0xaa, 0x0f, 0x6d, 0x30, 0x61, 0x34, 0x4e],
  keyValue: [0x14, 0x6e, 0x0b, 0xe7, 0xab, 0xac, 0xd0, 0xd6],
  hmacKey: [0x5f, 0xb2, 0xad, 0x01, 0x0c, 0xb9, 0xe1, 0xf6],
  hmacValue: [0xa0, 0x67, 0x7f, 0x02, 0xb2, 0x2c, 0x84, 0x33],
};

// \x06DataSpaces 底下的固定內容（與 Office 產生的完全相同）
const DATASPACES = {
  Version:
    '3c0000004d006900630072006f0073006f00660074002e0043006f006e007400610069006e00650072002e004400610074006100530070006100630065007300010000000100000001000000',
  DataSpaceMap:
    '08000000010000006800000001000000000000002000000045006e0063007200790070007400650064005000610063006b00610067006500320000005300740072006f006e00670045006e006300720079007000740069006f006e004400610074006100530070006100630065000000',
  'DataSpaceInfo/StrongEncryptionDataSpace':
    '0800000001000000320000005300740072006f006e00670045006e006300720079007000740069006f006e005400720061006e00730066006f0072006d000000',
  'TransformInfo/StrongEncryptionTransform/\x06Primary':
    '58000000010000004c0000007b00460046003900410033004600300033002d0035003600450046002d0034003600310033002d0042004400440035002d003500410034003100430031004400300037003200340036007d004e0000004d006900630072006f0073006f00660074002e0043006f006e007400610069006e00650072002e0045006e006300720079007000740069006f006e005400720061006e00730066006f0072006d00000001000000010000000100000000000000000000000000000004000000',
};

const hex = (s) => Uint8Array.from(s.match(/../g), (b) => parseInt(b, 16));
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const sha512 = async (data) => new Uint8Array(await subtle.digest('SHA-512', data));
const random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
const b64 = (bytes) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); };

// 長度補到 blockSize 的倍數（或截到指定長度），補值 0x36 依規格
function fit(bytes, len, pad = 0x36) {
  if (bytes.length >= len) return bytes.slice(0, len);
  const out = new Uint8Array(len).fill(pad);
  out.set(bytes);
  return out;
}

// AES-256-CBC，不加 padding（輸入長度必為 16 的倍數）。Web Crypto 會自動補 PKCS#7，丟掉最後一塊即可。
async function aesCbc(keyBytes, iv, data) {
  const key = await subtle.importKey('raw', keyBytes, 'AES-CBC', false, ['encrypt']);
  const out = new Uint8Array(await subtle.encrypt({ name: 'AES-CBC', iv }, key, data));
  return out.slice(0, data.length);
}

async function passwordHash(password, salt, onProgress) {
  const pw = new Uint8Array(password.length * 2);
  for (let i = 0; i < password.length; i++) {
    const c = password.charCodeAt(i);
    pw[2 * i] = c & 0xff;
    pw[2 * i + 1] = c >> 8;
  }
  let h = await sha512(concat(salt, pw));
  const buf = new Uint8Array(4 + 64);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < SPIN_COUNT; i++) {
    view.setUint32(0, i, true);
    buf.set(h, 4);
    h = await sha512(buf);
    if (onProgress && i % 5000 === 0) onProgress(i / SPIN_COUNT);
  }
  return h;
}

/**
 * @param {Uint8Array} docx  未加密的 .docx 位元組
 * @param {string} password
 * @param {(ratio:number)=>void} [onProgress]
 * @returns {Promise<Uint8Array>} 加密後的檔案（仍用 .docx 副檔名，Word 開啟時會要求密碼）
 */
export async function encryptOfficeFile(docx, password, onProgress) {
  const CFB = globalThis.CFB;
  if (!CFB) throw new Error('CFB library not loaded');

  const packageKey = random(32);
  const keySalt = random(16);
  const pwSalt = random(16);

  // 1. 由密碼推導金鑰，加密驗證值與 packageKey
  const H = await passwordHash(password, pwSalt, onProgress);
  const derive = async (block) => fit(await sha512(concat(H, Uint8Array.from(block))), 32);
  const verifierInput = random(16);
  const encVerifierInput = await aesCbc(await derive(BLOCK.verifierInput), pwSalt, verifierInput);
  const encVerifierValue = await aesCbc(await derive(BLOCK.verifierValue), pwSalt, await sha512(verifierInput));
  const encKeyValue = await aesCbc(await derive(BLOCK.keyValue), pwSalt, packageKey);

  // 2. 加密內容：每 4096 位元組一段，IV = SHA512(keySalt + 段落編號)
  const segments = [];
  for (let i = 0, n = 0; i < docx.length; i += SEGMENT, n++) {
    const chunk = docx.subarray(i, i + SEGMENT);
    const padded = fit(chunk, Math.ceil(chunk.length / 16) * 16, 0);
    const iv = fit(await sha512(concat(keySalt, u32(n))), 16);
    segments.push(await aesCbc(packageKey, iv, padded));
  }
  const size = new Uint8Array(8);
  new DataView(size.buffer).setUint32(0, docx.length, true);
  new DataView(size.buffer).setUint32(4, Math.floor(docx.length / 2 ** 32), true);
  const encryptedPackage = concat(size, ...segments);

  // 3. 資料完整性（HMAC-SHA512）
  const hmacKey = random(64);
  const hmac = await subtle.importKey('raw', hmacKey, { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
  const hmacValue = new Uint8Array(await subtle.sign('HMAC', hmac, encryptedPackage));
  const ivFor = async (block) => fit(await sha512(concat(keySalt, Uint8Array.from(block))), 16);
  const encHmacKey = await aesCbc(packageKey, await ivFor(BLOCK.hmacKey), hmacKey);
  const encHmacValue = await aesCbc(packageKey, await ivFor(BLOCK.hmacValue), hmacValue);

  const common = 'saltSize="16" blockSize="16" keyBits="256" hashSize="64" cipherAlgorithm="AES" cipherChaining="ChainingModeCBC" hashAlgorithm="SHA512"';
  const xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' +
    '<encryption xmlns="http://schemas.microsoft.com/office/2006/encryption" xmlns:p="http://schemas.microsoft.com/office/2006/keyEncryptor/password" xmlns:c="http://schemas.microsoft.com/office/2006/keyEncryptor/certificate">' +
    `<keyData ${common} saltValue="${b64(keySalt)}"/>` +
    `<dataIntegrity encryptedHmacKey="${b64(encHmacKey)}" encryptedHmacValue="${b64(encHmacValue)}"/>` +
    '<keyEncryptors><keyEncryptor uri="http://schemas.microsoft.com/office/2006/keyEncryptor/password">' +
    `<p:encryptedKey spinCount="${SPIN_COUNT}" ${common} saltValue="${b64(pwSalt)}" encryptedVerifierHashInput="${b64(encVerifierInput)}" encryptedVerifierHashValue="${b64(encVerifierValue)}" encryptedKeyValue="${b64(encKeyValue)}"/>` +
    '</keyEncryptor></keyEncryptors></encryption>';
  const encryptionInfo = concat(Uint8Array.from([4, 0, 4, 0, 0x40, 0, 0, 0]), new TextEncoder().encode(xml));

  // 4. 包成 OLE 複合文件
  const cfb = CFB.utils.cfb_new();
  CFB.utils.cfb_add(cfb, '/EncryptionInfo', encryptionInfo);
  CFB.utils.cfb_add(cfb, '/EncryptedPackage', encryptedPackage);
  for (const [path, data] of Object.entries(DATASPACES)) {
    CFB.utils.cfb_add(cfb, '/\x06DataSpaces/' + path, hex(data));
  }
  CFB.utils.cfb_del(cfb, '/\u0001Sh33tJ5');
  const out = CFB.write(cfb, { type: 'array', fileType: 'cfb' });
  if (onProgress) onProgress(1);
  return out instanceof Uint8Array ? out : new Uint8Array(out);
}
