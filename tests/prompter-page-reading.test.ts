// The talent display reports which character sits on its reading marker
// (src/main/prompter/page.ts → src/main/prompter/reading.ts). jsdom has no
// layout engine, so each test fakes one: a line holds 20 characters and is
// 50px tall, and every paragraph starts a new line, which is what a real
// browser does with the page's <p> blocks.
import { describe, it, expect } from 'vitest';
import { JSDOM, VirtualConsole } from 'jsdom';
import { PROMPTER_PAGE_HTML } from '../src/main/prompter/page';

const CHARS_PER_LINE = 20;
const LINE_PX = 50;

/** "w00 w01 … w19", 79 characters: four 20-character lines in the fake layout. */
function words(from: number, to: number): string {
  const out: string[] = [];
  for (let i = from; i <= to; i++) out.push('w' + String(i).padStart(2, '0'));
  return out.join(' ');
}
const SCRIPT = words(0, 19) + '\n\n' + words(20, 39);

interface Booted {
  dialled: string[];
  sent: Array<{ type: string; charIndex: number; scriptLength: number }>;
  window: JSDOM['window'];
}

function boot(opts: { query?: string; offset?: number; script?: string } = {}): Booted {
  const dialled: string[] = [];
  const sent: Booted['sent'] = [];
  const script = opts.script ?? SCRIPT;
  const prompter = {
    script,
    scrolling: false,
    speed: 0,
    offset: opts.offset ?? 0,
    startedAt: null,
    fontSize: 72,
    lineHeight: 1.4,
    sidePadding: 6,
    textAlign: 'left',
    markerPosition: 38,
    markerVisible: true,
    mirrorX: false,
    mirrorY: false,
  };

  const dom = new JSDOM(PROMPTER_PAGE_HTML, {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    url: 'http://pconair.test/prompter/' + (opts.query ?? ''),
    virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      const w = window as unknown as Record<string, unknown>;
      w.fetch = async () => ({ json: async () => ({ prompter, serverNow: Date.now() }) });
      w.WebSocket = class {
        readyState = 1;
        onopen: (() => void) | null = null;
        onmessage: unknown = null;
        onclose: unknown = null;
        onerror: unknown = null;
        constructor(url: string) {
          dialled.push(url);
          setTimeout(() => this.onopen && this.onopen(), 0);
        }
        send(data: string) {
          sent.push(JSON.parse(data));
        }
        close() {}
      };

      // Fake layout: a range's line number counts the lines of every earlier
      // paragraph, then 20 characters per line within its own paragraph.
      window.Range.prototype.getBoundingClientRect = function (this: Range) {
        const p = this.startContainer.parentElement as HTMLElement;
        const container = p.parentElement as HTMLElement;
        let line = 0;
        for (const sibling of Array.from(container.children)) {
          if (sibling === p) break;
          line += Math.ceil((sibling.textContent ?? '').length / CHARS_PER_LINE);
        }
        line += Math.floor(this.startOffset / CHARS_PER_LINE);
        const top = line * LINE_PX;
        return { top, bottom: top + 40, left: 0, right: 0, width: 0, height: 40, x: 0, y: top } as DOMRect;
      };
    },
  });

  // Tall enough that the stored offset is never clamped by maxScroll.
  Object.defineProperty(dom.window.document.getElementById('script'), 'scrollHeight', { value: 100000 });
  return { dialled, sent, window: dom.window };
}

async function firstReport(b: Booted) {
  const deadline = Date.now() + 3000;
  while (b.sent.length === 0) {
    if (Date.now() > deadline) throw new Error('page never reported a reading position');
    await new Promise((r) => setTimeout(r, 20));
  }
  return b.sent[0];
}

// The marker sits at 38% of jsdom's 768px viewport (291.84px). Text hangs
// below the rule, so the reading line is the first line whose bottom (top +
// 40px in the fake layout) is below offset + 291.84px.
describe('prompter page reading position', () => {
  it('opts into reporting on its WebSocket', async () => {
    const b = boot();
    await firstReport(b);
    expect(b.dialled[0]).toBe('ws://pconair.test/ws?graphics=1&reading=1');
    b.window.close();
  });

  it('reports the start of the line on the marker, counted in script characters', async () => {
    const b = boot({ offset: 0 });
    const r = await firstReport(b);
    // Line 5 (250–290px) is wholly above 291.84px; line 6 (300–340px) is the
    // reading line: the third line of paragraph two, which starts at w30.
    expect(r.type).toBe('prompter_reading');
    expect(r.scriptLength).toBe(SCRIPT.length);
    expect(SCRIPT.slice(r.charIndex, r.charIndex + 3)).toBe('w30');
    b.window.close();
  });

  it('accounts for the paragraph break when the script has scrolled', async () => {
    const b = boot({ offset: 50 });
    const r = await firstReport(b);
    // Rule at 341.84px: line 6 ends at 340, so line 7 (w35) is read. Getting
    // w35 right means the "\n\n" between paragraphs was counted.
    expect(SCRIPT.slice(r.charIndex, r.charIndex + 3)).toBe('w35');
    b.window.close();
  });

  it('reads the last line once every line has scrolled past the marker', async () => {
    const b = boot({ offset: 0, script: words(0, 3) });
    const r = await firstReport(b);
    expect(r.charIndex).toBe(0);
    b.window.close();
  });

  it('marks itself primary with ?primary=1', async () => {
    const b = boot({ query: '?primary=1' });
    await firstReport(b);
    expect(b.dialled[0]).toBe('ws://pconair.test/ws?graphics=1&reading=1&primary=1');
    b.window.close();
  });

  it('never reports with ?reading=0', async () => {
    const b = boot({ query: '?reading=0' });
    await new Promise((r) => setTimeout(r, 400));
    expect(b.dialled[0]).toBe('ws://pconair.test/ws?graphics=1');
    expect(b.sent).toHaveLength(0);
    b.window.close();
  });
});
