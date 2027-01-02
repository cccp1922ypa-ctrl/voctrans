(() => {
  const PAGE_SOURCE = 'osoka-bjut-page';
  const EXT_SOURCE = 'osoka-bjut-extension';

  function mark() {
    if (document.documentElement) document.documentElement.setAttribute('data-osoka-bjut-extension', '1');
  }
  mark();
  if (!document.documentElement) document.addEventListener('DOMContentLoaded', mark, { once: true });

  function announce() {
    const payload = { source: EXT_SOURCE, event: 'ready' };
    window.postMessage(payload, location.origin);
    try { document.dispatchEvent(new CustomEvent('osoka-bjut-ready', { detail: JSON.stringify(payload) })); } catch (e) {}
  }

  function respond(msg, reply) {
    const payload = Object.assign({ source: EXT_SOURCE, id: msg.id }, reply);
    window.postMessage(payload, location.origin);
    try { document.dispatchEvent(new CustomEvent('osoka-bjut-response', { detail: JSON.stringify(payload) })); } catch (e) {}
  }

  async function handle(msg) {
    if (!msg || msg.source !== PAGE_SOURCE || !msg.id || !msg.action) return;
    if (msg.action === 'ping') {
      respond(msg, {
        ok: true, extension: 'osoka-bjut',
        version: chrome.runtime.getManifest().version, handledBy: 'content'
      });
      return;
    }
    let reply;
    try {
      reply = await chrome.runtime.sendMessage({ type: msg.action, payload: msg.payload || {} });
      if (!reply || typeof reply !== 'object') reply = { ok: false, error: 'no_response', message: '扩展后台没有返回结果。' };
    } catch (err) {
      reply = { ok: false, error: 'extension_unavailable', message: String(err && err.message || err) };
    }
    respond(msg, reply);
  }

  window.addEventListener('message', (event) => { handle(event.data); });
  document.addEventListener('osoka-bjut-request', (event) => {
    let msg = null;
    try { msg = JSON.parse(String(event.detail || '')); } catch (e) {}
    handle(msg);
  });
  document.addEventListener('osoka-bjut-ready', () => {}, { once: true });

  announce();
  setTimeout(announce, 500);
})();
