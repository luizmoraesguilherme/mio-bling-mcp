// Desativa o "app" (service worker do plugin SuperPWA) do site antigo em WordPress.
// Navegadores que visitaram o site antigo continuam pedindo este arquivo. Ao recebê-lo, o service worker
// antigo é substituído por este, que apaga o cache, se desregistra e recarrega as abas na loja nova.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (evento) => {
  evento.waitUntil((async () => {
    try { const chaves = await caches.keys(); await Promise.all(chaves.map((k) => caches.delete(k))); } catch (e) { /* sem cache */ }
    await self.registration.unregister();
    const abas = await self.clients.matchAll({ type: 'window' });
    for (const aba of abas) { try { aba.navigate(aba.url); } catch (e) { /* aba fechada */ } }
  })());
});
