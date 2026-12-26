import type { ChromiumRuntime } from './types.ts';

export interface ManualInputEvent {
  type: string;
  x?: number;
  y?: number;
  button?: 'left' | 'right' | 'middle';
  deltaX?: number;
  deltaY?: number;
  text?: string;
  key?: string;
  clickCount?: number;
}

export function coalesceManualEventIntoQueue(queue: ManualInputEvent[], ev: ManualInputEvent): void {
  const last = queue[queue.length - 1];
  if (ev.type === 'mouse_move' && last?.type === 'mouse_move') {
    last.x = ev.x;
    last.y = ev.y;
    return;
  }
  if (ev.type === 'wheel' && last?.type === 'wheel') {
    last.x = typeof ev.x === 'number' ? ev.x : last.x;
    last.y = typeof ev.y === 'number' ? ev.y : last.y;
    last.deltaX = (last.deltaX || 0) + (typeof ev.deltaX === 'number' ? ev.deltaX : 0);
    last.deltaY = (last.deltaY || 0) + (typeof ev.deltaY === 'number' ? ev.deltaY : 0);
    return;
  }
  if (ev.type === 'insert_text' && last?.type === 'insert_text') {
    last.text = `${last.text || ''}${ev.text || ''}`;
    return;
  }
  queue.push({ ...ev });
}

export class ManualInputDispatcher {
  private manualPendingEvents: ManualInputEvent[] = [];
  private manualFlushPromise: Promise<void> | null = null;
  private manualButtonsMask = 0;

  constructor(private readonly runtime: ChromiumRuntime) {}

  private enqueueManualEvent(ev: ManualInputEvent): void {
    coalesceManualEventIntoQueue(this.manualPendingEvents, ev);
  }

