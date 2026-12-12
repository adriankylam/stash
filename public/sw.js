// Offline: the shared engine caches the app shell only (never /api/, so money data is
// never stored by the service worker). Without a connection the page says so.
self.MINI_SW = { name: 'stash', version: 'v1', pages: ['/'], files: ['/manifest.webmanifest'] };
importScripts('/shared/mini-sw.1.0.0.js');
