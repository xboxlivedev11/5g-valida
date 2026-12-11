// Where the 5G Valida server is. On GitHub Pages the pages talk to the server through the tunnel;
// when the server itself serves these pages (intranet / local), it's the same origin.
window.APP_CONFIG = {
  TUNNEL_URL: 'https://immune-early-albacore.ngrok-free.app',
  get API_BASE() { return /github\.io$/.test(location.hostname) ? this.TUNNEL_URL : ''; },
};
// Every call to our server goes through here (adds the header that skips ngrok's browser warning page).
window.apiFetch = (path, opts = {}) =>
  fetch(APP_CONFIG.API_BASE + path, { cache: 'no-store', ...opts, headers: { 'ngrok-skip-browser-warning': '1', ...(opts.headers || {}) } });
