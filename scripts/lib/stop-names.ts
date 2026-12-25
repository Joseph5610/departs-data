/** Comparing stop names two networks abbreviate their own way (`Hodonín, aut. nádr.`, `Hodonín,autobusové nádraží`). */

const words = (part: string): string[] =>
    part.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** Numbers, `Slovanka I` and `Slovanka II`: never an abbreviation of one another. */
const isNumeral = (word: string) => /\d|^[ivx]+$/.test(word);

const isSameWord = (a: string, b: string): boolean =>
    a === b || (!isNumeral(a) && !isNumeral(b) && (a.startsWith(b) || b.startsWith(a)));

const areSameWords = (a: readonly string[], b: readonly string[]): boolean =>
    a.length > 0 && a.length === b.length && a.every((word, i) => isSameWord(word, b[i]!));

/** The name's words, then those without its leading comma parts, as city networks leave the town out (`Praha,Letňany`). */
const readings = (name: string): string[][] => {
    const parts = name.split(',').map(words).filter(part => part.length > 0);
    return parts.map((_, i) => parts.slice(i).flat());
};

/** Whether two names may name one stop: the same words, abbreviated or not, one of them possibly without its town. */
export function isSameStopName(a: string, b: string): boolean {
    const [ofA, ofB] = [readings(a), readings(b)];
    return ofA.some((words, i) => ofB.some((others, j) => (i === 0 || j === 0) && areSameWords(words, others)));
}
