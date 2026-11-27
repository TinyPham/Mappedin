export interface SearchPlace {
    id: string;
    name: string;
    type: string;
    description?: string;
    synonyms?: readonly string[];
    floorId?: string | null;
    brand?: string|null;
    operational?: boolean;
    codes?: readonly string[];
    openingStatus?: { state: string };
    badges?: readonly { priority?: number; sponsored?: boolean }[];
}

export interface PlaceSearchOptions {
    floorId?: string | null;
    openNow?: boolean;
}

const MAX_COMMERCIAL_PRIORITY = 10;

function normalizeText(value?:string|null): string {
    return (value??'').normalize('NFKD')
        .toLowerCase()
        .replace(/\p{M}/gu, '')
        .replace(/đ/g, 'd')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim()
        .replace(/(^| )([a-z]) (?=[0-9])/g, '$1$2'); // A-1, A 1, A1
}

function commercialPriority(badges: SearchPlace['badges'] = []): number {
    let highest = 0;
    for (const badge of badges) {
        const priority = badge.priority ?? 0;
        const score = Number.isFinite(priority) ? Math.max(0, priority) : 0;
        highest = Math.max(highest, score + Number(badge.sponsored === true));
    }
    return Math.min(MAX_COMMERCIAL_PRIORITY, highest);
}

function oneEdit(left:string,right:string):boolean {
    if(Math.abs(left.length-right.length)>1) return false;
    if(left.length>right.length) return oneEdit(right,left);
    let shorter=0,longer=0,edits=0;
    while(shorter<left.length&&longer<right.length) {
        if(left[shorter]===right[longer]) {shorter++;longer++;continue;}
        if(++edits>1) return false;
        if(left.length===right.length) shorter++;
        longer++;
    }
    return edits+right.length-longer<=1;
}

function scorePlace(item: SearchPlace, query: string, tokens: readonly string[]) {
    const operationalFields = [
        { text: normalizeText(item.name), weight: 8 },
        ...(item.codes ?? []).map(code => ({ text: normalizeText(code), weight: 7 })),
        ...(item.synonyms ?? []).map(synonym => ({ text: normalizeText(synonym), weight: 6 })),
    ];
    const fields = [
        ...operationalFields,
        { text: normalizeText(item.brand), weight: 7 },
        { text: normalizeText(item.type), weight: 4 },
        { text: normalizeText(item.description), weight: 2 },
    ].filter(field => field.text).map(field => ({ ...field, words: field.text.split(' ') }));

    let tokenTotal = 0;
    for (const token of tokens) {
        let best = 0;
        // A1 must match a whole token so it cannot surface A10.
        const allowPrefix = token.length >= 2 && !/\p{N}/u.test(token);
        const allowTypo=allowPrefix&&token.length>=4&&token.length<=24;
        for (const { words, weight } of fields) {
            if (words.includes(token)) best = Math.max(best, weight);
            else if (allowPrefix && words.some(word => word.startsWith(token))) best = Math.max(best, weight / 2);
            else if(allowTypo&&words.some(word=>! /\p{N}/u.test(word)&&oneEdit(token,word))) best=Math.max(best,weight/4);
        }
        if (!best) return;
        tokenTotal += best;
    }

    let relevance = tokenTotal / tokens.length;
    for (const { text, weight } of fields) {
        if (text === query) relevance = Math.max(relevance, weight * 2);
        else if (` ${text} `.includes(` ${query} `)) relevance = Math.max(relevance, weight * 1.5);
    }

    const isCodeQuery = /^[a-z][0-9]+[a-z]?$/.test(query);
    const exactOperational = item.operational === true && operationalFields.some(({ text }) =>
        text === query || (isCodeQuery && text.split(' ').includes(query)));
    const open=Number(['open','closing-soon'].includes(item.openingStatus?.state??''));
    return { exactOperational: Number(exactOperational), relevance, open, commercial: commercialPriority(item.badges) };
}

/** Blank queries browse the filtered inventory in ID order. */
export function rankPlaces<T extends SearchPlace>(items: readonly T[], query: string, options: PlaceSearchOptions = {}): T[] {
    const normalized = normalizeText(query);
    const tokens = [...new Set(normalized.split(' '))];
    const results = [];
    for (const item of items) {
        if (options.floorId && item.floorId !== options.floorId) continue;
        const openingState = item.openingStatus?.state;
        if (options.openNow && openingState !== 'open' && openingState !== 'closing-soon') continue;

        const score = normalized ? scorePlace(item, normalized, tokens) : { exactOperational: 0, relevance: 0, open:0, commercial: 0 };
        if (score) results.push({ item, ...score });
    }

    return results.sort((a, b) => b.exactOperational - a.exactOperational
        || b.relevance - a.relevance
        || b.open - a.open
        || b.commercial - a.commercial
        || (a.item.id < b.item.id ? -1 : Number(a.item.id > b.item.id)))
        .map(({ item }) => item);
}
