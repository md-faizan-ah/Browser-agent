import type { LlmStreamDelta } from './types.ts';

/**
 * Incrementally extracts readable "agent_text" (and optional JSON "thought" + <think>...</think>)
 * from streaming tokens without exposing raw JSON syntax to the UI.
 */
export class ThinkAndJsonStreamParser {
  private onDelta?: (delta: LlmStreamDelta) => void;
  private emitJsonThought: boolean;
  private hasNativeThinking = false;
  private insideThinkTag = false;
  private tagHold = '';

  // JSON incremental state
  private depth = 0;
  private inString = false;
  private escaped = false;
  private unicodeRemaining = 0;
  private unicodeHex = '';
  private expectingKey = false;
  private expectingColon = false;
  private expectingValue = false;
  private capturingKey = false;
  private capturedKey = '';
  private activeField: 'thought' | 'agent_text' | null = null;

  constructor(options?: {
    onDelta?: (delta: LlmStreamDelta) => void;
    emitJsonThought?: boolean;
  }) {
    this.onDelta = options?.onDelta;
    this.emitJsonThought = options?.emitJsonThought !== false;
  }

  public markNativeThinkingSeen() {
    this.hasNativeThinking = true;
  }

  private feedJsonText(chunk: string) {
    if (!this.onDelta || !chunk) return;
    let outThinking = '';
    let outAgentText = '';

    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];

      if (this.inString) {
        if (this.unicodeRemaining > 0) {
          this.unicodeHex += ch;
          this.unicodeRemaining--;
          if (this.unicodeRemaining === 0) {
            const code = parseInt(this.unicodeHex, 16);
            const decoded = Number.isFinite(code) ? String.fromCharCode(code) : '';
            if (this.capturingKey) this.capturedKey += decoded;
            else if (this.activeField === 'agent_text') outAgentText += decoded;
            else if (this.activeField === 'thought' && this.emitJsonThought && !this.hasNativeThinking) {
              outThinking += decoded;
            }
            this.unicodeHex = '';
          }
          continue;
        }

        if (this.escaped) {
          this.escaped = false;
          let decoded = ch;
          if (ch === 'n') decoded = '\n';
          else if (ch === 'r') decoded = '\r';
          else if (ch === 't') decoded = '\t';
          else if (ch === 'b') decoded = '\b';
          else if (ch === 'f') decoded = '\f';
          else if (ch === 'u') {
            this.unicodeRemaining = 4;
            this.unicodeHex = '';
            continue;
          }
          if (this.capturingKey) this.capturedKey += decoded;
          else if (this.activeField === 'agent_text') outAgentText += decoded;
          else if (this.activeField === 'thought' && this.emitJsonThought && !this.hasNativeThinking) {
            outThinking += decoded;
          }
          continue;
        }

        if (ch === '\\') {
          this.escaped = true;
          continue;
        }

        if (ch === '"') {
          this.inString = false;
          if (this.capturingKey) {
            this.capturingKey = false;
            this.expectingColon = true;
          }
          this.activeField = null;
          continue;
        }

        if (this.capturingKey) {
          this.capturedKey += ch;
        } else if (this.activeField === 'agent_text') {
          outAgentText += ch;
        } else if (this.activeField === 'thought' && this.emitJsonThought && !this.hasNativeThinking) {
          outThinking += ch;
        }
        continue;
      }

      // Outside JSON string
      if (ch === '"') {
        this.inString = true;
        if (this.depth === 1 && this.expectingKey) {
          this.capturingKey = true;
          this.capturedKey = '';
          this.expectingKey = false;
        } else if (this.depth === 1 && this.expectingValue) {
          this.expectingValue = false;
          if (this.capturedKey === 'agent_text') this.activeField = 'agent_text';
          else if (this.capturedKey === 'thought') this.activeField = 'thought';
          else this.activeField = null;
        }
        continue;
      }

      if (ch === '{') {
        if (this.depth === 1 && this.expectingValue) {
          this.expectingValue = false;
        }
        this.depth++;
        if (this.depth === 1) {
          this.expectingKey = true;
          this.expectingColon = false;
          this.expectingValue = false;
          this.capturedKey = '';
        }
        continue;
      }

      if (ch === '}') {
        this.depth = Math.max(0, this.depth - 1);
        continue;
      }

      if (ch === '[') {
        if (this.depth === 1 && this.expectingValue) {
          this.expectingValue = false;
        }
        this.depth++;
        continue;
      }

      if (ch === ']') {
        this.depth = Math.max(0, this.depth - 1);
        continue;
      }

      if (this.depth === 1) {
        if (ch === ':' && this.expectingColon) {
          this.expectingColon = false;
          this.expectingValue = true;
        } else if (ch === ',') {
          this.expectingKey = true;
          this.expectingColon = false;
          this.expectingValue = false;
          this.capturedKey = '';
        }
      }
    }

    if (outThinking) {
      this.onDelta({ kind: 'thinking', text: outThinking });
    }
    if (outAgentText) {
      this.onDelta({ kind: 'agent_text', text: outAgentText });
    }
  }

  public push(text: string): string {
    if (!text) return '';
    let input = this.tagHold + text;
    this.tagHold = '';
    let extractedThink = '';

    while (input.length > 0) {
      if (this.insideThinkTag) {
        const closeIdx = input.toLowerCase().indexOf('</think>');
        if (closeIdx !== -1) {
          const slice = input.slice(0, closeIdx);
          if (slice) {
            this.hasNativeThinking = true;
            extractedThink += slice;
            this.onDelta?.({ kind: 'thinking', text: slice });
          }
          this.insideThinkTag = false;
          input = input.slice(closeIdx + 8);
          continue;
        }
        // Hold trailing partial '</think' prefix if any
        const lastLt = input.lastIndexOf('<');
        if (lastLt !== -1 && input.length - lastLt < 8 && '</think>'.startsWith(input.slice(lastLt).toLowerCase())) {
          const safe = input.slice(0, lastLt);
          if (safe) {
            this.hasNativeThinking = true;
            extractedThink += safe;
            this.onDelta?.({ kind: 'thinking', text: safe });
          }
          this.tagHold = input.slice(lastLt);
          break;
        }
        this.hasNativeThinking = true;
        extractedThink += input;
        this.onDelta?.({ kind: 'thinking', text: input });
        break;
      } else {
        const openIdx = input.toLowerCase().indexOf('<think>');
        if (openIdx !== -1) {
          const before = input.slice(0, openIdx);
          if (before) this.feedJsonText(before);
          this.insideThinkTag = true;
          input = input.slice(openIdx + 7);
          continue;
        }
        const lastLt = input.lastIndexOf('<');
        if (lastLt !== -1 && input.length - lastLt < 7 && '<think>'.startsWith(input.slice(lastLt).toLowerCase())) {
          const safe = input.slice(0, lastLt);
          if (safe) this.feedJsonText(safe);
          this.tagHold = input.slice(lastLt);
          break;
        }
        this.feedJsonText(input);
        break;
      }
    }

    return extractedThink;
  }

  public flush(): string {
    if (!this.tagHold) return '';
    const rem = this.tagHold;
    this.tagHold = '';
    if (this.insideThinkTag) {
      this.hasNativeThinking = true;
      this.onDelta?.({ kind: 'thinking', text: rem });
      return rem;
    }
    this.feedJsonText(rem);
    return '';
  }
}
