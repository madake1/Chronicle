export function call(operation, value = {}) {
  const response = JSON.parse(Chronicle.request(operation, JSON.stringify(value)));
  if (!response.ok) throw new Error(response.error);
  return response.value;
}

export function journalTagInput(id, method, input) {
  if (method === 'POST') return { ...input, action: 'create', id: null, deleted: false };
  if (!id || !['PUT', 'DELETE'].includes(method)) throw new Error('手记标签操作无效');
  return { ...input, action: method === 'DELETE' ? 'delete' : 'update', id, deleted: method === 'DELETE' };
}
