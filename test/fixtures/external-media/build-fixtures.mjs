/**
 * Derives the fixtures of this directory that the corpus cases have no content for.
 *
 *   bun test/fixtures/external-media/build-fixtures.mjs
 *
 * Each derived package takes the iDevice of one corpus case as it was authored, changes its
 * questions, and adds pages. Nothing here is a new kind of content: a question is a copy of
 * one the case already has, with another clip or another option set. The output is the same
 * on every run, so a rebuilt fixture that did not change does not show up as a change.
 * README.md says what each package holds.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

import { decryptDataGame, encryptDataGame } from '../../../src/shared/export/utils/dataGameCipher.ts';

const here = new URL('./', import.meta.url);

/** Two clips, so that the second question can be told from the first by its address. */
const FILM = 'https://www.youtube.com/watch?v=aqz-KE-bpKQ';
const DEMO = 'https://www.youtube.com/watch?v=M7lc1UVf-VE';

const TALL = `<p>Text below the activity, tall enough for the page to scroll.</p>${'<p>Another line of text.</p>'.repeat(24)}`;

const properties = (tag, values) =>
    `<${tag}Properties>${Object.entries(values)
        .map(([key, value]) => `<${tag}Property><key>${key}</key><value>${value}</value></${tag}Property>`)
        .join('\n')}</${tag}Properties>`;

/** A component with the data of its game changed, saved as it was read: plain, or in the games' own cipher. */
function withGame(component, change) {
    return component.replace(/(-DataGame js-hidden">)([\s\S]*?)(<\/div>)/, (_, open, raw, close) => {
        const plain = raw.trimStart().startsWith('{');
        const data = JSON.parse(plain ? raw : decryptDataGame(raw));
        change(data);
        const json = JSON.stringify(data);
        return open + (plain ? json : encryptDataGame(json)) + close;
    });
}

/** A second copy of a game for the same page, under an id of its own. */
function copy(component, suffix) {
    const id = component.match(/<odeIdeviceId>(.*?)</)[1];
    return withGame(component.replaceAll(id, `${id}-${suffix}`), data => {
        data.id = `${id}-${suffix}`;
    });
}

function text(id, html) {
    return `<odeComponent>
<odePageId></odePageId>
<odeBlockId></odeBlockId>
<odeIdeviceId>idevice-${id}</odeIdeviceId>
<odeIdeviceTypeName>text</odeIdeviceTypeName>
<htmlView><![CDATA[${html}]]></htmlView>
<jsonProperties><![CDATA[${JSON.stringify({ ideviceId: `idevice-${id}`, textTextarea: html })}]]></jsonProperties>
<odeComponentsOrder>0</odeComponentsOrder>
${properties('odeComponents', { visibility: 'true', teacherOnly: 'false', cssClass: '' })}
</odeComponent>`;
}

/** A page with one block holding the components, in order. Exported as html/<title in lower case, dashed>.html. */
function page(order, title, components) {
    const slug = title.toLowerCase().replaceAll(' ', '-');
    const placed = components.map((component, index) =>
        component
            .replace(/<odePageId>.*?<\/odePageId>/, `<odePageId>page-${slug}</odePageId>`)
            .replace(/<odeBlockId>.*?<\/odeBlockId>/, `<odeBlockId>block-${slug}</odeBlockId>`)
            .replace(/<odeComponentsOrder>.*?<\/odeComponentsOrder>/, `<odeComponentsOrder>${index}</odeComponentsOrder>`),
    );
    return `<odeNavStructure>
<odePageId>page-${slug}</odePageId>
<odeParentPageId></odeParentPageId>
<pageName>${title}</pageName>
<odeNavStructureOrder>${order}</odeNavStructureOrder>
${properties('odeNavStructure', { titlePage: title, visibility: 'true', highlight: 'false', hidePageTitle: 'false', editableInPage: 'false', titleNode: '' })}
<odePagStructures><odePagStructure>
<odePageId>page-${slug}</odePageId>
<odeBlockId>block-${slug}</odeBlockId>
<blockName>${title}</blockName>
<iconName></iconName>
<odePagStructureOrder>0</odePagStructureOrder>
${properties('odePagStructure', { visibility: 'true', teacherOnly: 'false', allowToggle: 'true', minimized: 'false', cssClass: '' })}
<odeComponents>${placed.join('\n')}</odeComponents>
</odePagStructure></odePagStructures>
</odeNavStructure>`;
}

/**
 * Write `name`.elpx from the corpus case `source`.
 * @param pages given the first component of the case, the pages of the new package as [title, components]
 */
