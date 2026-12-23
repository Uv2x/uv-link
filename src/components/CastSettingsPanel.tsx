import React from 'react';
import {
  CODEC_OPTIONS,
  DEFAULT_SETTINGS,
  QUALITY_PRESETS,
  type CastSettings,
  type FrameRate,
  type QualityPreset
} from '../utils/castSettings';
import { Dialog, Segmented, plainButton, primaryButton } from './ui';

interface CastSettingsPanelProps {
  settings: CastSettings;
  onChange: (updater: (prev: CastSettings) => CastSettings) => void;
  /** Highest frame rate the selected TV can show. */
  tvMaxFps: number | null;
  onClose: () => void;
}

const FRAME_RATES = ([30, 60, 120] as FrameRate[]).map((fps) => ({ value: fps, label: `${fps} fps` }));
const QUALITIES = (Object.keys(QUALITY_PRESETS) as QualityPreset[]).map((key) => ({ value: key, label: QUALITY_PRESETS[key].label }));

const SELECT = 'w-full bg-ink border border-line rounded-lg px-3 py-2 text-sm text-fg';

const Setting: React.FC<{ title: string; hint: string; children: React.ReactNode }> = ({ title, hint, children }) => (
  <div className="grid gap-x-6 gap-y-2 sm:grid-cols-[1fr_17rem] py-5 first:pt-0 last:pb-0 border-b border-line last:border-0">
    <div>
      <h3 className="text-sm font-semibold">{title}</h3>
      <p className="text-sm text-muted mt-1 leading-relaxed">{hint}</p>
    </div>
    <div>{children}</div>
  </div>
);

/** The settings that change the cast. Picture settings apply to a running cast right away; format and sound timing to the next. */
export const CastSettingsPanel: React.FC<CastSettingsPanelProps> = ({ settings, onChange, tvMaxFps, onClose }) => {
  const codecHint = CODEC_OPTIONS.find((c) => c.value === settings.codec)?.hint ?? '';
  const fpsHint =
    settings.targetFps !== 120
      ? 'Lower is easier on slow TVs and busy Wi-Fi.'
      : tvMaxFps !== null && tvMaxFps >= 120
        ? 'This TV can show 120 Hz and switches to it while casting.'
        : `Needs a 120 Hz TV running the Uv Link TV app.${tvMaxFps !== null ? ` This TV gets ${tvMaxFps} fps.` : ''}`;

  return (
    <Dialog
      title="Settings"
      onClose={onClose}
      width="max-w-2xl"
      testId="cast-settings"
      footer={
        <div className="flex items-center justify-between gap-3">
          <button type="button" onClick={() => onChange(() => DEFAULT_SETTINGS)} className={`${plainButton} px-3 py-2 -ml-3`}>
            Reset to defaults
          </button>
          <button type="button" onClick={onClose} className={`${primaryButton} px-5 py-2`}>
            Done
          </button>
        </div>
      }
    >
      <Setting title="Quality" hint={`${QUALITY_PRESETS[settings.quality].hint}.`}>
        <Segmented
          label="Quality"
          value={settings.quality}
          options={QUALITIES}
          onChange={(quality) => onChange((prev) => ({ ...prev, quality }))}
        />
      </Setting>

      <Setting title="Frame rate" hint={fpsHint}>
        <Segmented
          label="Frame rate"
          value={settings.targetFps}
          options={FRAME_RATES}
          onChange={(targetFps) => onChange((prev) => ({ ...prev, targetFps }))}
        />
      </Setting>

      <Setting title="When the Wi-Fi is busy" hint="Smooth suits games and video. Sharp suits text and documents.">
        <select
          aria-label="When the Wi-Fi is busy"
          value={settings.degradationPreference}
          onChange={(e) => onChange((prev) => ({ ...prev, degradationPreference: e.target.value as RTCDegradationPreference }))}
          className={SELECT}
        >
          <option value="maintain-framerate">Keep it smooth</option>
          <option value="maintain-resolution">Keep it sharp</option>
          <option value="balanced">Balance both</option>
        </select>
      </Setting>

      <Setting
        title="Sound timing"
        hint={
          settings.audio.lipSyncLock
            ? 'Voices match the picture. Best for videos. Applies to the next cast.'
            : 'The picture arrives as early as possible. Best for games. Applies to the next cast.'
        }
      >
        <Segmented
          label="Sound timing"
          value={settings.audio.lipSyncLock ? 'sync' : 'fast'}
          options={[
            { value: 'sync', label: 'Lip sync' },
            { value: 'fast', label: 'Low delay' }
          ]}
          onChange={(value) => onChange((prev) => ({ ...prev, audio: { ...prev.audio, lipSyncLock: value === 'sync' } }))}
        />
      </Setting>

      <Setting title="Video format" hint={`${codecHint} If the TV can't play it, Uv Link switches by itself. Applies to the next cast.`}>
        <select
          aria-label="Video format"
          value={settings.codec}
          onChange={(e) => onChange((prev) => ({ ...prev, codec: e.target.value as CastSettings['codec'] }))}
          className={SELECT}
        >
          {CODEC_OPTIONS.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>
      </Setting>
    </Dialog>
  );
};
