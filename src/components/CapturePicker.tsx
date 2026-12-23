import React, { useMemo, useState } from 'react';
import { AppWindow } from 'lucide-react';
import type { CaptureChoice, CaptureSource } from '../shared/protocol';
import { Dialog, Segmented, primaryButton } from './ui';

interface CapturePickerProps {
  sources: CaptureSource[];
  /** Ask for system sound by default only when sound is on in the settings. */
  audioEnabled: boolean;
  onPick: (choice: CaptureChoice) => void;
  onCancel: () => void;
}

const VDD_RELEASES = 'https://github.com/VirtualDrivers/Virtual-Display-Driver/releases/latest';

/** The PC app's screen / window picker, with thumbnails and the sound choice. */
export const CapturePicker: React.FC<CapturePickerProps> = ({ sources, audioEnabled, onPick, onCancel }) => {
  const screens = useMemo(() => sources.filter((s) => s.kind === 'screen'), [sources]);
  const windows = useMemo(() => sources.filter((s) => s.kind === 'window'), [sources]);
  const hasVirtualScreen = screens.some((s) => s.virtual);
  const [tab, setTab] = useState<'screens' | 'windows'>('screens');
  const [selected, setSelected] = useState<string>(() => (screens.find((s) => s.virtual) ?? screens[0])?.id ?? '');
  const [audio, setAudio] = useState<CaptureChoice['audio']>(audioEnabled ? 'system' : 'none');

  const selectedSource = sources.find((s) => s.id === selected) ?? null;
  // "This app only" exists for windows; switching to a screen falls back to all PC sound.
  const audioChoice = audio === 'app' && selectedSource?.kind !== 'window' ? 'system' : audio;
  const shown = tab === 'screens' ? screens : windows;

  const tile = (source: CaptureSource) => (
    <button
      key={source.id}
      type="button"
      onClick={() => setSelected(source.id)}
      onDoubleClick={() => onPick({ id: source.id, audio: audioChoice })}
      aria-pressed={selected === source.id}
      className={`text-left rounded-xl border p-2 transition-colors ${
        selected === source.id ? 'border-accent bg-accent/10' : 'border-line hover:border-muted'
      }`}
    >
      <div className="aspect-video bg-black rounded-lg overflow-hidden flex items-center justify-center">
        {source.thumbnail ? (
          <img src={source.thumbnail} alt="" className="w-full h-full object-contain" />
        ) : (
          <AppWindow className="w-6 h-6 text-muted" />
        )}
      </div>
      <div className="mt-2 px-1 text-sm font-semibold truncate" title={source.name}>
        {source.name}
      </div>
      {source.kind === 'screen' && (
        <div className="px-1 text-sm text-muted">
          {source.virtual ? 'Second screen for the TV' : source.width ? `${source.width}×${source.height}` : ''}
        </div>
      )}
    </button>
  );

  return (
    <Dialog
      title="What do you want to cast?"
      onClose={onCancel}
      width="max-w-4xl"
      testId="capture-picker"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Segmented
            label="Sound"
            value={audioChoice}
            options={[
              { value: 'system', label: 'All PC sound' },
              // Only a window belongs to one program.
              ...(selectedSource?.kind === 'window' ? [{ value: 'app' as const, label: 'Only this app' }] : []),
              { value: 'none', label: 'No sound' }
            ]}
            onChange={setAudio}
          />
          <button
            type="button"
            disabled={!selectedSource}
            onClick={() => selectedSource && onPick({ id: selectedSource.id, audio: audioChoice })}
            className={`${primaryButton} px-5 h-11`}
            data-testid="capture-picker-cast"
          >
            Cast {selectedSource?.kind === 'window' ? 'this window' : 'this screen'}
          </button>
        </div>
      }
    >
      <div className="mb-4">
        <Segmented
          label="What to show"
          value={tab}
          options={[
            { value: 'screens', label: `Screens (${screens.length})` },
            { value: 'windows', label: `Windows (${windows.length})` }
          ]}
          onChange={setTab}
        />
      </div>

      <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
        {shown.map(tile)}
        {shown.length === 0 && <p className="text-sm text-muted col-span-full">No open windows to show.</p>}
      </div>

      {tab === 'screens' && !hasVirtualScreen && (
        <details className="mt-6 text-sm text-muted leading-relaxed" data-testid="second-screen-help">
          <summary className="text-accent hover:text-accent-strong">Use the TV as a second screen</summary>
          <p className="mt-2 max-w-prose">
            Install the free{' '}
            <a href={VDD_RELEASES} target="_blank" rel="noreferrer" className="text-accent hover:text-accent-strong underline underline-offset-2">
              Virtual Display Driver
            </a>
            , add a 1920×1080 display in it, and choose <em>Extend these displays</em> in Windows display settings. The new
            screen appears here. Cast it, then drag windows onto the TV like a real monitor.
          </p>
        </details>
      )}
    </Dialog>
  );
};