  private async executeSingleManualEvent(ev: ManualInputEvent): Promise<void> {
    if (!this.runtime.context) await this.runtime.init();
    const page = this.runtime.pages.get(this.runtime.activePageId) || (await this.runtime.getActivePage());
    if (!page || page.isClosed()) return;

    const vp = page.viewportSize() || { width: 1280, height: 800 };
    const clampX = (raw?: number) =>
      Math.max(0, Math.min(vp.width - 1, Math.round(typeof raw === 'number' && Number.isFinite(raw) ? raw : vp.width / 2)));
    const clampY = (raw?: number) =>
      Math.max(0, Math.min(vp.height - 1, Math.round(typeof raw === 'number' && Number.isFinite(raw) ? raw : vp.height / 2)));
    const btn: 'left' | 'right' | 'middle' =
      ev.button === 'right' || ev.button === 'middle' ? ev.button : 'left';
    const btnBit = btn === 'left' ? 1 : btn === 'right' ? 2 : 4;
    const clickCount = Math.max(1, Math.min(3, Math.round(Number(ev.clickCount) || 1)));

    let cdp: any = null;
    try {
      cdp = await this.runtime.getCDPSession(page);
    } catch {}

    switch (ev.type) {
      case 'mouse_move': {
        const x = clampX(ev.x);
        const y = clampY(ev.y);
        const activeButton =
          this.manualButtonsMask & 1
            ? 'left'
            : this.manualButtonsMask & 2
            ? 'right'
            : this.manualButtonsMask & 4
            ? 'middle'
            : 'none';
        if (cdp) {
          await cdp
            .send('Input.dispatchMouseEvent', {
              type: 'mouseMoved',
              x,
              y,
              button: activeButton,
              buttons: this.manualButtonsMask,
            })
            .catch(() => page.mouse.move(x, y));
        } else {
          await page.mouse.move(x, y).catch(() => {});
        }
        break;
      }
      case 'mouse_down': {
        const x = clampX(ev.x);
        const y = clampY(ev.y);
        this.manualButtonsMask |= btnBit;
        if (cdp) {
          await cdp
            .send('Input.dispatchMouseEvent', {
              type: 'mousePressed',
              x,
              y,
              button: btn,
              buttons: this.manualButtonsMask,
              clickCount,
            })
            .catch(async () => {
              await page.mouse.move(x, y).catch(() => {});
              await page.mouse.down({ button: btn, clickCount }).catch(() => {});
            });
        } else {
          await page.mouse.move(x, y).catch(() => {});
          await page.mouse.down({ button: btn, clickCount }).catch(() => {});
        }
        break;
      }
      case 'mouse_up': {
        const x = clampX(ev.x);
        const y = clampY(ev.y);
        this.manualButtonsMask &= ~btnBit;
        if (cdp) {
          await cdp
            .send('Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              x,
              y,
              button: btn,
              buttons: this.manualButtonsMask,
              clickCount,
            })
            .catch(async () => {
              await page.mouse.move(x, y).catch(() => {});
              await page.mouse.up({ button: btn, clickCount }).catch(() => {});
            });
        } else {
          await page.mouse.move(x, y).catch(() => {});
          await page.mouse.up({ button: btn, clickCount }).catch(() => {});
        }
        this.runtime.invalidateStateCache();
        break;
      }
      case 'click': {
        const x = clampX(ev.x);
        const y = clampY(ev.y);
        if (cdp) {
          await cdp
            .send('Input.dispatchMouseEvent', {
              type: 'mousePressed',
              x,
              y,
              button: btn,
              buttons: btnBit,
              clickCount,
            })
            .catch(() => {});
          await cdp
            .send('Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              x,
              y,
              button: btn,
              buttons: 0,
              clickCount,
            })
            .catch(() => {});
        } else {
          await page.mouse.click(x, y, { button: btn, clickCount }).catch(() => {});
        }
        this.runtime.invalidateStateCache();
        break;
      }
      case 'dblclick': {
        const x = clampX(ev.x);
        const y = clampY(ev.y);
        if (cdp) {
          for (let i = 1; i <= 2; i++) {
            await cdp
              .send('Input.dispatchMouseEvent', {
                type: 'mousePressed',
                x,
                y,
                button: 'left',
                buttons: 1,
                clickCount: i,
              })
              .catch(() => {});
            await cdp
              .send('Input.dispatchMouseEvent', {
                type: 'mouseReleased',
                x,
                y,
                button: 'left',
                buttons: 0,
                clickCount: i,
              })
              .catch(() => {});
          }
        } else {
          await page.mouse.dblclick(x, y).catch(() => {});
        }
        this.runtime.invalidateStateCache();
        break;
      }
      case 'wheel': {
        const x = clampX(ev.x);
        const y = clampY(ev.y);
        const dx =
          typeof ev.deltaX === 'number' && Number.isFinite(ev.deltaX)
            ? Math.max(-2400, Math.min(2400, Math.round(ev.deltaX)))
            : 0;
        const dy =
          typeof ev.deltaY === 'number' && Number.isFinite(ev.deltaY)
            ? Math.max(-2400, Math.min(2400, Math.round(ev.deltaY)))
            : 0;
        if (dx === 0 && dy === 0) break;

        let sentViaCdp = false;
        if (cdp) {
          try {
            await cdp.send('Input.dispatchMouseEvent', {
              type: 'mouseWheel',
              x,
              y,
              deltaX: dx,
              deltaY: dy,
              modifiers: 0,
            });
            sentViaCdp = true;
          } catch {
            try {
              const freshCdp = await this.runtime.getCDPSession(page, true);
              await freshCdp.send('Input.dispatchMouseEvent', {
                type: 'mouseWheel',
                x,
                y,
                deltaX: dx,
                deltaY: dy,
                modifiers: 0,
              });
              sentViaCdp = true;
            } catch {}
          }
        }
        if (!sentViaCdp) {
          await page.mouse.move(x, y).catch(() => {});
          await page.mouse.wheel(dx, dy).catch(() => {});
        }
        this.runtime.invalidateStateCache();
        break;
      }
      case 'insert_text': {
        const txt = typeof ev.text === 'string' ? ev.text : '';
        if (txt) {
          if (cdp) {
            await cdp.send('Input.insertText', { text: txt }).catch(() => page.keyboard.insertText(txt));
          } else {
            await page.keyboard.insertText(txt).catch(() => {});
          }
          this.runtime.invalidateStateCache();
        }
        break;
      }
      case 'key_press': {
        const k = typeof ev.key === 'string' ? ev.key.trim() : '';
        if (k) {
          await page.keyboard.press(k).catch(() => {});
          this.runtime.invalidateStateCache();
        }
        break;
      }
      case 'clear_input': {
        await page.keyboard.press('Control+a').catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
        this.runtime.invalidateStateCache();
        break;
      }
    }
  }

  // Zero-overhead manual user interaction path: coalesced & dispatched directly via CDP without AX/state extraction
  public dispatchManualInput(input: ManualInputEvent & { events?: Array<Record<string, any>> }): Promise<void> {
    if (input.type === 'batch' && Array.isArray(input.events)) {
      for (const item of input.events) {
        if (item && typeof item.type === 'string') {
          this.enqueueManualEvent(item as ManualInputEvent);
        }
      }
    } else if (typeof input.type === 'string') {
      this.enqueueManualEvent(input);
    }

    if (!this.manualFlushPromise) {
      this.manualFlushPromise = (async () => {
        try {
          while (this.manualPendingEvents.length > 0) {
            const next = this.manualPendingEvents.shift();
            if (!next) continue;
            await this.executeSingleManualEvent(next).catch(() => {});
          }
        } finally {
          this.manualFlushPromise = null;
          if (this.manualPendingEvents.length > 0) {
            void this.dispatchManualInput({ type: 'noop' });
          }
        }
      })();
    }

    return this.manualFlushPromise;
  }
}
