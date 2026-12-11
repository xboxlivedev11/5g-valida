// Timer worker. Main-thread timers in a hidden tab are throttled hard by the browser (down to once a minute);
// timers inside a dedicated worker keep running, so the collector schedules everything from here.
const t = {};
onmessage = e => {
  const { id, ms, clear } = e.data;
  if (clear != null) { clearInterval(t[clear]); delete t[clear]; return; }
  t[id] = setInterval(() => postMessage(id), ms);
};
