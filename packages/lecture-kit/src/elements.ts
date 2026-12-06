import type { LectureFormat } from '@knowsis/core';
import type { LecturePlayer } from './players.ts';

const clock = (seconds: number) => {
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, Math.floor(seconds) % 60];
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s).padStart(2, '0')}`;
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

/**
 * A part of one lecture. Set `lecture` to show it, and `player` so its times seek. It has no shadow root, so the page's
 * own styles reach every element in it.
 */
abstract class LectureElement extends HTMLElement {
  #lecture: LectureFormat | undefined;
  #player: LecturePlayer | undefined;
  #stop: (() => void) | undefined;

  get lecture() {
    return this.#lecture;
  }
  set lecture(lecture: LectureFormat | undefined) {
    this.#lecture = lecture;
    this.lang = lecture?.source.language ?? '';
    this.replaceChildren(...(lecture ? this.draw(lecture) : []));
    if (this.#player) this.#mark(this.#player.currentTime());
  }

  get player() {
    return this.#player;
  }
  set player(player: LecturePlayer | undefined) {
    this.#player = player;
    this.#listen();
  }

  connectedCallback() {
    this.#listen();
  }
  disconnectedCallback() {
    this.#stop?.();
    this.#stop = undefined;
  }

  protected abstract draw(lecture: LectureFormat): Node[];

  /** A button that seeks to `start`, showing the time and then `text`. */
  protected seeks(start: number, text = ''): HTMLButtonElement {
    const button = el('button', { type: 'button', onclick: () => this.#player?.seek(start) }, el('time', {}, clock(start)));
    if (text) button.append(' ', el('span', {}, text));
    return button;
  }

  /** A list whose current row, the last one that has started, carries aria-current as the video plays. */
  protected timeline(rows: { start: number; text: string }[]): Node[] {
    return [el('ol', {}, ...rows.map(({ start, text }) => {
      const button = this.seeks(start, text);
      button.dataset.start = String(start);
      return el('li', {}, button);
    }))];
  }

  #listen() {
    this.#stop?.();
    this.#stop = this.isConnected ? this.#player?.onTime((seconds) => this.#mark(seconds)) : undefined;
    if (this.isConnected && this.#player) this.#mark(this.#player.currentTime());
  }

  #mark(seconds: number) {
    const rows = [...this.querySelectorAll<HTMLElement>('[data-start]')];
    const current = rows.findLast((row) => Number(row.dataset.start) <= seconds);
    if (current?.ariaCurrent) return;
    for (const row of rows) row.ariaCurrent = row === current ? 'true' : null;
  }
}

export class KnowsisTranscript extends LectureElement {
  protected draw(lecture: LectureFormat) {
    return this.timeline(lecture.segments);
  }
}

export class KnowsisChapters extends LectureElement {
  protected draw(lecture: LectureFormat) {
    return this.timeline(lecture.chapters.map(({ start, title }) => ({ start, text: title })));
  }
}

export class KnowsisSummary extends LectureElement {
  protected draw({ summary }: LectureFormat) {
    const bullets = summary.bullets.map(({ text, start }) => el('li', {}, start === undefined ? text : this.seeks(start, text)));
    return [el('p', {}, summary.overview), el('ul', {}, ...bullets)];
  }
}

export class KnowsisQuiz extends LectureElement {
  protected draw(lecture: LectureFormat) {
    return [el('ol', {}, ...lecture.quiz.map(({ item, anchor }) => {
      // Pressing the explanation plays the moment the lecture teaches it.
      const explanation = el('p', { hidden: true }, this.seeks(anchor.start, item.explanation));
      // A question with no options shows its answer on request.
      const options = item.options?.map((text, i) => ({ text, right: 'ABCDE'[i] === item.answer })) ?? [{ text: 'Show the answer', right: true }];
      const buttons = options.map(({ text, right }) => {
        const button = el('button', {
          type: 'button',
          onclick: () => {
            button.className = right ? 'right' : 'wrong';
            if (!item.options) button.textContent = item.answer;
            if (right) explanation.hidden = false;
          },
        }, text);
        return button;
      });
      return el('li', {}, el('p', {}, item.stem), ...buttons, explanation);
    }))];
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'knowsis-transcript': KnowsisTranscript;
    'knowsis-chapters': KnowsisChapters;
    'knowsis-summary': KnowsisSummary;
    'knowsis-quiz': KnowsisQuiz;
  }
}

const ELEMENTS = { 'knowsis-transcript': KnowsisTranscript, 'knowsis-chapters': KnowsisChapters, 'knowsis-summary': KnowsisSummary, 'knowsis-quiz': KnowsisQuiz };
// Two copies of the kit on one page, or a dev server's reload, must not define a name twice.
for (const [name, element] of Object.entries(ELEMENTS)) if (!customElements.get(name)) customElements.define(name, element);
