/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useCallback } from 'react';
import { Plus, Settings2 } from 'lucide-react';
import type { LiveReceiver, PacketLogItem } from './shared/protocol';
import { SignalingClient } from './utils/signalingClient';
import { loadSettings, saveSettings, type CastSettings } from './utils/castSettings';
import { pickReceiver, readLastTv } from './utils/lastTv';
import { AddTvDialog } from './components/AddTvDialog';
import { LiveMirroringWorkbench } from './components/LiveMirroringWorkbench';
import { CastSettingsPanel } from './components/CastSettingsPanel';
import { TvReceiverScreen } from './components/TvReceiverScreen';
import { UpdateBar } from './components/UpdateBar';
import { plainButton } from './components/ui';

/** Casts start on the PC running Uv Link; every other device that opens the page is a TV. */
const IS_THIS_PC = ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);

const isTvModeUrl = () => !IS_THIS_PC || new URLSearchParams(window.location.search).get('mode') === 'tv';

function setTvModeInUrl(enabled: boolean) {
  const url = new URL(window.location.href);
  if (enabled) url.searchParams.set('mode', 'tv');
  else url.searchParams.delete('mode');
  window.history.replaceState(null, '', url);
}

/** The app icon's picture: a screen receiving a signal. */
const Mark: React.FC = () => (
  <svg viewBox="64 88 384 340" className="w-7 h-7" fill="none" strokeLinecap="round" aria-hidden="true">
    <rect x="88" y="112" width="336" height="228" rx="30" className="stroke-accent" strokeWidth="30" />
    <path d="M196 400h120" className="stroke-accent" strokeWidth="30" />
    <circle cx="150" cy="292" r="18" className="fill-live" />
    <path d="M150 232a60 60 0 0 1 60 60M150 180a112 112 0 0 1 112 112" className="stroke-live" strokeWidth="26" />
  </svg>
);

export default function App() {
  const [settings, setSettings] = useState<CastSettings>(loadSettings);
  const [receivers, setReceivers] = useState<LiveReceiver[]>([]);
  const [selectedReceiverId, setSelectedReceiverId] = useState<string>('');
  const [packetLogs, setPacketLogs] = useState<PacketLogItem[]>([]);
  const [lanUrls, setLanUrls] = useState<string[]>([]);
  const [signaling, setSignaling] = useState<SignalingClient | null>(null);
  const [signalingConnected, setSignalingConnected] = useState(false);
  /** Not before the first connection: that takes a moment and isn't a problem. */
  const [wasConnected, setWasConnected] = useState(false);
  const [isTvReceiverMode, setIsTvReceiverMode] = useState<boolean>(isTvModeUrl);
  const [openDialog, setOpenDialog] = useState<'add-tv' | 'settings' | null>(null);

  useEffect(() => saveSettings(settings), [settings]);

  // Sender-side signaling: live TV list, packet log, and the channel the workbench casts over.
  useEffect(() => {
    if (isTvReceiverMode) return;
    const client = new SignalingClient(() => ({ type: 'hello', role: 'sender' }));
    const addLog = (entry: PacketLogItem) =>
      setPacketLogs((prev) => (prev.some((p) => p.id === entry.id) ? prev : [entry, ...prev].slice(0, 40)));

    const offStatus = client.onStatus((connected) => {
      setSignalingConnected(connected);
      if (connected) setWasConnected(true);
    });
    const offMessages = client.subscribe((msg) => {
      if (msg.type === 'welcome') {
        setReceivers(msg.receivers);
        setPacketLogs(msg.packetLogs);
        setLanUrls(msg.lanUrls);
      } else if (msg.type === 'receivers') {
        setReceivers(msg.receivers);
      } else if (msg.type === 'log') {
        addLog(msg.entry);
      }
    });
    client.connect();
    setSignaling(client);

    return () => {
      offMessages();
      offStatus();
      client.close();
      setSignaling(null);
      setSignalingConnected(false);
    };
  }, [isTvReceiverMode]);

  useEffect(() => {
    setSelectedReceiverId((current) => pickReceiver(receivers, current, readLastTv()));
  }, [receivers]);

  const enterTvMode = useCallback(() => {
    setOpenDialog(null);
    setTvModeInUrl(true);
    setIsTvReceiverMode(true);
  }, []);

  const exitTvMode = useCallback(() => {
    setTvModeInUrl(false);
    setIsTvReceiverMode(false);
  }, []);

  if (isTvReceiverMode) {
    return <TvReceiverScreen onExit={IS_THIS_PC ? exitTvMode : null} />;
  }

  const lanUrl = lanUrls[0] ?? null;

  return (
    <div className="min-h-dvh flex flex-col">
      <header className="flex items-center justify-between gap-4 max-w-[1280px] w-full mx-auto px-6 pt-5">
        <h1 className="flex items-center gap-2.5 text-xl font-bold">
          <Mark />
          Uv Link
        </h1>
        <div className="flex items-center gap-1">
          {wasConnected && !signalingConnected && (
            <span role="status" className="text-sm text-warn mr-3" data-testid="server-status">
              Reconnecting to Uv Link…
            </span>
          )}
          <button type="button" onClick={() => setOpenDialog('add-tv')} className={`${plainButton} px-3 py-2`}>
            <Plus className="w-4 h-4" />
            Add a TV
          </button>
          <button type="button" onClick={() => setOpenDialog('settings')} className={`${plainButton} px-3 py-2`}>
            <Settings2 className="w-4 h-4" />
            Settings
          </button>
        </div>
      </header>

      <main className="flex-1 max-w-[1280px] w-full mx-auto px-6 py-6">
        <LiveMirroringWorkbench
          params={settings}
          onUpdateParams={setSettings}
          receivers={receivers}
          selectedReceiverId={selectedReceiverId}
          onSelectReceiver={setSelectedReceiverId}
          signaling={signaling}
          signalingConnected={signalingConnected}
          lanUrl={lanUrl}
          logEntries={packetLogs}
        />
      </main>

      <footer className="max-w-[1280px] w-full mx-auto px-6 pb-5">
        <UpdateBar />
      </footer>

      {openDialog === 'add-tv' && (
        <AddTvDialog lanUrl={lanUrl} onClose={() => setOpenDialog(null)} onUseThisScreen={enterTvMode} />
      )}
      {openDialog === 'settings' && (
        <CastSettingsPanel
          settings={settings}
          onChange={setSettings}
          tvMaxFps={receivers.find((r) => r.id === selectedReceiverId)?.maxFps ?? null}
          onClose={() => setOpenDialog(null)}
        />
      )}
    </div>
  );
}
