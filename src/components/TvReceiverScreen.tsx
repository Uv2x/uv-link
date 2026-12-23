import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Volume2, Pencil, Check, X } from 'lucide-react';
import type { ServerMessage } from '../shared/protocol';
import { SignalingClient } from '../utils/signalingClient';
import { browserLabel, createTvStatsSampler } from '../utils/rtcStats';
import { createDecodeWatchdog } from '../utils/decodeWatchdog';
import { addOrQueueIceCandidate, flushQueuedIceCandidates, tuneReceiverForLowLatency, withStereoOpus } from '../utils/peer';

const TV_ID_KEY = 'uvlink.tvId';
const TV_NAME_KEY = 'uvlink.tvName';
const HUD_HIDE_MS = 4000;
/** A waiting TV dims after this long, and its text keeps moving a little, so nothing burns in. */
const REST_AFTER_MS = 3 * 60_000;
const DRIFT_EVERY_MS = 60_000;
const DRIFT = [[0, 0], [6, -5], [-6, -5], [-6, 5], [6, 5]] as const;

function readStorage(getStorage: () => Storage, key: string): string | null {
  try {
    return getStorage().getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(getStorage: () => Storage, key: string, value: string): void {
  try {
    getStorage().setItem(key, value);
  } catch {
    // Private mode / blocked storage: the name just won't be remembered.
  }
}

export function describeDevice(userAgent: string = navigator.userAgent): string {
  if (/Android TV|GoogleTV|AFT\w|BRAVIA|SHIELD|SmartTV|SMART-TV|Tizen|Web0S|webOS|HbbTV|CrKey/i.test(userAgent)) return 'Smart TV';
  if (/iPhone|iPad|iPod/i.test(userAgent)) return 'iPhone / iPad';
  if (/Android/i.test(userAgent)) return 'Android';
  if (/Windows/i.test(userAgent)) return 'Windows PC';
  if (/Macintosh|Mac OS X/i.test(userAgent)) return 'Mac';
  if (/CrOS/i.test(userAgent)) return 'Chromebook';
  if (/Linux/i.test(userAgent)) return 'Linux';
  return 'Browser';
}

/**
 * Survives reloads, so the PC keeps this TV selected and can resume its cast. In a browser it's per
 * tab (two tabs are two TVs); the TV app has a single page, so there it survives restarts too.
 */
function getOrCreateTvId(inTvApp: boolean): string {
  const storage = () => (inTvApp ? localStorage : sessionStorage);
  const existing = readStorage(storage, TV_ID_KEY);
  if (existing) return existing;
  // Whoever knows a TV's id can take its place, so it must not be guessable.
  const id = `tv-${Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')}`;
  writeStorage(storage, TV_ID_KEY, id);
  return id;
}

interface TvSession {
  pc: RTCPeerConnection;
  senderId: string;
  pendingIce: RTCIceCandidateInit[];
  statsTimer: number | null;
  /** All received tracks. Audio may arrive in its own stream (lip sync off), so they're merged here for playback. */
  media: MediaStream;
  playbackStarted: boolean;
}

type TvPhase = 'waiting' | 'connecting' | 'playing';

interface TvReceiverScreenProps {
  /** Back to the PC's cast page; null on devices that can only be a TV. */
  onExit: (() => void) | null;
}

export const TvReceiverScreen: React.FC<TvReceiverScreenProps> = ({ onExit }) => {
  // The Android TV app opens /?mode=tv&app=android&device=Android%20TV&name=<TV model>.
  const [query] = useState(() => new URLSearchParams(window.location.search));
  const inTvApp = query.get('app') === 'android';
  const [tvId] = useState(() => getOrCreateTvId(inTvApp));
  const [device] = useState(() => query.get('device')?.slice(0, 40) || describeDevice());
  // The Android TV app passes its display's highest refresh rate (e.g. hz=120); browsers can't tell.
  const [maxFps] = useState(() => {
    const hz = Number(query.get('hz'));
    return Number.isFinite(hz) && hz >= 24 && hz <= 240 ? Math.round(hz) : undefined;
  });
  const [name, setName] = useState(
    () =>
      readStorage(() => localStorage, TV_NAME_KEY) ||
      query.get('name')?.trim().slice(0, 60) ||
      `${device} · ${tvId.slice(-4).toUpperCase()}`
  );
  const [serverConnected, setServerConnected] = useState(false);
  const [phase, setPhase] = useState<TvPhase>('waiting');
  const [notice, setNotice] = useState('');
  const [needsSoundPress, setNeedsSoundPress] = useState(false);
  const [hudVisible, setHudVisible] = useState(true);
  /** Bumped by any key press, click or mouse move, to wake a dimmed screen. */
  const [activity, setActivity] = useState(0);
  const [resting, setResting] = useState(false);
  const [drift, setDrift] = useState(0);
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState(name);
  const [liveInfo, setLiveInfo] = useState<{ fps: number | null; width: number | null; height: number | null } | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const clientRef = useRef<SignalingClient | null>(null);
  const sessionRef = useRef<TvSession | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const nameRef = useRef(name);

  useEffect(() => {
    nameRef.current = name;
  }, [name]);

  const teardown = useCallback(() => {
    const session = sessionRef.current;
    sessionRef.current = null;
    if (!session) return;
    if (session.statsTimer !== null) window.clearInterval(session.statsTimer);
    session.pc.ontrack = null;
    session.pc.onicecandidate = null;
    session.pc.onconnectionstatechange = null;
    session.pc.close();
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);

  const endSession = useCallback(
    (message: string) => {
      teardown();
      setPhase('waiting');
      setNeedsSoundPress(false);
      setLiveInfo(null);
      setNotice(message);
    },
    [teardown]
  );

  const startPlayback = useCallback((stream: MediaStream) => {
    const video = videoRef.current;
    if (!video) return;
    video.srcObject = stream;
    video.muted = false;
    video
      .play()
      .then(() => setNeedsSoundPress(false))
      .catch(() => {
        // Browsers only allow sound after the viewer interacts with the page:
        // start muted now and ask for one button press.
        video.muted = true;
        setNeedsSoundPress(stream.getAudioTracks().length > 0);
        video.play().catch(() => {});
      });
  }, []);

  const acceptOffer = useCallback(
    async (senderId: string, sdp: string) => {
      const client = clientRef.current;
      if (!client) return;
      teardown();
      setNotice('');
      setPhase('connecting');

      const pc = new RTCPeerConnection({ iceServers: [] });
      const session: TvSession = {
        pc,
        senderId,
        pendingIce: [],
        statsTimer: null,
        media: new MediaStream(),
        playbackStarted: false
      };
      sessionRef.current = session;

      pc.ontrack = (event) => {
        tuneReceiverForLowLatency(event.receiver);
        session.media.addTrack(event.track);
        if (session.playbackStarted) return;
        session.playbackStarted = true;
        startPlayback(session.media);
      };
      pc.onicecandidate = (event) => {
        if (event.candidate) {
          client.send({ type: 'webrtc:ice', to: senderId, candidate: event.candidate.toJSON() });
        }
      };
      pc.onconnectionstatechange = () => {
        if (sessionRef.current !== session) return;
        if (pc.connectionState === 'connected') setPhase('playing');
        else if (pc.connectionState === 'failed') endSession('Lost the connection to the PC.');
      };

      try {
        await pc.setRemoteDescription({ type: 'offer', sdp });
        await flushQueuedIceCandidates(pc, session.pendingIce);
        const answer = await pc.createAnswer();
        let answerSdp = withStereoOpus(answer.sdp ?? '');
        try {
          await pc.setLocalDescription({ type: 'answer', sdp: answerSdp });
        } catch {
          // A browser that doesn't accept the change: mono sound is better than no cast.
          answerSdp = answer.sdp ?? '';
          await pc.setLocalDescription(answer);
        }
        if (sessionRef.current !== session) return;
        client.send({ type: 'webrtc:answer', to: senderId, sdp: answerSdp });
      } catch (err) {
        if (sessionRef.current === session) {
          endSession(`Could not start the stream: ${err instanceof Error ? err.message : String(err)}`);
        }
        return;
      }

      const sample = createTvStatsSampler(browserLabel(navigator.userAgent));
      // Frames arriving but none decoded = this TV can't decode the codec (common with broken
      // hardware H.264 decoders on Android TVs). Tell the PC once; it reconnects with another codec.
      const decodeStalled = createDecodeWatchdog();
      // Testing aids: /?mode=tv&debugStall=H264 pretends H.264 can't be decoded here;
      // &debugFreeze=VP8 pretends the VP8 picture stops updating on screen.
      const debugParams = new URLSearchParams(window.location.search);
      const debugStall = debugParams.get('debugStall')?.toUpperCase() ?? null;
      const debugFreeze = debugParams.get('debugFreeze')?.toUpperCase() ?? null;
      const debugSlow = debugParams.get('debugSlow')?.toUpperCase() ?? null;
      const startedAt = Date.now();
      let stallReported = false;
      let currentCodec: string | null = null;

      // What the viewer actually sees: frames the <video> element puts on screen. Some TVs decode
      // frames (so the counters above look fine) but never show them, and the picture freezes.
      const pictureStalled = createDecodeWatchdog();
      type FrameCallbackVideo = HTMLVideoElement & { requestVideoFrameCallback?: (callback: () => void) => number };
      const video = videoRef.current as FrameCallbackVideo | null;
      let shownFrames: number | null = null;
      if (video && typeof video.requestVideoFrameCallback === 'function') {
        shownFrames = 0;
        const onFrameShown = () => {
          if (sessionRef.current !== session) return;
          const frozenForTest = debugFreeze !== null && currentCodec?.toUpperCase() === debugFreeze && Date.now() - startedAt > 3000;
          if (!frozenForTest) shownFrames = (shownFrames ?? 0) + 1;
          video.requestVideoFrameCallback!(onFrameShown);
        };
        video.requestVideoFrameCallback(onFrameShown);
      }
      session.statsTimer = window.setInterval(async () => {
        if (sessionRef.current !== session) return;
        try {
          const report = await pc.getStats();
          const measured = sample(report);
          // Testing aid: &debugSlow=VP8 reports 60 ms per frame and a 3 s backlog for VP8.
          const stats =
            debugSlow !== null && measured.codec?.toUpperCase() === debugSlow
              ? { ...measured, decodeMs: 60, jitterBufferMs: 3000 }
              : measured;
          setLiveInfo({ fps: stats.fps, width: stats.width, height: stats.height });
          client.send({ type: 'tv:stats', to: senderId, stats });
          // The TV app switches the display to 120 Hz while a high frame rate arrives.
          try {
            (window as unknown as { UvLinkTV?: { castFps?: (fps: number) => void } }).UvLinkTV?.castFps?.(stats.fps ?? 0);
          } catch {
            // Older TV app without this bridge method.
          }

          let bytesReceived: number | null = null;
          report.forEach((s) => {
            if (s.type === 'inbound-rtp' && s.kind === 'video' && typeof s.bytesReceived === 'number') {
              bytesReceived = s.bytesReceived;
            }
          });
          currentCodec = stats.codec;
          const now = Date.now();
          const notDecoding = decodeStalled({
            timestampMs: now,
            framesReceived: stats.framesReceived,
            framesDecoded: stats.framesDecoded,
            bytesReceived
          });
          // Only judge the picture while it's supposed to be playing and visible, and once a frame
          // has been shown (so a page that never paints, e.g. a hidden window, can't trigger a switch).
          const watchingPicture =
            shownFrames !== null && shownFrames > 0 && !!video && !video.paused && document.visibilityState === 'visible';
          const notShowing =
            watchingPicture &&
            pictureStalled({ timestampMs: now, framesReceived: stats.framesReceived, framesDecoded: shownFrames, bytesReceived });
          const simulated = debugStall !== null && stats.codec?.toUpperCase() === debugStall && now - startedAt > 3000;
          if (!stallReported && (notDecoding || notShowing || simulated)) {
            stallReported = true;
            setNotice(`The picture froze with ${stats.codec ?? 'this video format'}. Switching to another format…`);
            client.send({ type: 'tv:decode-stalled', to: senderId, codec: stats.codec, stats });
          }
        } catch {
          // The connection closed between ticks; teardown clears this timer.
        }
      }, 1000);
    },
    [teardown, endSession, startPlayback]
  );

  useEffect(() => {
    const client = new SignalingClient(() => ({
      type: 'hello',
      role: 'tv',
      tvId,
      name: nameRef.current,
      device,
      maxFps,
      castFrom: sessionRef.current?.senderId ?? null
    }));
    clientRef.current = client;

    const offStatus = client.onStatus(setServerConnected);
    const offMessages = client.subscribe((msg: ServerMessage) => {
      const session = sessionRef.current;
      if (msg.type === 'webrtc:offer') {
        void acceptOffer(msg.from, msg.sdp);
      } else if (msg.type === 'webrtc:ice') {
        if (session && session.senderId === msg.from) {
          void addOrQueueIceCandidate(session.pc, session.pendingIce, msg.candidate);
        }
      } else if (msg.type === 'webrtc:stop') {
        if (session && session.senderId === msg.from) endSession('The PC stopped casting.');
      }
    });
    client.connect();

    return () => {
      offMessages();
      offStatus();
      teardown();
      client.close();
      clientRef.current = null;
    };
  }, [tvId, device, maxFps, acceptOffer, endSession, teardown]);

  // Show the HUD on any activity; hide it again while video is playing.
  const pokeHud = useCallback(() => {
    setHudVisible(true);
    setActivity((n) => n + 1);
    if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => setHudVisible(false), HUD_HIDE_MS);
  }, []);

  useEffect(() => {
    if (phase === 'playing') pokeHud();
    else setHudVisible(true);
  }, [phase, pokeHud]);

  useEffect(() => {
    setResting(false);
    if (phase !== 'waiting') return;
    const rest = window.setTimeout(() => setResting(true), REST_AFTER_MS);
    return () => window.clearTimeout(rest);
  }, [phase, activity]);

  useEffect(() => {
    if (phase !== 'waiting') return;
    const move = window.setInterval(() => setDrift((n) => (n + 1) % DRIFT.length), DRIFT_EVERY_MS);
    return () => window.clearInterval(move);
  }, [phase]);

  // The Android TV app can show an iPhone (AirPlay) next to the cast; tell it when a cast is on screen.
  useEffect(() => {
    const bridge = (window as unknown as { UvLinkTV?: { castState?: (state: string) => void } }).UvLinkTV;
    try {
      bridge?.castState?.(phase);
    } catch {
      // Older TV app without the bridge.
    }
  }, [phase]);

  useEffect(
    () => () => {
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    },
    []
  );

  /** A click or remote-control OK press: turn sound on and go fullscreen. */
  const handleViewerGesture = useCallback(() => {
    pokeHud();
    const video = videoRef.current;
    if (video && needsSoundPress) {
      video.muted = false;
      video
        .play()
        .then(() => setNeedsSoundPress(false))
        .catch(() => {
          video.muted = true;
        });
    }
    if (phase === 'playing' && !document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    }
  }, [needsSoundPress, phase, pokeHud]);

  useEffect(() => {
    if (editingName) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Enter' || event.key === ' ' || event.key === 'MediaPlayPause') {
        handleViewerGesture();
      } else {
        pokeHud();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editingName, handleViewerGesture, pokeHud]);

  const saveName = () => {
    const next = draftName.trim().replace(/\s+/g, ' ').slice(0, 60);
    if (next) {
      setName(next);
      writeStorage(() => localStorage, TV_NAME_KEY, next);
      clientRef.current?.send({ type: 'tv:rename', name: next });
    }
    setEditingName(false);
  };

  const exit = () => {
    clientRef.current?.send({ type: 'tv:bye' });
    teardown();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    onExit?.();
  };

  const showHud = hudVisible || phase !== 'playing';
  const [driftX, driftY] = DRIFT[drift];

  return (
    <div
      className={`fixed inset-0 bg-black text-fg overflow-hidden select-none ${showHud ? '' : 'cursor-none'}`}
      onMouseMove={pokeHud}
      onClick={handleViewerGesture}
      data-testid="tv-receiver-screen"
    >
      <video
        ref={videoRef}
        playsInline
        data-testid="tv-receiver-video"
        className={`absolute inset-0 w-full h-full object-contain bg-black ${phase === 'playing' ? '' : 'invisible'}`}
      />

      {/* While playing: the TV's name and what it shows, for a few seconds after any key */}
      {phase === 'playing' && (
        <div
          className={`absolute inset-x-0 top-0 flex items-center gap-4 px-[4vw] pt-[4vh] pb-12 bg-gradient-to-b from-black/85 to-transparent transition-opacity duration-300 ${
            showHud ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
        >
          <span className="w-2.5 h-2.5 rounded-full bg-live shrink-0" />
          <span className="text-xl font-semibold font-display truncate">{name}</span>
          {liveInfo?.width && (
            <span className="text-base text-muted tabular-nums whitespace-nowrap" data-testid="tv-live-info">
              {liveInfo.width}×{liveInfo.height}, {liveInfo.fps ?? '–'} fps
            </span>
          )}
        </div>
      )}

      {onExit && showHud && (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            exit();
          }}
          className="absolute right-[4vw] top-[4vh] z-10 rounded-lg bg-raised hover:bg-line px-4 py-2 text-sm font-semibold"
        >
          Exit TV mode
        </button>
      )}

      {/* Waiting for a cast. Sized to read from the sofa. */}
      {phase !== 'playing' && (
        <div
          className={`absolute inset-0 flex flex-col justify-end px-[8vw] pb-[12vh] transition-opacity duration-1000 ${resting ? 'opacity-30' : ''}`}
          style={{ transform: `translate(${driftX}px, ${driftY}px)` }}
        >
          <p
            className={`flex items-center gap-3 text-[clamp(1.125rem,2.2vw,2.25rem)] ${serverConnected ? 'text-fg' : 'text-warn'}`}
            data-testid="tv-phase"
          >
            <span
              className={`w-[0.6em] h-[0.6em] rounded-full shrink-0 ${
                !serverConnected ? 'bg-warn' : phase === 'connecting' ? 'bg-accent' : 'bg-live'
              }`}
            />
            {!serverConnected ? 'Looking for the PC…' : phase === 'connecting' ? 'A PC is connecting…' : 'Ready to cast'}
          </p>

          {editingName ? (
            <form
              className="flex items-center gap-3 my-[2vh]"
              onClick={(event) => event.stopPropagation()}
              onSubmit={(event) => {
                event.preventDefault();
                saveName();
              }}
            >
              <input
                aria-label="TV name"
                autoFocus
                value={draftName}
                maxLength={60}
                onChange={(event) => setDraftName(event.target.value)}
                className="bg-surface border border-line rounded-xl px-5 py-3 text-3xl font-semibold w-[min(36rem,70vw)]"
              />
              <button type="submit" aria-label="Save name" className="p-4 rounded-xl bg-accent text-ink">
                <Check className="w-6 h-6" />
              </button>
              <button
                type="button"
                aria-label="Cancel renaming"
                onClick={() => setEditingName(false)}
                className="p-4 rounded-xl bg-raised hover:bg-line"
              >
                <X className="w-6 h-6" />
              </button>
            </form>
          ) : (
            <div className="flex items-center gap-[1.5vw] my-[1.5vh]">
              <h1 className="text-[clamp(2.5rem,7vw,7.5rem)] leading-[1.08] font-bold min-w-0 break-words">{name}</h1>
              <button
                type="button"
                aria-label="Rename this TV"
                onClick={(event) => {
                  event.stopPropagation();
                  setDraftName(name);
                  setEditingName(true);
                }}
                className="p-3 rounded-xl text-muted hover:text-fg hover:bg-raised shrink-0"
              >
                <Pencil className="w-[clamp(1.25rem,2vw,2rem)] h-[clamp(1.25rem,2vw,2rem)]" />
              </button>
            </div>
          )}

          <p className={`text-[clamp(1.125rem,2.2vw,2.25rem)] max-w-[34em] ${notice ? 'text-warn' : 'text-muted'}`}>
            {notice || 'On your PC, open Uv Link and choose this TV.'}
          </p>
        </div>
      )}

      {/* Status while playing, e.g. "switching to another format" */}
      {phase === 'playing' && notice && (
        <div className="absolute inset-x-0 top-[14vh] flex justify-center pointer-events-none">
          <p className="px-6 py-3 rounded-xl bg-black/85 text-lg text-warn" data-testid="tv-notice">
            {notice}
          </p>
        </div>
      )}

      {/* Sound prompt (browsers block autoplay with sound until the viewer interacts) */}
      {phase === 'playing' && needsSoundPress && (
        <div className="absolute inset-x-0 bottom-[8vh] flex justify-center pointer-events-none">
          <p className="px-6 py-3 rounded-xl bg-black/85 text-lg flex items-center gap-3">
            <Volume2 className="w-6 h-6 text-accent" />
            Press OK or click to turn on sound
          </p>
        </div>
      )}
    </div>
  );
};
