/**
 * Stop names in the CIS JŘ form `Obec,Část obce,Bližší místo`, where an empty part leaves two commas
 * (`Zlín,,aut.nádr.`). Published names drop the empty parts, as DÚK's do (`Zlín,aut.nádr.`).
 */
export function cisStopName(raw: string): string {
    return raw.split(',').map(part => part.trim()).filter(Boolean).join(',');
}

/** Grouping key that ignores case, diacritics, spacing, dots, commas and dashes (`Milíčovo nám.` = `milicovonam`). */
export function cisNameKey(name: string): string {
    return name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[\s.,-]+/g, '');
}

/** The keys of a name and of each tail of it after a comma or dash: `Zlín,Kudlov,Výhledy` also reads as `Kudlov,Výhledy` and `Výhledy`. */
export function cisNameTails(name: string): string[] {
    const parts = name.split(/[,-]/);
    return parts.map((_, i) => cisNameKey(parts.slice(i).join(','))).filter(Boolean);
}

/**
 * Whether two names may name one stop: the same name, or one the other without its leading parts, as city
 * lines name their stops without the town (`Kudlov,Výhledy` for `Zlín,Kudlov,Výhledy`).
 */
export function cisSameStop(a: string, b: string): boolean {
    const keyA = cisNameKey(a);
    const keyB = cisNameKey(b);
    return keyA === keyB || cisNameTails(a).includes(keyB) || cisNameTails(b).includes(keyA);
}
