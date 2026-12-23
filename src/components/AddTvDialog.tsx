import React from 'react';
import { ConnectGuide } from './ConnectGuide';
import { Dialog, quietButton } from './ui';

interface AddTvDialogProps {
  lanUrl: string | null;
  onClose: () => void;
  onUseThisScreen: () => void;
}

export const AddTvDialog: React.FC<AddTvDialogProps> = ({ lanUrl, onClose, onUseThisScreen }) => (
  <Dialog title="Add a TV" onClose={onClose} width="max-w-3xl" testId="add-tv-dialog">
    <ConnectGuide lanUrl={lanUrl} />
    <p className="mt-4 text-sm text-muted">The TV must be on the same Wi-Fi as this PC. It appears in the list by itself.</p>

    <div className="mt-6 pt-6 border-t border-line grid gap-6 sm:grid-cols-2 text-sm text-muted leading-relaxed">
      <section>
        <h3 className="text-base font-semibold text-fg mb-2">From an iPhone or iPad</h3>
        <p>
          Open Uv Link on an Android TV. On the iPhone, open Control Center, tap{' '}
          <strong className="text-fg">Screen Mirroring</strong> and choose the TV. No PC needed.
        </p>
      </section>
      <section>
        <h3 className="text-base font-semibold text-fg mb-2">Use this screen as a TV</h3>
        <p className="mb-3">Show a cast in this window, for example to try Uv Link without a TV.</p>
        <button type="button" onClick={onUseThisScreen} className={`${quietButton} px-4 py-2`}>
          Use this screen
        </button>
      </section>
    </div>
  </Dialog>
);