function derive(source, name, pages) {
    const files = unzipSync(readFileSync(new URL(`${source}.elpx`, here)));
    const xml = strFromU8(files['content.xml']);
    const built = pages(xml.match(/<odeComponent>[\s\S]*?<\/odeComponent>/)[0])
        .map(([title, components], order) => page(order, title, components))
        .join('\n');
    const content = xml.replace(
        /<odeNavStructures>[\s\S]*<\/odeNavStructures>/,
        () => `<odeNavStructures>\n${built}\n</odeNavStructures>`,
    );
    files['content.xml'] = strToU8(content);
    // A file of the case that no page of the new package uses stays out of it.
    for (const key of Object.keys(files)) {
        if (key.startsWith('content/resources/') && !content.includes(key.split('/').pop())) delete files[key];
    }
    // One fixed date for every entry, in local time as the zip format keeps it.
    writeFileSync(new URL(`${name}.elpx`, here), zipSync(files, { level: 9, mtime: new Date(2026, 0, 1) }));
    console.log(`${name}.elpx`);
}

const second = ['Second page', [text('second-page', '<p>A page with no video.</p>')]];
const tall = () => text('tall-text', TALL);

derive('interactive-video-youtube', 'interactive-video-pages', video => [['Home', [video, tall()]], second]);

/**
 * The question games: a clip, a question in words, another clip, and a clip that is only heard.
 * @param list the name the game gives its questions
 * @param ask what a question is called in it, and how it names the answer, for the two new ones
 */
function questions(list, ask) {
    return data => {
        const clip = data[list][0];
        const words = data[list].find(question => !question.url);
        data[list] = [
            clip,
            words,
            { ...clip, url: DEMO, iVideo: 30, fVideo: 40, ...ask('second', 'What is this second clip about?') },
            { ...clip, iVideo: 12, fVideo: 22, imageVideo: 0, ...ask('heard', 'What do you hear in this clip?') },
        ];
    };
}

for (const [source, name, list] of [
    ['game-quext-video', 'game-quext-walk', 'questionsGame'],
    ['game-selecciona-video', 'game-selecciona-walk', 'selectsGame'],
]) {
    derive(source, name, game => {
        const walk = withGame(
            game,
            questions(list, (_, quextion) => ({ quextion })),
        );
        // Without an intro video, and with a clip and a question in words each.
        const short = withGame(game, data => {
            data.idVideo = '';
            data[list] = data[list].filter(question => question.url !== DEMO && !/mediateca/.test(question.url));
        });
        return [['Home', [walk, tall()]], ['Two games', [copy(short, 'a'), copy(short, 'b'), tall()]], second];
    });
}

derive('game-adivina-video', 'game-adivina-walk', game => [
    [
        'Home',
        [
            withGame(
                game,
                questions('wordsGame', (word, definition) => ({ word, definition })),
            ),
            tall(),
        ],
    ],
    second,
]);

// One video with three stops: seen and heard, only heard, only seen.
derive('game-vquext-video', 'game-vquext-walk', game => [
    [
        'Home',
        [
            withGame(game, data => {
                const [first, last] = data.questionsGame;
                data.questionsGame = [
                    first,
                    { ...first, id: 'heard', pointVideo: 20, imageVideo: 0, quextion: 'What did you hear?' },
                    { ...last, soundVideo: 0 },
                ];
            }),
            tall(),
        ],
    ],
    second,
]);

// The second point plays another YouTube clip, where the case has one of the Mediateca.
derive('game-mapa-video', 'game-mapa-walk', game => [
    [
        'Home',
        [
            withGame(game, data => {
                Object.assign(data.points[1], { title: 'The demo', video: DEMO, iVideo: 30, fVideo: 40, footer: '' });
            }),
            tall(),
        ],
    ],
    second,
]);

// Every topic asks about the film, in words, about the other clip, and with a clip that is only
// heard, always in that order.
derive('game-trivial-video', 'game-trivial-walk', game => [
    [
        'Home',
        [
            withGame(game, data => {
                data.optionsRamdon = data.answersRamdon = false;
                // A question of a clip: `q` is what it asks, and `s` holds its answer, always A.
                const asking = q => ({ q, s: btoa(encodeURIComponent(`${q.length}A`)) });
                data.temas = data.temas.map(([film, , words]) => [
                    film,
                    words,
                    { ...film, u: DEMO, f: 30, z: 40, ...asking('What is this second clip about?') },
                    // `i` is whether the picture of the clip shows.
                    { ...film, f: 12, z: 22, i: 0, ...asking('What do you hear in this clip?') },
                ]);
            }),
            tall(),
        ],
    ],
    second,
]);
