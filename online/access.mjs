import { createPublicKey, verify } from 'node:crypto';

export function accessVerifier({ team, audience, emails }, fetchKeys = fetch) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(team ?? '') ||
      !/^[a-f0-9]{32,128}$/.test(audience ?? '') || !emails?.length ||
      emails.some(email => !/^[^\s@*,]+@[^\s@*,]+\.[^\s@*,]+$/.test(email))) {
    throw new Error('请配置 Access 团队、应用 AUD 和明确的邮箱白名单');
  }
  const issuer = 'https://' + team + '.cloudflareaccess.com';
  const allowed = new Set(emails.map(email => email.toLowerCase()));
  let keys = new Map(), refreshed = 0, pending;
  async function refresh() {
    const response = await fetchKeys(issuer + '/cdn-cgi/access/certs', {
      redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('Access signing keys unavailable');
    const { keys: list } = await response.json();
    keys = new Map(list.filter(key => key.kty === 'RSA' && typeof key.kid === 'string')
      .map(key => [key.kid, createPublicKey({ key, format: 'jwk' })]));
  }
  return async token => {
    if (typeof token !== 'string' || token.length > 8192 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return false;
    try {
      const [header, payload, signature] = token.split('.');
      const { alg, kid } = JSON.parse(Buffer.from(header, 'base64url'));
      if (alg !== 'RS256' || typeof kid !== 'string') return false;
      const claims = JSON.parse(Buffer.from(payload, 'base64url'));
      const now = Date.now() / 1000;
      if (claims.iss !== issuer || !Array.isArray(claims.aud) || !claims.aud.includes(audience) ||
          !Number.isFinite(claims.exp) || claims.exp <= now ||
          (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now)) ||
          claims.type !== 'app' || typeof claims.email !== 'string' ||
          !allowed.has(claims.email.toLowerCase())) return false;
      const age = Date.now() - refreshed;
      if (age >= 300_000 || (!keys.has(kid) && age >= 30_000)) {
        if (!pending) pending = refresh().catch(error => { keys.clear(); throw error; })
          .finally(() => { refreshed = Date.now(); pending = undefined; });
        await pending;
      } else if (pending) await pending;
      return keys.has(kid) && verify('RSA-SHA256', Buffer.from(header + '.' + payload), keys.get(kid),
        Buffer.from(signature, 'base64url'));
    } catch { return false; }
  };
}
