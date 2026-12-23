import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, ChevronRight, Loader2, MonitorUp, Square, Tv } from 'lucide-react';
import { QUALITY_PRESETS, effectiveFps, type CastSettings } from '../utils/castSettings';
import { openAppAudioTrack, type AppAudioTrack } from '../utils/appAudio';
import { CapturePicker } from './CapturePicker';
import { ConnectGuide } from './ConnectGuide';
import { ConnectionLog } from './ConnectionLog';
import { LiveStatus, TechnicalDetails, type LiveStreamStats } from './LiveStatus';
import { TvList } from './TvList';
import { Switch, plainButton, primaryButton } from './ui';
import { rememberLastTv } from '../utils/lastTv';
import type { CaptureChoice, CaptureSource } from '../shared/protocol';
import type { LiveReceiver, PacketLogItem, TvStatsReport } from '../shared/protocol';
import type { SignalingClient } from '../utils/signalingClient';
import { createSenderStatsSampler, estimateGlassToGlassMs } from '../utils/rtcStats';
import {
  createDecodeLoadController,
  fitScale,
  type DecodeLoadDecision,
  type DecodeLoadSample
} from '../utils/decodeLoad';
import {
  addOrQueueIceCandidate,
  codecTryOrder,
  flushQueuedIceCandidates,
  planCodecs,
  preferVideoCodec,
  type VideoCodecName
} from '../utils/peer';

type CastSource = 'screen' | 'pattern';
type CastPhase = 'idle' | 'capturing' | 'connecting' | 'live';

/** Give up if the TV hasn't connected within this time. */
const CONNECT_TIMEOUT_MS = 15000;
/** A cast that was live keeps trying to reconnect for this long after losing the TV. */
const RECONNECT_WINDOW_MS = 60_000;
const RECONNECT_RETRY_MS = 1500;
/** When the TV is this far behind, reconnect (dropping its queue) instead of only shrinking. */
const BACKLOG_RESTART_MS = 1000;

interface AudioMeter {
  left: AnalyserNode;
  right: AnalyserNode;
  buffer: Float32Array<ArrayBuffer>;
}

interface CastSession {
  pc: RTCPeerConnection;
  receiverId: string;
  receiverName: string;
  stream: MediaStream;
  videoSender: RTCRtpSender;
  pendingIce: RTCIceCandidateInit[];
  timers: number[];
  /** Its connection was closed to be replaced by a new one: ignore anything still arriving for it. */
  closed: boolean;
  /** The video codec offered first (the one the TV is expected to use). */
  codec: VideoCodecName;
  /** Highest frame rate the TV can show. */
  tvMaxFps: number;
  /** Capture size, e.g. 3440x1440 for an ultrawide screen. */
  sourceWidth: number;
  sourceHeight: number;
  /** scaleResolutionDownBy that fits the capture into the TV's 1920x1080 picture. */
  fit: number;
  /** Frame rate asked for in the settings, within what the TV shows. */
  targetFps: number;
  /** Extra downscale and frame-rate cap while the TV can't decode fast enough. */
  extraScale: number;
  fpsCap: number;
  decodeLoad: (sample: DecodeLoadSample) => DecodeLoadDecision;
  /** The TV report the decode-load controller saw last (reports arrive once a second). */
  lastTvStats: TvStatsReport | null;
}

/** The running screen (or test pattern) capture; it outlives reconnects to the TV. */
interface Capture {
  stream: MediaStream;
  audioCtx: AudioContext | null;
  /** "This app only" sound. */
  appAudio: AppAudioTrack | null;
}

/** What a reconnect needs to start a new peer connection for the same capture. */
interface PeerTarget {
  receiverId: string;
  receiverName: string;
  tvMaxFps: number;
  stream: MediaStream;
  codec: VideoCodecName;
  /** Codecs this TV couldn't decode; left out of the offer. */
  failures: string[];
  /** Size / frame-rate limits to keep when reconnecting with the same codec. */
  load?: Pick<CastSession, 'extraScale' | 'fpsCap' | 'targetFps' | 'decodeLoad'>;
}

// Codecs a TV couldn't decode, remembered per TV name so the next cast starts with one that works.
// v2: failures recorded before 1.1.2 happened at full screen size (e.g. 3440x1440); now that the
// picture is sized for the TV, H.264 may decode in hardware after all, so it gets another try.
const CODEC_FAILURES_KEY = 'uvlink.codecFailures.v2';

function readCodecFailures(tvName: string): string[] {
  try {
    const all = JSON.parse(localStorage.getItem(CODEC_FAILURES_KEY) ?? '{}') as Record<string, unknown>;
    const list = all[tvName];
    return Array.isArray(list) ? list.filter((c): c is string => typeof c === 'string') : [];
  } catch {
    return [];
  }
}

function writeCodecFailures(tvName: string, failures: string[]): void {
  try {
    const all = JSON.parse(localStorage.getItem(CODEC_FAILURES_KEY) ?? '{}') as Record<string, unknown>;
    if (failures.length) all[tvName] = failures;
    else delete all[tvName];
    localStorage.setItem(CODEC_FAILURES_KEY, JSON.stringify(all));
  } catch {
    // Storage blocked: the TV just gets the full codec order again next time.
  }
}

const codecLabel = (codec: string): string =>
  ({ H264: 'H.264', H265: 'H.265', VP8: 'VP8', VP9: 'VP9', AV1: 'AV1' })[codec.toUpperCase()] ?? codec;

