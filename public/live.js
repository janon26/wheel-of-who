// A reconnecting WebSocket for the pages that follow an event live.
//
// It sends a ping as soon as it connects (the server treats the first message
// as proof of a live client, and the pongs give the page its clock offset),
// keeps pinging, asks for a fresh snapshot now and then, reconnects with
// backoff, resumes at once when the tab wakes or the network returns, and
// works out when the link itself has been replaced so it can stop and say so.

import { backoffDelay } from './join-logic.js';

const PING_EVERY_MS = 10_000;
const RESYNC_EVERY_MS = 30_000;
const SILENT_LIMIT_MS = 75_000; // no snapshot for this long: assume the socket is dead
const OFFLINE_NOTICE_MS = 3000; // only say "reconnecting" if it lasts

/**
 * @param {object} o
 * @param {string} o.eventId
 * @param {'host'|'screen'|'phone'} o.role
 * @param {(msg: object) => void} o.onMessage  every parsed message, including pongs
 * @param {(state: {connected: boolean}) => void} [o.onStatus]  connected, or disconnected for longer than a moment
 * @param {() => Promise<boolean>} [o.isDead]  resolves true when the link is permanently invalid
 * @param {() => void} [o.onDead]
 */
export function createLiveLink({ eventId, role, onMessage, onStatus = () => {}, isDead = async () => false, onDead = () => {} }) {
  let socket = null;
  let attempt = 0;
  let stopped = false;
  let lastSnapshotAt = 0;
  let reconnectTimer = null;
  let offlineTimer = null;
  let pingTimer = null;
  let resyncTimer = null;

  const open = () => socket?.readyState === 1;
  const send = (o) => open() && socket.send(JSON.stringify(o));
  const ping = () => send({ t: 'ping', c: Date.now() });

  function connected(ok) {
    clearTimeout(offlineTimer);
    if (ok) onStatus({ connected: true });
    else offlineTimer = setTimeout(() => onStatus({ connected: false }), OFFLINE_NOTICE_MS);
  }

  function connect() {
    if (stopped || (socket && socket.readyState <= 1)) return;
    clearTimeout(reconnectTimer);
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${scheme}://${location.host}/api/${eventId}/ws?role=${role}`);
    socket = ws;
    ws.addEventListener('open', () => {
      attempt = 0;
      lastSnapshotAt = Date.now();
      connected(true);
      ping();
      setTimeout(ping, 300);
      setTimeout(ping, 800);
    });
    ws.addEventListener('message', (ev) => {
      let m;
      try {
        m = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (m.t === 'snapshot') lastSnapshotAt = Date.now();
      onMessage(m);
    });
    ws.addEventListener('close', async (ev) => {
      if (socket !== ws || stopped) return;
      connected(false);
      if (ev.code === 4001 || attempt >= 2) {
        // A plain request can tell whether the link itself has been replaced.
        if (await isDead()) {
          stopped = true;
          onDead();
          return;
        }
      }
      reconnectTimer = setTimeout(connect, backoffDelay(attempt++, Math.random()));
    });
  }

  function resume() {
    if (stopped) return;
    if (!socket || socket.readyState > 1) {
      clearTimeout(reconnectTimer);
      connect();
    } else {
      send({ t: 'snapshot' }); // resync after the device was asleep
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) resume();
  });
  window.addEventListener('online', resume);

  return {
    start() {
      connect();
      clearInterval(pingTimer);
      clearInterval(resyncTimer);
      pingTimer = setInterval(ping, PING_EVERY_MS);
      resyncTimer = setInterval(() => {
        if (!open()) return;
        // A socket that has gone silent (for example after the links were replaced) answers nothing.
        if (Date.now() - lastSnapshotAt > SILENT_LIMIT_MS) socket.close();
        else send({ t: 'snapshot' });
      }, RESYNC_EVERY_MS);
    },
    send,
    /** Drop the current socket and connect again (after the host replaced the links, the cookie has changed). */
    reconnect() {
      stopped = false;
      attempt = 0;
      const old = socket;
      socket = null;
      try {
        old?.close();
      } catch {
        /* already closed */
      }
      clearTimeout(reconnectTimer);
      connect();
    },
    stop() {
      stopped = true;
      clearInterval(pingTimer);
      clearInterval(resyncTimer);
      socket?.close();
    },
  };
}
