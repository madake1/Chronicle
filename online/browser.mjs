const path = '/api/knowledge/00000000-0000-4000-8000-000000000021';
const $ = id => document.getElementById(id);
const status = $('status');
let revision, uploaded, busy;

async function request(suffix, options) {
  const response = await fetch(path + suffix, { ...options, redirect: 'manual', cache: 'no-store', credentials: 'same-origin' });
  if (response.type === 'opaqueredirect' || [401, 403].includes(response.status) ||
      response.ok && !response.headers.get('content-type')?.startsWith('application/json')) {
    throw new Error('登录可能已过期。请保留草稿，另开此页面重新登录');
  }
  if (response.status === 409) throw new Error('服务器版本已更改，草稿仍在。请读取服务器再决定是否重试');
  if (!response.ok) throw new Error('请求失败（' + response.status + '），草稿仍在');
  return response.json();
}

function show(note) {
  revision = note.revision;
  $('current').textContent = note.document.content.flatMap(block => block.content ?? [])
    .filter(node => node.type === 'text').map(node => node.text).join(' ');
  const image = note.document.content.flatMap(block => block.content ?? []).find(node => node.type === 'image');
  $('preview').hidden = !image;
  if (image) $('preview').src = path + '/assets/' + encodeURIComponent(image.attrs.name);
  else $('preview').removeAttribute('src');
}

async function run(action) {
  if (busy) return;
  busy = true;
  $('save').disabled = $('reload').disabled = true;
  try { await action(); }
  catch (error) { status.textContent = error instanceof TypeError ? '网络不可用，草稿仍在' : error.message; }
  finally {
    busy = false;
    $('reload').disabled = false;
    $('save').disabled = !revision;
  }
}

$('reload').onclick = () => run(async () => {
  const start = performance.now();
  show(await request('/document'));
  status.textContent = '已连接。读取用时 ' + Math.round(performance.now() - start) + ' 毫秒';
});
$('photo').onchange = () => { uploaded = undefined; };
$('save').onclick = () => run(async () => {
  const text = $('draft').value.trim();
  const file = $('photo').files[0];
  if (!text && !file) throw new Error('请填写合成文字或选择合成图片');
  if (file && file.size > 8 * 1024 * 1024) throw new Error('图片不能超过 8 MB');
  if (file && uploaded?.file !== file) {
    uploaded = { file, asset: await request('/assets', {
      method: 'POST', headers: { 'Content-Type': file.type }, body: file,
    }) };
  }
  const nodes = text ? [{ type: 'text', text }] : [];
  if (file) {
    const { name, attachmentId } = uploaded.asset;
    nodes.push({ type: 'image', attrs: { name, attachmentId, src: null } });
  }
  const note = await request('/document', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision, document: { type: 'doc', content: [{ type: 'paragraph', content: nodes }] } }) });
  $('draft').value = $('photo').value = '';
  uploaded = undefined;
  show(note);
  status.textContent = '已保存到同一份合成 SQLite 库';
});
$('reload').click();
