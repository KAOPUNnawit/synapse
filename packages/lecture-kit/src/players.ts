/** What the components need from a video player. Write these three methods to support another one. */
export interface LecturePlayer {
  currentTime(): number;
  seek(seconds: number): void;
  /** Calls back as the video plays; returns a function that stops it. */
  onTime(callback: (seconds: number) => void): () => void;
}

/** An HTML5 video or audio element, or a player that gives you one, such as video.js 10. */
export function mediaPlayer(media: HTMLMediaElement): LecturePlayer {
  return {
    currentTime: () => media.currentTime,
    seek(seconds) {
      media.currentTime = seconds;
      // A browser may refuse to start playing; the video has still moved.
      void media.play().catch(() => {});
    },
    onTime(callback) {
      const tick = () => callback(media.currentTime);
      media.addEventListener('timeupdate', tick);
      return () => media.removeEventListener('timeupdate', tick);
    },
  };
}

/** The part of a video.js 7 or 8 player that the adapter uses. */
export interface VideoJs {
  currentTime(seconds?: number): number | undefined;
  play(): Promise<unknown> | undefined;
  on(event: 'timeupdate', callback: () => void): void;
  off(event: 'timeupdate', callback: () => void): void;
}

export function videoJsPlayer(player: VideoJs): LecturePlayer {
  const now = () => player.currentTime() ?? 0;
  return {
    currentTime: now,
    seek(seconds) {
      player.currentTime(seconds);
      void player.play()?.catch(() => {});
    },
    onTime(callback) {
      const tick = () => callback(now());
      player.on('timeupdate', tick);
      return () => player.off('timeupdate', tick);
    },
  };
}

/** The part of a YouTube IFrame API player that the adapter uses. Pass it once the player is ready. */
export interface YouTube {
  getCurrentTime(): number;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  playVideo(): void;
}

export function youTubePlayer(player: YouTube): LecturePlayer {
  return {
    currentTime: () => player.getCurrentTime(),
    seek(seconds) {
      player.seekTo(seconds, true);
      player.playVideo();
    },
    onTime(callback) {
      // YouTube has no time event, so ask four times a second, about as often as a video element reports it.
      const timer = setInterval(() => callback(player.getCurrentTime()), 250);
      return () => clearInterval(timer);
    },
  };
}
