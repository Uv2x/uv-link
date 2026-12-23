import React, { useEffect, useState } from 'react';
import { CopyAddress } from './ui';

const RELEASE_APK = 'https://github.com/Uv2x/uv-link/releases/latest/download/UvLink-TV.apk';

/** The two ways to get a TV on the list: the Android TV app, or any screen's web browser. */
export const ConnectGuide: React.FC<{ lanUrl: string | null }> = ({ lanUrl }) => {
  const [hasApk, setHasApk] = useState(false);
  useEffect(() => {
    fetch('/api/info')
      .then((r) => (r.ok ? r.json() : null))
      .then((info: { downloads?: { tvApk?: boolean } } | null) => setHasApk(Boolean(info?.downloads?.tvApk)))
      .catch(() => {});
  }, []);

  if (!lanUrl) {
    return <p className="text-sm text-warn">This PC isn&apos;t on a network yet. Connect it to the same Wi-Fi as your TV.</p>;
  }
  return (
    <div className="grid gap-6 sm:grid-cols-2 text-sm text-muted leading-relaxed">
      <section className="flex flex-col gap-3">
        <h3 className="text-base font-semibold text-fg">Android TV or Google TV</h3>
        <p className="flex-1">
          Install the free <strong className="text-fg">Downloader</strong> app from the Play Store, then open this address in
          it. After that, just open Uv Link on the TV.
        </p>
        <CopyAddress value={hasApk ? `${lanUrl}/tv.apk` : RELEASE_APK} label="Copy the TV app address" testId="tv-apk-url" />
      </section>
      <section className="flex flex-col gap-3">
        <h3 className="text-base font-semibold text-fg">Samsung, LG or any other screen</h3>
        <p className="flex-1">
          Open this address in its web browser. It works on phones, tablets and laptops too, and there&apos;s nothing to
          install.
        </p>
        <CopyAddress value={lanUrl} label="Copy the TV address" testId="tv-url" />
      </section>
    </div>
  );
};
