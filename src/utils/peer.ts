/** Small RTCPeerConnection helpers shared by the PC sender and the TV receiver. */

/**
 * Candidates can arrive over signaling before the remote description is set;
 * addIceCandidate() would reject them then, so they wait in `queue`.
 */
export async function addOrQueueIceCandidate(
  pc: RTCPeerConnection,
  queue: RTCIceCandidateInit[],
  candidate: RTCIceCandidateInit
): Promise<void> {
  if (!pc.remoteDescription) {
    queue.push(candidate);
    return;
  }
  try {
    await pc.addIceCandidate(candidate);
  } catch (err) {
    // One bad candidate (e.g. an unresolvable .local name) is normal; ICE keeps trying the others.
    console.warn('Uv Link: ignored ICE candidate', err);
  }
}

export async function flushQueuedIceCandidates(
  pc: RTCPeerConnection,
  queue: RTCIceCandidateInit[]
): Promise<void> {
  for (const candidate of queue.splice(0)) {
    try {
      await pc.addIceCandidate(candidate);
    } catch (err) {
      console.warn('Uv Link: ignored ICE candidate', err);
    }
  }
}

export type VideoCodecName = 'H264' | 'H265' | 'VP8' | 'VP9' | 'AV1';

/**
 * Codecs to try for a TV, best first: the preferred one (hardware-decoded on most TVs), then
 * VP8 and VP9, which browsers can always decode in software. On Android, WebRTC decodes H.264
 * only in hardware, so a TV with a broken H.264 decoder freezes until another codec is used.
 * Codecs that already failed on this TV are left out.
 */
export function codecTryOrder(preferred: VideoCodecName, failed: readonly string[]): VideoCodecName[] {
  const failedSet = new Set(failed.map((c) => c.toUpperCase()));
  const order: VideoCodecName[] = [preferred, 'VP8', 'VP9', 'H264'];
  return order.filter((codec, i) => order.indexOf(codec) === i && !failedSet.has(codec));
}

export interface CodecPlan {
  /** Offered first. */
  codec: VideoCodecName;
  /** Left out of the offer. */
  exclude: string[];
  /** Everything had failed on this TV, so the remembered failures should be cleared: start over. */
  startOver: boolean;
}

/**
 * What to offer a TV given the codecs that failed on it before. When none is left to try, forget
 * the failures rather than send something the TV was never asked about (or nothing at all).
 */
export function planCodecs(preferred: VideoCodecName, failed: readonly string[]): CodecPlan {
  const [next] = codecTryOrder(preferred, failed);
  return next ? { codec: next, exclude: [...failed], startOver: false } : { codec: preferred, exclude: [], startOver: true };
}

/** Plenty for music; WebRTC's default is about 32 kbps mono, meant for voice calls. */
const OPUS_BITRATE = 192_000;

/**
 * Asks for stereo, music-quality Opus. The receiving side has to say so in its answer; otherwise
 * browsers mix the sound down to mono. Used by the TV on its own answer, before applying it.
 */
export function withStereoOpus(sdp: string): string {
  const lines = sdp.split('\r\n');
  const wanted: Record<string, string> = { stereo: '1', 'sprop-stereo': '1', maxaveragebitrate: String(OPUS_BITRATE) };
  for (const payloadType of lines.flatMap((line) => /^a=rtpmap:(\d+) opus\/48000\/2$/i.exec(line)?.[1] ?? [])) {
    const prefix = `a=fmtp:${payloadType} `;
    const at = lines.findIndex((line) => line.startsWith(prefix));
    const kept = at < 0 ? [] : lines[at].slice(prefix.length).split(';').map((p) => p.trim()).filter((p) => p && !(p.split('=')[0] in wanted));
    const line = prefix + [...kept, ...Object.entries(wanted).map(([key, value]) => `${key}=${value}`)].join(';');
    if (at >= 0) lines[at] = line;
    else lines.splice(lines.findIndex((l) => l.startsWith(`a=rtpmap:${payloadType} `)) + 1, 0, line);
  }
  return lines.join('\r\n');
}

const MEDIA_CODECS = new Set(['h264', 'h265', 'vp8', 'vp9', 'av1']);

/**
 * Order of H.264 profiles to offer: Main, then Baseline, then Constrained Baseline. Chromium on
 * Windows hardware-encodes Main and Baseline (NVIDIA / AMD / Intel via Media Foundation) but
 * only software-encodes Constrained Baseline (OpenH264), and every TV decoder handles Main.
 */
export function h264ProfileRank(sdpFmtpLine: string | undefined): number {
  const profile = /profile-level-id=([0-9a-f]{6})/i.exec(sdpFmtpLine ?? '')?.[1]?.toLowerCase() ?? '';
  if (profile.startsWith('4d')) return 3;
  if (profile.startsWith('4200')) return 2;
  if (profile.startsWith('42e0')) return 1;
  return 0;
}

/**
 * Puts `codec` first in the transceiver's preference list (H.264: profiles Windows can encode in
 * hardware first, see [h264ProfileRank], packetization-mode=1 only) and removes the codecs in
 * `exclude`, so the TV can't pick them. Returns false when the browser can't do this.
 */
export function preferVideoCodec(
  transceiver: RTCRtpTransceiver,
  codec: VideoCodecName,
  exclude: readonly string[] = []
): boolean {
  if (typeof transceiver.setCodecPreferences !== 'function') return false;
  const mime = `video/${codec}`.toLowerCase();
  const excluded = new Set(exclude.map((c) => `video/${c}`.toLowerCase()));
  const score = (c: RTCRtpCodec): number => {
    if (c.mimeType.toLowerCase() !== mime) return 0;
    const fmtp = c.sdpFmtpLine ?? '';
    if (codec === 'H264') return 1 + (fmtp.includes('packetization-mode=1') ? 4 : 0) + h264ProfileRank(fmtp);
    if (codec === 'VP9') return 1 + (fmtp.includes('profile-id=0') || !fmtp ? 1 : 0);
    return 1;
  };

  // Browsers disagree on whether sender or receiver capabilities are valid here; try both.
  for (const source of [RTCRtpSender, RTCRtpReceiver]) {
    const codecs = source.getCapabilities?.('video')?.codecs;
    if (!codecs?.length) continue;
    const kept = codecs.filter((c) => !excluded.has(c.mimeType.toLowerCase()));
    const sorted = [...kept].sort((a, b) => score(b) - score(a));
    if (!sorted.some((c) => MEDIA_CODECS.has(c.mimeType.toLowerCase().replace('video/', '')))) return false;
    try {
      transceiver.setCodecPreferences(sorted);
      return true;
    } catch {
      // Try the other capability list.
    }
  }
  return false;
}

/** Ask the receiver to play frames as soon as they are decoded (no extra buffering). */
export function tuneReceiverForLowLatency(receiver: RTCRtpReceiver): void {
  const r = receiver as RTCRtpReceiver & {
    jitterBufferTarget?: number | null;
    playoutDelayHint?: number | null;
  };
  try {
    if ('jitterBufferTarget' in r) r.jitterBufferTarget = 0;
  } catch {
    // Not supported by this browser.
  }
  try {
    if ('playoutDelayHint' in r) r.playoutDelayHint = 0;
  } catch {
    // Not supported by this browser.
  }
}