const preferredCodec = (p: CastSettings): VideoCodecName => p.codec;

/**
 * The capture's real frame size. getSettings() can report the main monitor's size when another
 * screen is captured (seen in Electron with two monitors), so read it from an actual frame.
 */
async function frameSize(track: MediaStreamTrack): Promise<{ width: number; height: number }> {
  const reported = track.getSettings();
  const video = document.createElement('video');
  video.muted = true;
  video.srcObject = new MediaStream([track]);
  try {
    await video.play().catch(() => {});
    for (let i = 0; i < 30 && !video.videoWidth; i++) await new Promise((r) => setTimeout(r, 50));
    if (video.videoWidth > 0 && video.videoHeight > 0) return { width: video.videoWidth, height: video.videoHeight };
  } finally {
    video.srcObject = null;
  }
  return { width: reported.width ?? 1920, height: reported.height ?? 1080 };
}

/** Changes a running capture's frame rate (Chromium can also raise it again). */
function setCaptureFps(track: MediaStreamTrack, fps: number): void {
  track.applyConstraints({ frameRate: { ideal: fps, max: fps } }).catch(() => {
    // The encoder's own limit still applies.
  });
}

const reconnectingNotice = (session: CastSession) => `Lost the connection to ${session.receiverName}. Reconnecting…`;

/** Tells the viewer when the picture isn't sent at full size or speed, and why. */
function describeSize(session: CastSession, sent: { width: number; height: number; fps: number }): string {
  if (session.extraScale > 1 || session.fpsCap < session.targetFps) {
    return `Sending ${sent.width}x${sent.height} at ${sent.fps} fps so the TV keeps up.`;
  }
  return session.fit > 1
    ? `Sending ${sent.width}x${sent.height} (your ${session.sourceWidth}x${session.sourceHeight} screen, sized for the TV).`
    : '';
}

function createAudioMeter(ctx: AudioContext, track: MediaStreamTrack): AudioMeter {
  const source = ctx.createMediaStreamSource(new MediaStream([track]));
  const splitter = ctx.createChannelSplitter(2);
  const left = ctx.createAnalyser();
  const right = ctx.createAnalyser();
  left.fftSize = 512;
  right.fftSize = 512;
  source.connect(splitter);
  splitter.connect(left, 0);
  splitter.connect(right, 1);
  return { left, right, buffer: new Float32Array(512) };
}

/** RMS level mapped from -60..0 dBFS to 0..100. */
function meterLevel(analyser: AnalyserNode, buffer: Float32Array<ArrayBuffer>): number {
  analyser.getFloatTimeDomainData(buffer);
  let sum = 0;
  for (const v of buffer) sum += v * v;
  const rms = Math.sqrt(sum / buffer.length);
  if (rms <= 0) return 0;
  const db = 20 * Math.log10(rms);
  return Math.max(0, Math.min(100, Math.round(((db + 60) / 60) * 100)));
}

interface LiveMirroringWorkbenchProps {
  params: CastSettings;
  onUpdateParams: (updater: (prev: CastSettings) => CastSettings) => void;
  receivers: LiveReceiver[];
  selectedReceiverId: string;
  onSelectReceiver: (id: string) => void;
  signaling: SignalingClient | null;
  signalingConnected: boolean;
  /** http://<this PC's address>:3000, or null when it has no network. */
  lanUrl: string | null;
  logEntries: PacketLogItem[];
}

