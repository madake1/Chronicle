import { getSchema, Node } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Image from '@tiptap/extension-image';
import Code from '@tiptap/extension-code';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';

const softBreak = Node.create({
  name: 'softBreak', inline: true, group: 'inline', atom: true,
  renderHTML() { return ['span', { 'data-soft-break': '' }, '\n']; },
});
const tableCell = extension => extension.extend({
  addAttributes() { return { ...this.parent(), align: { default: null } }; },
});
export const documentExtensions = [
  StarterKit.configure({ paragraph: false, code: false }),
  Code.extend({ excludes: '' }),
  Node.create({
    name: 'paragraph', group: 'block', content: 'inline*',
    addAttributes() { return { tight: { default: false } }; },
    renderHTML() { return ['p', 0]; },
  }),
  softBreak,
  Image.extend({
    addAttributes() {
      return { ...this.parent(), attachmentId: { default: null }, name: { default: null } };
    },
  }).configure({ inline: true }),
  Table,
  TableRow,
  tableCell(TableHeader),
  tableCell(TableCell),
];

export const documentSchema = getSchema(documentExtensions);

export function checkDocument(document) {
  const node = documentSchema.nodeFromJSON(document);
  node.check();
  return node;
}

const attachmentName = /^[a-f0-9-]{36}\.(png|jpg|gif|webp)$/;
const safeUrl = /^(?:(?:https?|mailto|ftp|tel|sms|geo|xmpp):|(?![\s\S]*:))/i;

export function validatePersonalDocument(document, resolveAttachment) {
  const root = checkDocument(document);
  if (root.type !== documentSchema.topNodeType) throw new Error('正文必须是文档');
  const attachments = new Set();
  root.descendants(node => {
    for (const mark of node.marks) {
      if (mark.type.name === 'link' &&
          (typeof mark.attrs.href !== 'string' || !safeUrl.test(mark.attrs.href.trim()) ||
           /[\u0000-\u001f\u007f]/.test(mark.attrs.href))) throw new Error('正文链接无效');
    }
    if (node.type.name !== 'image') return;
    const { attachmentId, name, src, width, height } = node.attrs;
    for (const dimension of [width, height]) {
      if (dimension !== null && (!Number.isInteger(Number(dimension)) || Number(dimension) < 1 ||
          Number(dimension) > 10000)) throw new Error('图片尺寸无效');
    }
    if (attachmentId === null && name === null) {
      // Old Markdown imports may contain a URL. Readers display only its alternative text.
      if (src !== null && (typeof src !== 'string' || !safeUrl.test(src.trim()))) throw new Error('图片地址无效');
      return;
    }
    if (src !== null || typeof name !== 'string' || !attachmentName.test(name) ||
        typeof attachmentId !== 'string' || resolveAttachment(name) !== attachmentId) {
      throw new Error('正文附件引用与授权不一致');
    }
    attachments.add(name);
  });
  return { root, attachments };
}
