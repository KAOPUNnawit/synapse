import { readFileSync } from 'node:fs';
import { LectureFormat } from '@knowsis/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { videoJsPlayer, youTubePlayer } from './players.ts';

afterEach(() => vi.useRealTimers());

describe('the video.js adapter', () => {
  it('reads, seeks and follows the player, even when the browser refuses to play', async () => {
    let time: number | undefined;
    const listeners = new Set<() => void>();
    const player = videoJsPlayer({
      currentTime: (seconds) => (seconds === undefined ? time : (time = seconds)),
      play: () => Promise.reject(new Error('NotAllowedError')),
      on: (_, callback) => void listeners.add(callback),
      off: (_, callback) => void listeners.delete(callback),
    });
    expect(player.currentTime()).toBe(0);
    player.seek(905);
    expect(player.currentTime()).toBe(905);

    const seen: number[] = [];
    const stop = player.onTime((seconds) => seen.push(seconds));
    for (const tick of listeners) tick();
    stop();
    expect(seen).toEqual([905]);
    expect(listeners.size).toBe(0);
  });
});

describe('the YouTube adapter', () => {
  it('seeks and plays, and reports the time until it is stopped', () => {
    vi.useFakeTimers();
    let time = 0;
    const playVideo = vi.fn();
    const player = youTubePlayer({ getCurrentTime: () => time, seekTo: (seconds) => (time = seconds), playVideo });
    const seen: number[] = [];
    const stop = player.onTime((seconds) => seen.push(seconds));
    player.seek(60);
    expect(playVideo).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(250);
    stop();
    vi.advanceTimersByTime(1000);
    expect(seen).toEqual([60]);
  });
});

it('the starter’s lecture is a valid Lecture Format file', () => {
  LectureFormat.parse(JSON.parse(readFileSync(new URL('../examples/html/lecture.json', import.meta.url), 'utf8')));
});
