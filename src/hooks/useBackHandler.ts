import { useEffect, useRef } from 'react';
import {
  getNavigationState,
  isOverlayRegistered,
  popOverlay,
  pushOverlay,
  subscribeNavigation,
} from '../lib/navigation.ts';

/**
 * Registers an in-page sheet, modal, submenu, lightbox, or sub-tab with the browser
 * history stack so pressing the device/browser Back button cleanly closes the active UI layer.
 */
export function useBackHandler(overlayId: string, isOpen: boolean, onClose: () => void): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!isOpen) return;

    let closing = false;
    const closer = () => {
      closing = true;
      onCloseRef.current();
    };
    const ownerPath = getNavigationState().currentPath;
    pushOverlay(overlayId, closer);

    // Opening another screen (navigateTo) drops every overlay from the Back stack, but this view can
    // still be open underneath (e.g. Archived -> open a chat -> Back). When the user returns to the
    // screen that owns it, register it again so the next Back closes it instead of exiting the app.
    const unsubscribe = subscribeNavigation((snap) => {
      if (!closing && snap.currentPath === ownerPath && !isOverlayRegistered(overlayId)) {
        pushOverlay(overlayId, closer);
      }
    });

    return () => {
      unsubscribe();
      popOverlay(overlayId);
    };
  }, [overlayId, isOpen]);
}
