// API base: local server serves the page itself (same origin); GitHub Pages talks to the ngrok domain.
window.APP_CONFIG = {
  NGROK_URL: 'https://immune-early-albacore.ngrok-free.app',
  get API_BASE() { return /github\.io$/.test(location.hostname) ? this.NGROK_URL : ''; }
};
