import { useEffect, useRef, useState } from 'react';

export function useFullscreen() {
  const ref = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);

  useEffect(() => {
    const handleFullscreenChange = () => setFull(document.fullscreenElement === ref.current && !!ref.current);
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
  }, []);

  useEffect(() => {
    if (!full || document.fullscreenElement) return;
    // Fallback overlay: Esc leaves fullscreen instead of closing the modal.
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); setFull(false); }
    };
    window.addEventListener('keydown', handleEscape, true);
    return () => window.removeEventListener('keydown', handleEscape, true);
  }, [full]);

  async function toggleFull() {
    if (full) {
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
      setFull(false);
      return;
    }
    const el = ref.current;
    if (el?.requestFullscreen) {
      try { await el.requestFullscreen(); return; } catch { /* fall through to the overlay */ }
    }
    setFull(true);
  }

  return { ref, full, toggleFull };
}
