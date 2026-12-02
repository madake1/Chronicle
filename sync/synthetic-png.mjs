import { randomBytes } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

export function syntheticPng(size) {
  const width = size * 4 + 1;
  const pixels = randomBytes(size * width);
  for (let i = 0; i < pixels.length; i += width) pixels[i] = 0;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size); header.writeUInt32BE(size, 4);
  header[8] = 8; header[9] = 6;
  const chunk = (type, data) => {
    const content = Buffer.concat([Buffer.from(type), data]);
    const size = Buffer.alloc(4), checksum = Buffer.alloc(4);
    size.writeUInt32BE(data.length); checksum.writeUInt32BE(crc32(content));
    return Buffer.concat([size, content, checksum]);
  };
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'), chunk('IHDR',header),
    chunk('IDAT',deflateSync(pixels)), chunk('IEND',Buffer.alloc(0))]);
}