export const LiveMirroringWorkbench: React.FC<LiveMirroringWorkbenchProps> = ({
  params,
  onUpdateParams,
  receivers,
  selectedReceiverId,
  onSelectReceiver,
  signaling,
  signalingConnected,
  lanUrl,
  logEntries
}) => {
  const senderCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const sessionRef = useRef<CastSession | null>(null);
  const meterRef = useRef<AudioMeter | null>(null);
  const tvStatsRef = useRef<TvStatsReport | null>(null);
  const signalingRef = useRef<SignalingClient | null>(signaling);

  const [phase, setPhase] = useState<CastPhase>('idle');
  const [activeSource, setActiveSource] = useState<CastSource | null>(null);
  const [castReceiverId, setCastReceiverId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [audioLevels, setAudioLevels] = useState({ left: 0, right: 0 });
  /** Measured on both ends, about once a second while live. */
  const [liveStats, setLiveStats] = useState<LiveStreamStats | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  /** Informational message, e.g. "switched to VP8". */
  const [notice, setNotice] = useState('');
  /** Bumped when remembered codec failures change, to re-read them. */
  const [failuresVersion, setFailuresVersion] = useState(0);
  /** What the encoder is sized to and why, e.g. "Sending 1920x804 to fit the TV". */
  const [sizeNote, setSizeNote] = useState('');

  const paramsRef = useRef(params);
  useEffect(() => {
    paramsRef.current = params;
  }, [params]);
  /** The PC app's screen/window picker, open while non-null. */
  const [pickerSources, setPickerSources] = useState<CaptureSource[] | null>(null);
  const captureRef = useRef<Capture | null>(null);
  /** Bumped by every start and stop, so a start still waiting for something knows it was cancelled. */
  const castTokenRef = useRef(0);
  /** The same for each connection attempt within a cast. */
  const peerTokenRef = useRef(0);
  /** This cast has reached the TV at least once, so losing it means reconnecting, not giving up. */
  const wasLiveRef = useRef(false);
  /** Our server id when this cast's last offer was sent; null until the first one. */
  const offeredAsRef = useRef<string | null>(null);
  /** Set while reconnecting to a TV that was lost. */
  const recoveryRef = useRef<{ deadline: number; timer: number | null } | null>(null);

  useEffect(() => {
    signalingRef.current = signaling;
  }, [signaling]);

  /**
   * Encoder size, frame rate and bitrate for a session: the bitrate settings' choice, but never
   * larger than the TV shows (fit) and smaller still while the TV can't decode fast enough.
   */
  const encodingFor = useCallback((session: CastSession) => {
    const p = paramsRef.current;
    const cap = QUALITY_PRESETS[p.quality];
    const scale = session.fit * session.extraScale * cap.scaleResolutionDownBy;
    return {
      scale,
      fps: Math.min(effectiveFps(p, session.tvMaxFps), session.fpsCap),
      maxBitrate: cap.maxBitrateKbps * 1000,
      width: Math.round(session.sourceWidth / scale),
      height: Math.round(session.sourceHeight / scale)
    };
  }, []);

  const applyEncoding = useCallback(
    async (session: CastSession) => {
      const encoding = encodingFor(session);
      try {
        const rtpParams = session.videoSender.getParameters();
        rtpParams.degradationPreference = paramsRef.current.degradationPreference;
        rtpParams.encodings = [
          {
            ...(rtpParams.encodings?.[0] ?? {}),
            maxBitrate: encoding.maxBitrate,
            maxFramerate: encoding.fps,
            scaleResolutionDownBy: encoding.scale
          }
        ];
        await session.videoSender.setParameters(rtpParams);
      } catch (err) {
        console.warn('Uv Link: could not update encoder settings', err);
      }
      return encoding;
    },
    [encodingFor]
  );

  /** Follows the frame-rate setting (capture, encoder limit and what "fast enough" means for the TV). */
  const retarget = useCallback((session: CastSession) => {
    const fps = effectiveFps(paramsRef.current, session.tvMaxFps);
    if (fps === session.targetFps) return;
    session.targetFps = fps;
    session.fpsCap = fps;
    session.decodeLoad = createDecodeLoadController({
      targetFps: fps,
      fittedWidth: Math.round(session.sourceWidth / session.fit),
      initialExtraScale: session.extraScale
    });
    const [track] = session.stream.getVideoTracks();
    if (track) setCaptureFps(track, fps);
  }, []);

  // Apply changed settings to the running cast (a new format applies to the next one).
  useEffect(() => {
    const session = sessionRef.current;
    if (!session || !isStreaming) return;
    retarget(session);
    void applyEncoding(session).then((applied) => {
      if (sessionRef.current === session) setSizeNote(describeSize(session, applied));
    });
  }, [
    retarget,
    applyEncoding,
    isStreaming,
    params.degradationPreference,
    params.targetFps,
    params.quality
  ]);

  // Sound level of the running cast.
  useEffect(() => {
    if (phase === 'idle') {
      setAudioLevels({ left: 0, right: 0 });
      return;
    }
    const timer = window.setInterval(() => {
      const meter = meterRef.current;
      if (meter) setAudioLevels({ left: meterLevel(meter.left, meter.buffer), right: meterLevel(meter.right, meter.buffer) });
    }, 80);
    return () => window.clearInterval(timer);
  }, [phase]);

  // Test picture: a running clock (photograph PC + TV together to measure real
  // glass-to-glass delay), a frame counter, and a sweep bar to judge smoothness.
  useEffect(() => {
    if (activeSource !== 'pattern') return;
    const canvas = senderCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let frameCount = 0;
    let rafId = 0;

    const renderFrame = (now: number) => {
      frameCount++;
      const w = canvas.width;
      const h = canvas.height;

      ctx.fillStyle = '#090d16';
      ctx.fillRect(0, 0, w, h);

      ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
      ctx.lineWidth = 1;
      for (let x = 0; x < w; x += 64) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
      }
      for (let y = 0; y < h; y += 64) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }

      const sweepX = ((now * 0.36) % (w - 24)) + 12;
      const grad = ctx.createLinearGradient(sweepX - 36, 0, sweepX + 8, 0);
      grad.addColorStop(0, 'rgba(56, 189, 248, 0)');
      grad.addColorStop(1, 'rgba(56, 189, 248, 0.75)');
      ctx.fillStyle = grad;
      ctx.fillRect(sweepX - 36, 16, 44, h - 32);

      const clock = new Date();
      const time = `${clock.toTimeString().slice(0, 8)}.${String(clock.getMilliseconds()).padStart(3, '0')}`;
      ctx.textAlign = 'center';
      ctx.font = '600 56px "JetBrains Mono", monospace';
      ctx.fillStyle = '#f8fafc';
      ctx.fillText(time, w / 2, h / 2 + 18);

      ctx.textAlign = 'left';
      ctx.font = '600 13px "JetBrains Mono", monospace';
      ctx.fillStyle = '#38bdf8';
      ctx.fillText(`UV LINK TEST PATTERN · frame ${frameCount}`, 24, 36);
      ctx.font = '500 12px "JetBrains Mono", monospace';
      ctx.fillStyle = '#94a3b8';
      ctx.fillText('Photograph both screens: the clock difference is your real delay.', 24, h - 24);

      rafId = requestAnimationFrame(renderFrame);
    };

    rafId = requestAnimationFrame(renderFrame);
    return () => cancelAnimationFrame(rafId);
  }, [activeSource]);

  /** Closes a session's peer connection and timers; the capture keeps running. */
  const closePeer = useCallback((session: CastSession) => {
    session.closed = true;
    session.timers.forEach((t) => window.clearTimeout(t));
    session.timers = [];
    session.pc.onicecandidate = null;
    session.pc.onconnectionstatechange = null;
    session.pc.close();
  }, []);

  /** Releases everything the current cast holds. Safe to call when nothing is running. */
  const releaseSession = useCallback((notifyTv: boolean) => {
    // Cancels a start or reconnect that is still waiting for something.
    castTokenRef.current += 1;
    peerTokenRef.current += 1;
    if (recoveryRef.current?.timer != null) window.clearTimeout(recoveryRef.current.timer);
    recoveryRef.current = null;
    wasLiveRef.current = false;
    offeredAsRef.current = null;
    const session = sessionRef.current;
    const capture = captureRef.current;
    sessionRef.current = null;
    captureRef.current = null;
    meterRef.current = null;
    tvStatsRef.current = null;
    if (session) closePeer(session);
    // Released even when no connection exists yet (Stop pressed right after starting).
    capture?.stream.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
    capture?.audioCtx?.close().catch(() => {});
    capture?.appAudio?.close();
    if (session && notifyTv) signalingRef.current?.send({ type: 'webrtc:stop', to: session.receiverId });
  }, [closePeer]);

  const endCast = useCallback(
    (notifyTv: boolean, errorMessage = '') => {
      releaseSession(notifyTv);
      if (previewVideoRef.current) previewVideoRef.current.srcObject = null;
      setPhase('idle');
      setActiveSource(null);
      setCastReceiverId(null);
      setLiveStats(null);
      setIsStreaming(false);
      setError(errorMessage);
      setNotice('');
      setSizeNote('');
    },
    [releaseSession]
  );

  // Stop casting if this component goes away (page navigation, hot reload).
  useEffect(() => () => releaseSession(true), [releaseSession]);

  // Answers, ICE candidates, stats and "ended" notices from the TV side.
  useEffect(() => {
    if (!signaling) return;
    return signaling.subscribe((msg) => {
      const session = sessionRef.current;
      if (!session) return;
      if (msg.type === 'webrtc:ended' && msg.receiverId === session.receiverId) {
        if (msg.tvOffline) connectionLostRef.current(session, msg.reason);
        else endCast(false, msg.reason);
      } else if (msg.type === 'webrtc:resend' && msg.receiverId === session.receiverId) {
        // The TV is back but its page had restarted.
        reconnectNowRef.current(session);
      } else if (msg.type === 'welcome') {
        // Our own link to the server dropped, and it ended the cast on the TV.
        reconnectNowRef.current(session);
      } else if (session.closed) {
        // Late messages for a connection that is being replaced.
      } else if (msg.type === 'webrtc:answer' && msg.from === session.receiverId) {
        session.pc
          .setRemoteDescription({ type: 'answer', sdp: msg.sdp })
          .then(() => flushQueuedIceCandidates(session.pc, session.pendingIce))
          .catch((err) => {
            if (sessionRef.current === session && !session.closed) endCast(true, `The TV sent an answer this browser could not use: ${err.message}`);
          });
      } else if (msg.type === 'webrtc:ice' && msg.from === session.receiverId) {
        void addOrQueueIceCandidate(session.pc, session.pendingIce, msg.candidate);
      } else if (msg.type === 'tv:stats' && msg.from === session.receiverId) {
        tvStatsRef.current = msg.stats;
      } else if (msg.type === 'tv:decode-stalled' && msg.from === session.receiverId) {
        tvStatsRef.current = msg.stats;
        switchCodecRef.current(session, msg.codec);
      }
    });
  }, [signaling, endCast]);

  /** In the PC app, show its screen/window picker first; in a browser, its own picker appears. */
  const castScreen = async () => {
    setError('');
    try {
      const res = await fetch('/api/capture/sources');
      if (res.ok) {
        const data = (await res.json()) as { sources?: CaptureSource[] };
        if (data.sources?.length) {
          setPickerSources(data.sources);
          return;
        }
      }
    } catch {
      // Not the PC app: use the browser's picker.
    }
    void startCasting('screen');
  };

  const castPicked = async (choice: CaptureChoice) => {
    setPickerSources(null);
    try {
      await fetch('/api/capture/choice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(choice)
      });
    } catch {
      // The PC app falls back to its own screen dialog.
    }
    void startCasting('screen', choice);
  };

  const startCasting = async (source: CastSource, choice?: CaptureChoice) => {
    setError('');
    const signalingClient = signalingRef.current;
    const target = receivers.find((r) => r.id === selectedReceiverId);
    if (!signalingClient || !signalingConnected) {
      setError("Uv Link isn't responding yet. Try again in a moment.");
      return;
    }
    if (!target) {
      setError('That TV is no longer connected. Choose another one.');
      return;
    }
    if (sessionRef.current || captureRef.current) endCast(true);
    const castToken = ++castTokenRef.current;
    const cancelled = () => castToken !== castTokenRef.current;

    const p = paramsRef.current;
    const castFps = effectiveFps(p, target.maxFps);
    setPhase('capturing');

    let stream: MediaStream;
    let audioCtx: AudioContext | null = null;

    if (source === 'screen') {
      if (!window.isSecureContext || !navigator.mediaDevices?.getDisplayMedia) {
        setPhase('idle');
        setError(
          'This browser only allows screen capture on a secure page. On this PC, open http://localhost:3000 (not the network address).'
        );
        return;
      }
      try {
        // The PC app's picker decides the sound; elsewhere the Audio On/Muted setting does.
        const systemSound = choice ? choice.audio === 'system' : p.audio.enabled;
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: castFps, max: castFps } },
          audio: systemSound ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false
        });
      } catch (err) {
        if (cancelled()) return;
        setPhase('idle');
        const declined = err instanceof DOMException && err.name === 'NotAllowedError';
        setError(declined ? 'Screen sharing was cancelled.' : `Could not capture the screen: ${(err as Error).message}`);
        return;
      }
      if (cancelled()) {
        // Stop was pressed while choosing what to share.
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
    } else {
      const canvas = senderCanvasRef.current;
      if (!canvas) {
        setPhase('idle');
        return;
      }
      // Every drawn frame; the encoder limits the rate, so changing it works during the cast.
      stream = canvas.captureStream();
      if (p.audio.enabled) {
        // Quiet 440 Hz tone so you can confirm sound reaches the TV.
        audioCtx = new AudioContext({ sampleRate: 48000 });
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        gain.gain.value = 0.04;
        osc.frequency.value = 440;
        const dest = audioCtx.createMediaStreamDestination();
        osc.connect(gain);
        gain.connect(dest);
        osc.start();
        const [toneTrack] = dest.stream.getAudioTracks();
        if (toneTrack) stream.addTrack(toneTrack);
      }
    }

    const capture: Capture = { stream, audioCtx, appAudio: null };
    captureRef.current = capture;
    const [videoTrack] = stream.getVideoTracks();
    if (!videoTrack) {
      endCast(false, 'The selected source has no video.');
      return;
    }
    videoTrack.contentHint = 'motion';
    if (choice?.audio === 'app') {
      // Only the chosen window's program: its sound comes from the PC app's helper.
      try {
        const appAudio = await openAppAudioTrack();
        if (cancelled()) {
          appAudio.close();
          return;
        }
        capture.appAudio = appAudio;
        stream.addTrack(appAudio.track);
      } catch (err) {
        if (cancelled()) return;
        setError(`Casting without sound: couldn't capture that app's sound (${err instanceof Error ? err.message : String(err)}).`);
      }
    }
    const [audioTrack] = stream.getAudioTracks();
    if (audioTrack) {
      // Films, music and games, not a voice call.
      audioTrack.contentHint = 'music';
      audioCtx = audioCtx ?? new AudioContext();
      capture.audioCtx = audioCtx;
      audioCtx.resume().catch(() => {});
      meterRef.current = createAudioMeter(audioCtx, audioTrack);
    }
    // The browser's own "Stop sharing" button ends the track.
    videoTrack.onended = () => {
      if (captureRef.current === capture) endCast(true);
    };

    // Start with a codec this TV can decode: skip ones that froze on it before.
    const plan = planCodecs(preferredCodec(p), readCodecFailures(target.name));
    if (plan.startOver) {
      writeCodecFailures(target.name, []);
      setFailuresVersion((v) => v + 1);
    }
    const { codec, exclude: failures } = plan;
    setNotice(
      failures.length
        ? `Sending ${codecLabel(codec)}: ${failures.map(codecLabel).join(' and ')} froze on ${target.name} before.`
        : ''
    );

    if (previewVideoRef.current) {
      previewVideoRef.current.srcObject = stream;
      previewVideoRef.current.play().catch(() => {});
    }
    setActiveSource(source);
    setCastReceiverId(target.id);
    setIsStreaming(true);
    await connectPeer({
      receiverId: target.id,
      receiverName: target.name,
      tvMaxFps: target.maxFps,
      stream,
      codec,
      failures
    });
  };

  /**
   * Opens a peer connection to the TV for an existing capture and offers `codec` first.
   * Used for a new cast, and again (same capture) when the TV can't decode the codec.
   */
  const connectPeer = async (target: PeerTarget) => {
    const signalingClient = signalingRef.current;
    if (!signalingClient) {
      endCast(false, 'Not connected to the Uv Link server.');
      return;
    }
    const peerToken = ++peerTokenRef.current;
    const p = paramsRef.current;
    const { stream } = target;
    const [videoTrack] = stream.getVideoTracks();
    const [audioTrack] = stream.getAudioTracks();

    const pc = new RTCPeerConnection({ iceServers: [] });
    const videoTransceiver = pc.addTransceiver(videoTrack, { direction: 'sendonly', streams: [stream] });
    preferVideoCodec(videoTransceiver, target.codec, target.failures);
    // The capture only has sound when sound was asked for (settings, or the PC app's picker).
    if (audioTrack) {
      // Same stream id = the TV lip-syncs audio and video, which holds video back to match
      // the audio buffer (~40-60 ms). A separate stream lets video play as soon as it's decoded.
      const audioStream = p.audio.lipSyncLock ? stream : new MediaStream([audioTrack]);
      pc.addTransceiver(audioTrack, { direction: 'sendonly', streams: [audioStream] });
    }

    // Never send more pixels than the TV shows; an ultrawide 3440x1440 becomes 1920x804.
    const { width: sourceWidth, height: sourceHeight } = await frameSize(videoTrack);
    if (peerToken !== peerTokenRef.current || videoTrack.readyState === 'ended') {
      pc.close(); // stopped, or replaced by a newer attempt, meanwhile
      return;
    }
    const targetFps = target.load?.targetFps ?? effectiveFps(p, target.tvMaxFps);
    const fit = fitScale(sourceWidth, sourceHeight);
    const session: CastSession = {
      pc,
      receiverId: target.receiverId,
      receiverName: target.receiverName,
      stream,
      videoSender: videoTransceiver.sender,
      pendingIce: [],
      timers: [],
      closed: false,
      codec: target.codec,
      sourceWidth,
      sourceHeight,
      fit,
      tvMaxFps: target.tvMaxFps,
      extraScale: target.load?.extraScale ?? 1,
      targetFps,
      fpsCap: target.load?.fpsCap ?? targetFps,
      decodeLoad:
        target.load?.decodeLoad ??
        createDecodeLoadController({ targetFps, fittedWidth: Math.round(sourceWidth / fit) }),
      lastTvStats: null
    };
    sessionRef.current = session;

    // The frame rate setting may have changed while this was waiting.
    retarget(session);
    const initial = await applyEncoding(session);
    const replaced = () => sessionRef.current !== session || session.closed;
    if (replaced()) return;
    setSizeNote(describeSize(session, initial));

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        signalingClient.send({ type: 'webrtc:ice', to: target.receiverId, candidate: event.candidate.toJSON() });
      }
    };
    pc.onconnectionstatechange = () => {
      if (replaced()) return;
      const state = pc.connectionState;
      if (state === 'connected') {
        wasLiveRef.current = true;
        rememberLastTv(session.receiverId);
        if (recoveryRef.current?.timer != null) window.clearTimeout(recoveryRef.current.timer);
        recoveryRef.current = null;
        // Keep other notices, such as a format switch.
        setNotice((notice) => (notice === reconnectingNotice(session) ? '' : notice));
        setPhase('live');
      } else if (state === 'disconnected') {
        // Often a short Wi-Fi drop that heals by itself; 'failed' follows if it doesn't.
        setPhase('connecting');
        setNotice(reconnectingNotice(session));
      } else if (state === 'failed') {
        connectionLostRef.current(session, 'Lost the connection to the TV. Check that the PC and TV are on the same Wi-Fi network.');
      }
    };
    setPhase('connecting');

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
    } catch (err) {
      if (!replaced()) endCast(false, `Could not prepare the stream: ${(err as Error).message}`);
      return;
    }
    if (replaced()) return;
    // A new offer to the same TV replaces its previous connection (used when switching codec).
    const offered = signalingClient.send({
      type: 'webrtc:offer',
      to: target.receiverId,
      sdp: pc.localDescription?.sdp ?? '',
      resume: offeredAsRef.current ?? undefined
    });
    if (!offered) {
      connectionLostRef.current(session, 'Not connected to the Uv Link server.');
      return;
    }
    offeredAsRef.current = signalingClient.clientId;

    session.timers.push(
      window.setTimeout(() => {
        if (replaced() || pc.connectionState === 'connected') return;
        connectionLostRef.current(
          session,
          pc.remoteDescription
            ? 'The TV answered but no network path was found. Both devices must be on the same network (guest Wi-Fi and "AP isolation" block this).'
            : 'The TV did not respond. Is the TV page still open?'
        );
      }, CONNECT_TIMEOUT_MS)
    );

    const sample = createSenderStatsSampler();
    const statsTimer = window.setInterval(async () => {
      if (replaced()) {
        window.clearInterval(statsTimer);
        return;
      }
      try {
        const senderSample = sample(await pc.getStats());
        if (replaced()) return;
        const tv = tvStatsRef.current;
        // Keep the picture small enough for the TV to decode every frame in time.
        if (tv && tv !== session.lastTvStats) {
          session.lastTvStats = tv;
          const decision = session.decodeLoad({ decodeMs: tv.decodeMs, jitterBufferMs: tv.jitterBufferMs });
          if (decision.exhausted) {
            // Even the smallest picture at 30 fps is too much: this codec is too heavy for the TV.
            switchCodecRef.current(session, session.codec, 'fast enough');
            return;
          }
          if (decision.change) {
            session.extraScale = decision.extraScale;
            session.fpsCap = decision.fps;
            const backlogMs = tv.jitterBufferMs ?? 0;
            if (backlogMs > BACKLOG_RESTART_MS) {
              // Frames the TV already queued would keep it seconds behind; a fresh connection drops them.
              setSizeNote(
                `Reconnecting smaller: the TV was ${(backlogMs / 1000).toFixed(1)} s behind because ${decision.change}.`
              );
              restartPeerRef.current(session);
              return;
            }
            const applied = await applyEncoding(session);
            if (sessionRef.current === session) {
              setSizeNote(`Sending ${applied.width}x${applied.height} at ${applied.fps} fps: ${decision.change}.`);
            }
          }
        }
        setLiveStats({ sender: senderSample, tv, estimatedDelayMs: estimateGlassToGlassMs(senderSample, tv) });
      } catch {
        // Connection closed between ticks; the next tick clears this timer.
      }
    }, 1000);
    session.timers.push(statsTimer);
  };

  /**
   * The TV gets frames but can't decode them (on Android, a broken hardware H.264 decoder has no
   * software fallback, so the picture just freezes). Remember that for this TV and reconnect with
   * the next codec, keeping the same screen capture.
   */
  const switchCodec = (session: CastSession, reportedCodec: string | null, how = '') => {
    if (sessionRef.current !== session || session.closed) return;
    const failed = (reportedCodec ?? session.codec).toUpperCase();
    const couldnt = `couldn't decode ${codecLabel(failed)}${how ? ` ${how}` : ''}`;
    const failures = Array.from(new Set([...readCodecFailures(session.receiverName), failed]));
    writeCodecFailures(session.receiverName, failures);
    setFailuresVersion((v) => v + 1);
    const next = codecTryOrder(preferredCodec(paramsRef.current), failures)[0];
    if (!next) {
      endCast(
        true,
        `${session.receiverName} receives the video but can't decode it (tried ${failures.map(codecLabel).join(', ')}). Try the TV's own browser, or another TV.`
      );
      return;
    }
    setNotice(`${session.receiverName} ${couldnt}, so Uv Link switched to ${codecLabel(next)}.`);
    closePeer(session);
    tvStatsRef.current = null;
    setLiveStats(null);
    void connectPeer({
      receiverId: session.receiverId,
      receiverName: session.receiverName,
      tvMaxFps: session.tvMaxFps,
      stream: session.stream,
      codec: next,
      failures
    });
  };
  const switchCodecRef = useRef(switchCodec);
  switchCodecRef.current = switchCodec;

  /**
   * Same capture, codec and size over a fresh connection: drops the frames a slow TV had queued up,
   * and reconnects after the TV was lost.
   */
  const restartPeer = (session: CastSession) => {
    if (sessionRef.current !== session) return;
    closePeer(session);
    tvStatsRef.current = null;
    void connectPeer({
      receiverId: session.receiverId,
      receiverName: session.receiverName,
      tvMaxFps: session.tvMaxFps,
      stream: session.stream,
      codec: session.codec,
      failures: readCodecFailures(session.receiverName),
      load: {
        extraScale: session.extraScale,
        fpsCap: session.fpsCap,
        targetFps: session.targetFps,
        decodeLoad: session.decodeLoad
      }
    });
  };
  const restartPeerRef = useRef(restartPeer);
  restartPeerRef.current = restartPeer;

  /** Starts (or continues) the reconnecting period; null once it has run out. */
  const startRecovery = (session: CastSession) => {
    const recovery = (recoveryRef.current ??= { deadline: Date.now() + RECONNECT_WINDOW_MS, timer: null });
    if (Date.now() >= recovery.deadline) return null;
    setPhase('connecting');
    setNotice(reconnectingNotice(session));
    return recovery;
  };

  /**
   * The TV can't be reached. A first connection gives up with `message`; a cast that was live keeps
   * its screen capture and tries again until the TV is back or time runs out.
   */
  const connectionLost = (session: CastSession, message: string) => {
    if (sessionRef.current !== session) return;
    const recovery = wasLiveRef.current ? startRecovery(session) : null;
    if (!recovery) {
      endCast(true, message);
      return;
    }
    closePeer(session);
    recovery.timer ??= window.setTimeout(() => {
      recovery.timer = null;
      restartPeerRef.current(session);
    }, RECONNECT_RETRY_MS);
  };
  const connectionLostRef = useRef(connectionLost);
  connectionLostRef.current = connectionLost;

  /** The TV (or our own server link) just came back: don't wait for the next retry. */
  const reconnectNow = (session: CastSession) => {
    if (sessionRef.current !== session) return;
    const recovery = startRecovery(session);
    if (recovery && recovery.timer !== null) {
      window.clearTimeout(recovery.timer);
      recovery.timer = null;
    }
    restartPeerRef.current(session);
  };
  const reconnectNowRef = useRef(reconnectNow);
  reconnectNowRef.current = reconnectNow;

  const selectedReceiver = receivers.find((r) => r.id === selectedReceiverId) ?? null;
  const castReceiver = receivers.find((r) => r.id === castReceiverId) ?? selectedReceiver;
  const busy = phase !== 'idle';
  // Re-read whenever a failure is recorded or cleared (failuresVersion) or the TV changes.
  const rememberedFailures = selectedReceiver && failuresVersion >= 0 ? readCodecFailures(selectedReceiver.name) : [];

  const tvName = castReceiver?.name ?? 'the TV';
  const statusLabel =
    phase === 'live' ? `Live on ${tvName}` : phase === 'connecting' ? `Connecting to ${tvName}…` : phase === 'capturing' ? 'Choose what to share…' : '';
  const showGuide = !busy && receivers.length === 0;

  return (
    <div className="grid gap-6 min-[860px]:grid-cols-[minmax(0,1fr)_20rem] xl:grid-cols-[minmax(0,1fr)_22rem] items-start">
      {pickerSources && (
        <CapturePicker
          sources={pickerSources}
          audioEnabled={params.audio.enabled}
          onPick={(choice) => void castPicked(choice)}
          onCancel={() => setPickerSources(null)}
        />
      )}
      {/* The test picture is drawn here and sent like any other capture. */}
      <canvas ref={senderCanvasRef} width={960} height={540} data-testid="sender-capture-canvas" className="hidden" />

      <div className="grid gap-6 min-w-0">
        {/* The stage: what the TV is showing, or how to get there */}
        <section
          aria-label="Picture on the TV"
          className={`relative rounded-2xl border overflow-hidden flex items-center justify-center transition-shadow duration-500 ${
            showGuide ? 'bg-surface' : 'aspect-video bg-black'
          } ${phase === 'live' ? 'border-live/50 shadow-[0_0_48px_-24px_var(--color-live)]' : 'border-line'}`}
        >
          <video
            ref={previewVideoRef}
            playsInline
            muted
            data-testid="outgoing-preview-video"
            className={`absolute inset-0 w-full h-full object-contain ${busy ? '' : 'invisible'}`}
          />

          {showGuide ? (
            <div className="relative w-full p-6 xl:p-10">
              <h2 className="text-2xl font-semibold mb-2">Connect your TV</h2>
              <p className="text-sm text-muted mb-8">You only do this once. The TV must be on the same Wi-Fi as this PC.</p>
              <ConnectGuide lanUrl={lanUrl} />
            </div>
          ) : (
            !busy && (
              <div className="relative text-center p-6 max-w-md">
                <Tv className="w-12 h-12 text-line mx-auto mb-4" strokeWidth={1.5} />
                <h2 className="text-2xl font-semibold text-balance">
                  {selectedReceiver ? `${selectedReceiver.name} is ready` : 'Choose a TV'}
                </h2>
                <p className="text-sm text-muted mt-2 text-balance">
                  {selectedReceiver
                    ? 'Cast a whole screen or a single window, with its sound.'
                    : 'Pick the TV you want to cast to from the list.'}
                </p>
              </div>
            )
          )}

          {busy && (
            <span
              role="status"
              data-testid="webrtc-connection-status"
              className="absolute left-4 top-4 max-w-[calc(100%-2rem)] rounded-full bg-ink pl-3 pr-4 py-1.5 text-sm font-semibold flex items-center gap-2"
            >
              {phase === 'live' ? (
                <span className="w-2 h-2 rounded-full bg-live shrink-0" />
              ) : (
                <Loader2 className="w-4 h-4 text-warn animate-spin shrink-0" />
              )}
              <span className="truncate">{statusLabel}</span>
            </span>
          )}
        </section>

        {liveStats && <LiveStatus stats={liveStats} />}
        {busy && sizeNote && (
          <p className="text-sm text-muted -mt-2" data-testid="tv-size-note">
            {sizeNote}
          </p>
        )}

        <details className="group border-t border-line pt-4">
          <summary className="list-none inline-flex items-center gap-2 text-sm font-semibold text-muted hover:text-fg rounded">
            <ChevronRight className="w-4 h-4 transition-transform group-open:rotate-90" />
            Technical details
          </summary>
          <div className="mt-4 grid gap-6">
            <TechnicalDetails stats={liveStats} />
            <ConnectionLog entries={logEntries} />
          </div>
        </details>
      </div>

      {/* The controls, in the order they're used */}
      <section aria-label="Cast" className="grid gap-5 rounded-2xl bg-surface border border-line p-5 min-[860px]:sticky min-[860px]:top-6">
        <div>
          <h2 className="text-base font-semibold mb-3">{busy ? 'Casting to' : 'Cast to'}</h2>
          <TvList
            receivers={receivers}
            selectedId={busy ? (castReceiverId ?? selectedReceiverId) : selectedReceiverId}
            castingId={castReceiverId}
            disabled={busy}
            onSelect={onSelectReceiver}
          />
        </div>

        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold">Sound</h2>
            {busy ? (
              <div className="grid gap-1 mt-2 max-w-40" aria-hidden="true">
                {[audioLevels.left, audioLevels.right].map((level, side) => (
                  <div key={side} className="h-1 rounded-full bg-line overflow-hidden">
                    <div
                      className="h-full bg-live origin-left transition-transform duration-75"
                      style={{ transform: `scaleX(${level / 100})` }}
                    />
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted">{params.audio.enabled ? 'Plays on the TV' : 'Stays off'}</p>
            )}
          </div>
          <Switch
            label="Send sound to the TV"
            checked={params.audio.enabled}
            disabled={busy}
            onChange={(enabled) => onUpdateParams((prev) => ({ ...prev, audio: { ...prev.audio, enabled } }))}
          />
        </div>

        {error && (
          <p role="alert" data-testid="cast-error" className="text-sm text-warn flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span className="min-w-0 break-words">{error}</span>
          </p>
        )}
        {notice && !error && (
          <p role="status" data-testid="cast-notice" className="text-sm text-accent-strong">
            {notice}
          </p>
        )}

        {busy ? (
          <button
            type="button"
            onClick={() => endCast(true)}
            className="inline-flex items-center justify-center gap-2 rounded-lg h-12 text-base font-semibold bg-danger text-white hover:brightness-110 transition"
          >
            <Square className="w-4 h-4 fill-current" />
            Stop casting
          </button>
        ) : (
          <div className="grid gap-1">
            <button
              type="button"
              disabled={!selectedReceiver}
              onClick={() => void castScreen()}
              className={`${primaryButton} h-12 text-base`}
            >
              <MonitorUp className="w-5 h-5" />
              Cast screen to TV
            </button>
            <button
              type="button"
              disabled={!selectedReceiver}
              title="A moving clock and a quiet tone, to check the connection"
              onClick={() => void startCasting('pattern')}
              className={`${plainButton} h-10`}
            >
              Send a test picture
            </button>
          </div>
        )}

        {!busy && rememberedFailures.length > 0 && selectedReceiver && (
          <p className="text-sm text-muted" data-testid="codec-memory">
            {selectedReceiver.name} froze with {rememberedFailures.map(codecLabel).join(' and ')} before, so Uv Link skips it.{' '}
            <button
              type="button"
              onClick={() => {
                writeCodecFailures(selectedReceiver.name, []);
                setFailuresVersion((v) => v + 1);
              }}
              className="text-accent hover:text-accent-strong underline underline-offset-2"
            >
              Try again
            </button>
          </p>
        )}
      </section>
    </div>
  );
};
