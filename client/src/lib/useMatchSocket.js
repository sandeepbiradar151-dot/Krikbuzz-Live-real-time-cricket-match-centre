import { useEffect, useReducer, useRef, useState } from 'react';
import { applyMessage, initialFeed } from './feed.js';

// Live feed for one match. Reconnects with exponential backoff and resumes from the last ball seq.
export function useMatchSocket(matchId, onEvent) {
  const [feed, dispatch] = useReducer(applyMessage, initialFeed);
  const [status, setStatus] = useState('reconnecting'); // 'live' | 'reconnecting' | 'offline'
  const lastSeqRef = useRef(0);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    let ws = null, timer = null, closing = false, tries = 0;
    const connect = () => {
      const apiBase = (import.meta.env.VITE_API_URL || '').replace(/\/$/, '');
      const wsBase = apiBase
        ? apiBase.replace(/^http/, 'ws')
        : `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`;
      ws = new WebSocket(`${wsBase}/ws?matchId=${encodeURIComponent(matchId)}&since=${lastSeqRef.current}`);
      ws.onopen = () => { tries = 0; setStatus('live'); };
      ws.onmessage = e => {
        const msg = JSON.parse(e.data);
        if (msg.type === 'ball') lastSeqRef.current = Math.max(lastSeqRef.current, msg.seq);
        dispatch(msg);
        onEventRef.current?.(msg);
      };
      ws.onclose = e => {
        if (closing) return;
        if (e.code === 4404) { setStatus('offline'); return; } // unknown match: stop retrying
        setStatus(navigator.onLine ? 'reconnecting' : 'offline');
        timer = setTimeout(connect, Math.min(10_000, 500 * 2 ** tries++));
      };
    };
    connect();
    return () => { closing = true; clearTimeout(timer); ws?.close(); };
  }, [matchId]);

  return { feed, status, lastSeq: feed.lastSeq };
}