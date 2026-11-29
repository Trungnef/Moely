// electron/utils/pptxText.ts
//
// Plain text of a PowerPoint deck (.pptx) for mode reference files: each slide's
// text in order, followed by its speaker notes, which for an interview deck are
// often the presentation script itself. A .pptx is a zip of slide XML files.

import JSZip from 'jszip';

const decodeXml = (s: string): string => s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');

/** Text of one slide / notes XML part: one line per paragraph (<a:p>), runs (<a:t>) joined. */
function paragraphsOf(xml: string): string[] {
    const lines: string[] = [];
    for (const para of xml.split(/<\/a:p>/)) {
        const runs = Array.from(para.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)).map(m => decodeXml(m[1]));
        const line = runs.join('').replace(/\s+/g, ' ').trim();
        if (line) lines.push(line);
    }
    return lines;
}

const partNumber = (name: string): number => Number(name.match(/(\d+)\.xml$/)?.[1] ?? 0);

export async function extractPptxText(data: Buffer | Uint8Array): Promise<string> {
    const zip = await JSZip.loadAsync(data);
    const slides = Object.keys(zip.files)
        .filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n))
        .sort((a, b) => partNumber(a) - partNumber(b));
    const out: string[] = [];
    for (const name of slides) {
        const n = partNumber(name);
        const slideText = paragraphsOf(await zip.file(name)!.async('string'));
        // Notes are linked by the slide's relationships file; the usual layout is notesSlideN.
        let notes: string[] = [];
        const rels = zip.file(`ppt/slides/_rels/slide${n}.xml.rels`);
        const target = rels ? (await rels.async('string')).match(/Target="\.\.\/notesSlides\/(notesSlide\d+\.xml)"/)?.[1] : undefined;
        const notesPart = target ? zip.file(`ppt/notesSlides/${target}`) : null;
        if (notesPart) {
            // Drop the slide-number placeholder the notes page repeats.
            notes = paragraphsOf(await notesPart.async('string')).filter(l => l !== String(n));
        }
        if (slideText.length === 0 && notes.length === 0) continue;
        out.push(`Slide ${n}:\n${slideText.join('\n')}${notes.length ? `\nSpeaker notes:\n${notes.join('\n')}` : ''}`);
    }
    return out.join('\n\n');
}
