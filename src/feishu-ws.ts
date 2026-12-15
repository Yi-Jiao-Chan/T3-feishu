import type { EventDispatcher, WSClient } from '@larksuiteoapi/node-sdk';

export type Diagnostic = (event: string, detail?: Record<string, unknown>) => void;
interface Frame {
  headers: { key: string; value: string }[];
  payload: Uint8Array;
  [key: string]: unknown;
}
interface SocketInternals {
  handleEventData(frame: Frame): Promise<void>;
  dataCache: { mergeData(input: {
    message_id: string; sum: number; seq: number; trace_id: string; data: Uint8Array;
  }): unknown };
  eventDispatcher?: EventDispatcher;
  sendMessage(frame: Frame): void;
}

// SDK 1.77.0 drops type=card before dispatch. Keep its connection, fragment cache,
// event routing and frame encoder; add only the missing card branch. This narrow
// adapter uses private SDK members, so the dependency is pinned and tested below
// the dispatcher boundary. Fail at startup if an upgrade changes those members.
export function enableCardFrames(socket: WSClient, diagnostic: Diagnostic = () => {}): WSClient {
  const internal = socket as unknown as SocketInternals;
  if (typeof internal.handleEventData !== 'function' || typeof internal.dataCache?.mergeData !== 'function' ||
      typeof internal.sendMessage !== 'function') throw new Error('Unsupported Feishu WebSocket SDK');
  const original = internal.handleEventData.bind(socket);
  internal.handleEventData = async frame => {
    const rawHeaders = Array.isArray(frame.headers) ? frame.headers : [];
    const headers = Object.fromEntries(rawHeaders.map(header => [header.key, header.value]));
    if (headers.type !== 'card') {
      if (headers.type === 'event') diagnostic('feishu.event_frame');
      return original(frame);
    }
    const started = Date.now();
    const response: { code: number; data?: string } = { code: 200 };
    try {
      const sum = Number(headers.sum);
      const seq = Number(headers.seq);
      if (!Number.isInteger(sum) || sum < 1 || sum > 1024 || !Number.isInteger(seq) || seq < 0 || seq >= sum) {
        throw new Error('Invalid card fragment metadata');
      }
      const payload = internal.dataCache.mergeData({
        message_id: headers.message_id ?? '', sum, seq,
        trace_id: headers.trace_id ?? '', data: frame.payload,
      });
      if (!payload) return; // ACK only the assembled callback, after durable intake.
      diagnostic('feishu.card_frame');
      if (!internal.eventDispatcher) throw new Error('Feishu dispatcher is unavailable');
      const result = await internal.eventDispatcher.invoke(payload, { needCheck: false });
      if (result) response.data = Buffer.from(JSON.stringify(result)).toString('base64');
    } catch {
      response.code = 500;
      diagnostic('feishu.card_frame_failed'); // Never log raw payloads, SDK errors or tokens.
    }
    internal.sendMessage({ ...frame,
      headers: [...frame.headers, { key: 'biz_rt', value: String(Date.now() - started) }],
      payload: new TextEncoder().encode(JSON.stringify(response)),
    });
  };
  return socket;
}
