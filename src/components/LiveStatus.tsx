import React from 'react';
import type { TvStatsReport } from '../shared/protocol';
import type { SenderStatsSample } from '../utils/rtcStats';

export interface LiveStreamStats {
  sender: SenderStatsSample;
  tv: TvStatsReport | null;
  estimatedDelayMs: number | null;
}

/** Grade the connection from measured round-trip time and packet loss. */
export function gradeLink(rttMs: number | null, lossPercent: number | null): { label: string; bars: 1 | 2 | 3 | 4; color: string } {
  const rtt = rttMs ?? 0;
  const loss = lossPercent ?? 0;
  if (loss >= 5 || rtt >= 80) return { label: 'Poor', bars: 1, color: 'bg-danger' };
  if (loss >= 2 || rtt >= 30) return { label: 'Fair', bars: 2, color: 'bg-warn' };
  if (loss >= 0.5 || rtt >= 10) return { label: 'Good', bars: 3, color: 'bg-live' };
  return { label: 'Excellent', bars: 4, color: 'bg-live' };
}

/** "MediaFoundationVideoEncodeAccelerator (NVIDIA H.264 Encoder MFT)" -> "NVIDIA H.264 Encoder MFT". */
const encoderName = (encoder: string | null): string =>
  encoder ? (/\(([^)]+)\)\s*$/.exec(encoder)?.[1] ?? encoder) : 'name hidden by browser';

const show = (value: number | string | null | undefined, unit = ''): string =>
  value === null || value === undefined ? '–' : `${value}${unit}`;

const Figure: React.FC<{ label: string; testId?: string; children: React.ReactNode }> = ({ label, testId, children }) => (
  <div>
    <dt className="text-sm text-muted">{label}</dt>
    <dd className="mt-1 text-base font-semibold tabular-nums whitespace-nowrap flex items-center gap-2" data-testid={testId}>
      {children}
    </dd>
  </div>
);

/** The four numbers that matter while casting, measured on both ends. */
export const LiveStatus: React.FC<{ stats: LiveStreamStats }> = ({ stats }) => {
  const { sender, tv, estimatedDelayMs } = stats;
  const link = gradeLink(sender.rttMs, sender.packetLossPercent);
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-4 xl:grid-cols-4" data-testid="live-status">
      <Figure label="Connection" testId="network-quality-grade">
        <span className="flex items-end gap-0.5 h-4" aria-hidden="true">
          {[1, 2, 3, 4].map((bar) => (
            <span key={bar} style={{ height: `${bar * 25}%` }} className={`w-1 rounded-full ${bar <= link.bars ? link.color : 'bg-line'}`} />
          ))}
        </span>
        {link.label}
      </Figure>
      <Figure label="Delay" testId="total-latency-ms">
        {estimatedDelayMs !== null ? `about ${Math.round(estimatedDelayMs)} ms` : 'measuring…'}
      </Figure>
      <Figure label="Picture on the TV" testId="tv-playback-stats">
        {tv?.width ? `${tv.width}×${tv.height}, ${show(tv.fps)} fps` : 'starting…'}
      </Figure>
      <Figure label="Data rate" testId="live-bitrate">
        {show(sender.bitrateMbps, ' Mbps')}
      </Figure>
    </dl>
  );
};

/** Everything measured, for troubleshooting. */
export const TechnicalDetails: React.FC<{ stats: LiveStreamStats | null }> = ({ stats }) => {
  if (!stats) return <p className="text-sm text-muted">Measurements appear here while you cast.</p>;
  const { sender, tv } = stats;
  const hardware = sender.hardwareEncoder === true ? ', hardware' : sender.hardwareEncoder === false ? ', software' : '';
  const limited = sender.qualityLimitation && sender.qualityLimitation !== 'none' ? sender.qualityLimitation : null;
  const rows: Array<[string, string]> = [
    ['Encoder', `${show(sender.codec)}, ${encoderName(sender.encoder)}${hardware}`],
    ['Sending', sender.width ? `${sender.width}×${sender.height}, ${show(sender.fps)} fps` : '–'],
    ['Limited by', limited ?? 'nothing'],
    ['Round trip', show(sender.rttMs, ' ms')],
    ['Packet loss', show(sender.packetLossPercent, '%')],
    ['Room on the network', show(sender.availableOutgoingMbps, ' Mbps')],
    ['TV decoder', tv ? `${show(tv.codec)}, ${tv.decoder ?? 'name hidden by browser'}` : '–'],
    ['TV buffer', show(tv?.jitterBufferMs, ' ms')],
    ['TV decoding time', show(tv?.decodeMs, ' ms')],
    ['TV frames decoded', tv ? `${show(tv.framesDecoded)} of ${show(tv.framesReceived)}` : '–'],
    ['TV freezes', show(tv?.freezeCount)],
    ['TV browser', show(tv?.browser)]
  ];
  return (
    <dl className="grid gap-x-10 sm:grid-cols-2 text-sm" data-testid="live-stats">
      {rows.map(([label, value]) => (
        <div key={label} className="flex justify-between gap-4 py-1.5">
          <dt className="text-muted whitespace-nowrap">{label}</dt>
          <dd className="text-right tabular-nums min-w-0 break-words">{value}</dd>
        </div>
      ))}
    </dl>
  );
};
