import React, { useState } from 'react';
import type { PacketLogItem } from '../shared/protocol';

/** What the Uv Link server relayed between this PC and the TVs (newest first). */
export const ConnectionLog: React.FC<{ entries: PacketLogItem[] }> = ({ entries }) => {
  const [filter, setFilter] = useState('');
  const query = filter.trim().toLowerCase();
  const shown = query ? entries.filter((e) => `${e.type} ${e.summary} ${e.direction}`.toLowerCase().includes(query)) : entries;

  return (
    <section aria-label="Connection log">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <h3 className="text-sm font-semibold">Connection log</h3>
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          aria-label="Filter the log"
          placeholder="Filter, e.g. STALL"
          className="bg-ink border border-line rounded-lg px-3 py-1.5 text-sm text-fg placeholder:text-muted w-52"
        />
      </div>
      {shown.length === 0 ? (
        <p className="text-sm text-muted">{entries.length === 0 ? 'Nothing yet. TVs joining and casts starting show up here.' : 'No entries match.'}</p>
      ) : (
        <ol className="max-h-60 overflow-y-auto font-mono text-xs" data-testid="connection-log">
          {shown.map((e) => (
            <li key={e.id} className="grid grid-cols-[6.5rem_7rem_9rem_1fr] gap-3 py-1.5">
              <span className="text-muted tabular-nums">{e.timestamp}</span>
              <span className="text-muted truncate">{e.direction}</span>
              <span className="text-accent truncate">{e.type}</span>
              <span className="min-w-0 break-words">{e.summary}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
};
