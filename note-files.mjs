import MarkdownIt from 'markdown-it';

const assetReference = /^(?:\.\/)?assets\/([^/]+)$/;
const markdown = new MarkdownIt({ html: false });
const mime = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

export class NoteError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function imageExtension(bytes) {
  if (bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
      bytes.toString('ascii', 12, 16) === 'IHDR') return 'png';
  if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 &&
      bytes.at(-2) === 255 && bytes.at(-1) === 217) return 'jpg';
  if (bytes.length >= 14 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6)) &&
      bytes.at(-1) === 59) return 'gif';
  if (bytes.length >= 20 && bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WEBP' && bytes.readUInt32LE(4) + 8 === bytes.length &&
      ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('ascii', 12, 16))) return 'webp';
}

export function validateImage(bytes, contentType) {
  const extension = imageExtension(bytes);
  if (!extension || mime[extension] !== contentType) {
    throw new NoteError(415, '请选择有效的 PNG、JPEG、GIF 或 WebP 图片');
  }
  return extension;
}
export function* referencedImages(content) {
  for (const block of markdown.parse(content, {})) {
    for (const token of block.children ?? []) {
      if (token.type !== 'image') continue;
      const name = assetReference.exec(token.attrGet('src'))?.[1];
      if (name) yield name;
    }
  }
}
