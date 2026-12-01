import { useEffect, useState } from 'react';

// Keep the most recent failed capture in memory for a user-initiated download.
// Revoke its URL when replaced, when another take starts, or when the view closes.
export function useRecoveryAudio() {
  const [recoveryUrl, setRecoveryUrl] = useState('');
  useEffect(() => () => {
    if (recoveryUrl) URL.revokeObjectURL(recoveryUrl);
  }, [recoveryUrl]);
  return {
    recoveryUrl,
    retainAudio: (blob: Blob) => setRecoveryUrl(URL.createObjectURL(blob)),
    clearAudio: () => setRecoveryUrl(''),
  };
}
