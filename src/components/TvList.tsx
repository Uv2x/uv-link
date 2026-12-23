import React from 'react';
import { Check, Tv } from 'lucide-react';
import type { LiveReceiver } from '../shared/protocol';

interface TvListProps {
  receivers: LiveReceiver[];
  selectedId: string;
  /** The TV this PC is casting to right now. */
  castingId: string | null;
  disabled: boolean;
  onSelect: (id: string) => void;
}

/** The TVs that are online, as one radio group. */
export const TvList: React.FC<TvListProps> = ({ receivers, selectedId, castingId, disabled, onSelect }) => {
  if (receivers.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-line px-4 py-5 text-sm text-muted" data-testid="no-receivers">
        No TV yet. It appears here as soon as Uv Link is open on it.
      </div>
    );
  }
  return (
    <div role="radiogroup" aria-label="Cast to" className="grid gap-2" data-testid="tv-list">
      {receivers.map((tv) => {
        const selected = tv.id === selectedId;
        const inUse = tv.status === 'streaming' && tv.id !== castingId;
        return (
          <label
            key={tv.id}
            className={`flex items-center gap-3 rounded-xl border px-4 py-3 transition-colors ${
              selected ? 'border-accent bg-accent/10' : 'border-line hover:border-muted'
            } ${disabled && !selected ? 'opacity-50' : ''}`}
          >
            <input
              type="radio"
              name="tv"
              value={tv.id}
              checked={selected}
              disabled={disabled}
              onChange={() => onSelect(tv.id)}
              className="sr-only"
            />
            <Tv className={`w-5 h-5 shrink-0 ${selected ? 'text-accent' : 'text-muted'}`} />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold truncate" title={tv.name}>
                {tv.name}
              </span>
              <span className="block text-sm text-muted truncate">
                {tv.device} at {tv.ip}
                {inUse && ', in use'}
              </span>
            </span>
            {selected && <Check className="w-4 h-4 text-accent shrink-0" />}
          </label>
        );
      })}
    </div>
  );
};
