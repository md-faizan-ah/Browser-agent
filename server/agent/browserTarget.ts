import { chromiumManager } from '../../chromiumManager.ts';
import { extensionManager } from '../../extensionManager.ts';

/**
 * Determine the active browser target (Local Firefox via Extension vs Cloud Chromium).
 */
export function getActiveBrowserManager() {
  if (extensionManager.getActiveTarget() === 'extension' && extensionManager.isConnected()) {
    return extensionManager;
  }
  return chromiumManager;
}
