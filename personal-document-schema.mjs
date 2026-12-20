import { getSchema, Mark, Node } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Image from '@tiptap/extension-image';
import Code from '@tiptap/extension-code';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';

const softBreak = Node.create({
  name: 'softBreak', inline: true, group: 'inline', atom: true,
  renderHTML() { return ['span', { 'data-soft-break': '' }, '\n']; },
});
const colorPattern = /^#[0-9a-f]{6}$/i;
const colorMark = (name, style) => Mark.create({
  name,
  addAttributes() {
    return {
      color: {
        default: null,
        parseHTML: element => element.getAttribute('data-' + name),
        renderHTML: ({ color }) => colorPattern.test(color ?? '') ?
          { ['data-' + name]: color, style: style + ':' + color } : {},
      },
    };
  },
  parseHTML() { return [{ tag: 'span[data-' + name + ']' }]; },
  renderHTML({ HTMLAttributes }) { return ['span', HTMLAttributes, 0]; },
});

const tableCell = extension => extension.extend({
  addAttributes() { return { ...this.parent(), align: { default: null } }; },
});
export const documentExtensions = [
  StarterKit.configure({ paragraph: false, code: false, trailingNode: { node: 'paragraph' } }),
  Code.extend({ excludes: '' }),
  Node.create({
    name: 'paragraph', priority: 1000, group: 'block', content: 'inline*',
    addAttributes() { return { tight: { default: false } }; },
    parseHTML() { return [{ tag: 'p' }]; },
    renderHTML() { return ['p', 0]; },
  }),
  softBreak,
  colorMark('textColor', 'color'),
  colorMark('highlight', 'background-color'),
  Image.extend({
    addInputRules() { return []; },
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

export const escapeHtml = text => String(text).replace(/[&<>"']/g, character =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const linkUrl = value => typeof value === 'string' && safeUrl.test(value.trim()) &&
  !/[\u0000-\u001f\u007f]/.test(value);
const dimension = value => (typeof value === 'number' || typeof value === 'string') && Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 10000;

export function renderPersonalDocument(document, imageUrl = () => null) {
  const root = checkDocument(document);
  const render = node => {
    const attrs = node.attrs;
    let html = '';
    node.forEach(child => { html += render(child); });
    switch (node.type.name) {
      case 'doc': break;
      case 'text': html = escapeHtml(node.text); break;
      case 'paragraph': html = '<p>' + html + '</p>'; break;
      case 'heading': {
        const tag = Number.isInteger(attrs.level) && attrs.level >= 1 && attrs.level <= 6 ? 'h' + attrs.level : 'h2';
        html = '<' + tag + '>' + html + '</' + tag + '>';
        break;
      }
      case 'bulletList': html = '<ul>' + html + '</ul>'; break;
      case 'orderedList': html = '<ol' + (Number.isSafeInteger(attrs.start) ? ' start="' + attrs.start + '"' : '') + '>' + html + '</ol>'; break;
      case 'listItem': html = '<li>' + html + '</li>'; break;
      case 'blockquote': html = '<blockquote>' + html + '</blockquote>'; break;
      case 'codeBlock':
        html = '<pre><code>' + html + '</code></pre>';
        if (typeof attrs.language === 'string' && /^mermaid(?:\s|$)/i.test(attrs.language.trim())) {
          html = '<chronicle-mermaid>' + html + '</chronicle-mermaid>';
        }
        break;
      case 'horizontalRule': html = '<hr>'; break;
      case 'hardBreak': html = '<br>'; break;
      case 'softBreak': html = '\n'; break;
      case 'table': html = '<table><tbody>' + html + '</tbody></table>'; break;
      case 'tableRow': html = '<tr>' + html + '</tr>'; break;
      case 'tableCell':
      case 'tableHeader': {
        const tag = node.type.name === 'tableCell' ? 'td' : 'th';
        const align = ['left', 'center', 'right'].includes(attrs.align) ? ' style="text-align:' + attrs.align + '"' : '';
        const spans = ['colspan', 'rowspan'].map(key => dimension(attrs[key]) ? ' ' + key + '="' + Number(attrs[key]) + '"' : '').join('');
        html = '<' + tag + align + spans + '>' + html + '</' + tag + '>';
        break;
      }
      case 'image': {
        const src = attrs.attachmentId && attachmentName.test(attrs.name) && imageUrl(attrs.name);
        const alt = escapeHtml(attrs.alt ?? '');
        const size = ['width', 'height'].map(key => dimension(attrs[key]) ? ' ' + key + '="' + Number(attrs[key]) + '"' : '').join('');
        html = src ? '<img src="' + escapeHtml(src) + '" alt="' + alt + '"' + size + '>' : alt;
        break;
      }
      default: throw new Error('正文含有未知节点');
    }
    for (const mark of [...node.marks].reverse()) {
      const tag = { bold: 'strong', italic: 'em', strike: 's', underline: 'u', code: 'code' }[mark.type.name];
      if (tag) html = '<' + tag + '>' + html + '</' + tag + '>';
      if (['textColor', 'highlight'].includes(mark.type.name) && colorPattern.test(mark.attrs.color ?? '')) {
        const style = mark.type.name === 'textColor' ? 'color:' : 'background-color:';
        html = '<span style="' + style + mark.attrs.color + '">' + html + '</span>';
      }
      if (mark.type.name === 'link' && linkUrl(mark.attrs.href)) {
        const title = mark.attrs.title ? ' title="' + escapeHtml(mark.attrs.title) + '"' : '';
        html = '<a href="' + escapeHtml(mark.attrs.href) + '" rel="noopener noreferrer"' + title + '>' + html + '</a>';
      }
    }
    return html;
  };
  return render(root);
}

export function validatePersonalDocument(document, resolveAttachment) {
  const root = checkDocument(document);
  if (root.type !== documentSchema.topNodeType) throw new Error('正文必须是文档');
  const attachments = new Set();
  root.descendants(node => {
    for (const mark of node.marks) {
      if (['textColor', 'highlight'].includes(mark.type.name) &&
          (typeof mark.attrs.color !== 'string' || !colorPattern.test(mark.attrs.color))) {
        throw new Error('正文颜色无效');
      }
      if (mark.type.name === 'link' &&
          !linkUrl(mark.attrs.href)) throw new Error('正文链接无效');
    }
    if (node.type.name !== 'image') return;
    const { attachmentId, name, src, width, height } = node.attrs;
    for (const size of [width, height]) {
      if (size !== null && !dimension(size)) throw new Error('图片尺寸无效');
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
