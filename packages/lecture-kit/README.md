# Lecture Kit

Web components that show a Knowsis Lecture Format file beside any video player. They are native custom elements in one file with no dependencies, so they work in plain HTML, Vue, Angular or React.

| Component | Shows |
| --- | --- |
| `<knowsis-transcript>` | Every line; pressing one plays from there |
| `<knowsis-chapters>` | The chapters |
| `<knowsis-summary>` | The overview and the key points |
| `<knowsis-quiz>` | The questions; a right answer opens its explanation, which plays the moment it was taught |

## Use it

1. Build the file with `pnpm --filter @knowsis/lecture-kit build`. It is written to `dist/lecture-kit.js`.
2. Make a Lecture Format file with `pnpm lecture <link or file>`, or download one from the Lecture screen.
3. Put the components on your page, then give each one the lecture and the player:

```js
import { mediaPlayer } from './lecture-kit.js';

const lecture = await (await fetch('lecture.json')).json();
const player = mediaPlayer(document.querySelector('video'));
for (const part of document.querySelectorAll('knowsis-transcript, knowsis-quiz')) Object.assign(part, { lecture, player });
```

`examples/html` is a whole page to copy. Add your own `lecture.mp4`, then serve this folder with any static server.

## Players

| Player | Adapter |
| --- | --- |
| HTML5 video or audio, video.js 10 | `mediaPlayer(element)` |
| video.js 7 and 8 | `videoJsPlayer(player)` |
| YouTube IFrame API | `youTubePlayer(player)`, once the player is ready |

For another player, pass an object with `currentTime()`, `seek(seconds)` and `onTime(callback)`, where `onTime` returns a function that stops the callbacks.

## Style it

The components have no shadow root, so your page's CSS reaches everything in them. The line or chapter being played has `aria-current`. A pressed answer gets the class `right` or `wrong`.
