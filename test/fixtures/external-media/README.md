# External-media fixtures

Small `.elpx` packages with video from outside the package, for the end-to-end specs that show an
exported course in the isolated viewer (`test/e2e/playwright/helpers/opaque-reader.ts`). A spec names
one by its file name without the extension: `openPackage(page, 'game-quext-walk')`.

No fixture is larger than 400 KB. The two clips are YouTube's `aqz-KE-bpKQ` ("the film") and
`M7lc1UVf-VE` ("the demo"); the Mediateca video is `3vmgyeluy8c35xzj`, the Vimeo one `76979871`, and the
Dailymotion one `xc7eaxq` in the player `xtv3w`. No spec plays them: the provider is scripted
(`test/e2e/playwright/helpers/scripted-video-provider.ts`).

An exported page is `index.html` for the first page and `html/<title in lower case, dashed>.html` for
the others.

## Copied from the corpus

Ten cases of the eXeLearning test corpus (`corpus/valid/`), byte for byte. Each has one page, `Home`
(`index.html`), unless it says otherwise.

| File | What it holds |
| --- | --- |
| `interactive-video-youtube.elpx` | An Interactive Video on the film, with the cover text "Big Buck Bunny" and eight slides: a note at second 3, a picture at 6, a single-choice question at 9 ("What kind of film is this?", the first answer is right), then multiple choice at 12, dropdown at 15, cloze at 18, matching at 21 and sorting at 24. |
| `game-quext-video.elpx` | QuExt with an intro video (the demo, seconds 5 to 15) and two questions: a clip of the film (10 to 20) and one in words. |
| `game-selecciona-video.elpx` | Selecciona with the same intro video and three questions: a clip of the film, a Mediateca video, and one in words. |
| `game-vquext-video.elpx` | VideoQuExt on two pages. `On YouTube` (`index.html`): the film from 10 to 40, with questions at 15 and 25. `On a file of the package` (`html/on-a-file-of-the-package.html`): the same game on `clip.mp4`. |
| `game-adivina-video.elpx` | Adivina with two words: "Bunny" (a clip of the film, 10 to 20) and "Minute" (in words). |
| `game-mapa-video.elpx` | Mapa on `day.svg` with three points: "The film" (YouTube), "The archive" (Mediateca) and "Snowy peak" (text). |
| `game-trivial-video.elpx` | Trivial with two topics of three questions each (YouTube, Mediateca, words), asked in random order. |
| `remote-video-embed-codes.elpx` | Five text iDevices with the embed codes an author pastes: Dailymotion's `geo.dailymotion.com` player at 640 by 360; the same in a responsive wrapper; YouTube at 560 by 315 with a `?si=` parameter; Vimeo at 480 by 270; and plain links to `dai.ly`, `youtu.be` and `vimeo.com`. |
| `lightbox-media.elpx` | Two text iDevices with lightbox links: to `clip.mp4`, `tone.mp3` and `card.png` of the package, and to YouTube (two address forms), Vimeo, the Mediateca and Dailymotion. |
| `three-sixty-video-hotspots.elpx` | A 360° viewer with one scene (`panorama.svg`) and two hotspots that play a video: `clip.webm` of the package, and the film on YouTube. |

## Derived

Written by `build-fixtures.mjs` from the cases above, for what those have no content for:

```sh
bun test/fixtures/external-media/build-fixtures.mjs
```

The builder takes the iDevice of a case as it was authored, changes its questions and adds pages. A new
question is a copy of one the case has, with another clip or other options. The output is the same on
every run.

Every derived package has, on `Home`, a tall text below the activity, so the page scrolls, and a last
page `Second page` (`html/second-page.html`) that reads "A page with no video."

| File | From | What it holds |
| --- | --- | --- |
| `interactive-video-pages.elpx` | `interactive-video-youtube` | The Interactive Video as it is, the tall text, and the second page. |
| `game-quext-walk.elpx` | `game-quext-video` | `Home`: the game with its intro video and four questions in this order: a clip of the film (10 to 20), a question in words, a clip of the demo (30 to 40, "What is this second clip about?"), and a clip that is only heard (the film, 12 to 22, "What do you hear in this clip?"). `Two games` (`html/two-games.html`): two copies of the game with no intro video, each with the first clip and the question in words; their elements end in `-0` and `-1`. |
| `game-selecciona-walk.elpx` | `game-selecciona-video` | The same as `game-quext-walk`, for Selecciona. It has no Mediateca question. |
| `game-adivina-walk.elpx` | `game-adivina-video` | Four words: "Bunny" (clip of the film), "Minute" (in words), "second" (clip of the demo, 30 to 40) and "heard" (the film from 12 to 22, only heard). |
| `game-vquext-walk.elpx` | `game-vquext-video` | The YouTube page only, with three stops: at 15 seen and heard, at 20 only heard ("What did you hear?"), at 25 only seen. No `.mp4`. |
| `game-mapa-walk.elpx` | `game-mapa-video` | The second point is "The demo", a YouTube clip from 30 to 40, where the case has the Mediateca. |
| `game-trivial-walk.elpx` | `game-trivial-video` | Each topic asks four questions: about the film, in words, about the demo (30 to 40, "What is this second clip about?", answer A), and a clip of the film (12 to 22) that is only heard ("What do you hear in this clip?", answer A). Trivial shuffles the questions of a topic and the answers of a question when it loads, whatever the package says: a spec names the question it wants and clicks an answer by its text. |
