import { isContinuationPackage } from './continuation-handoff.js';

// What a memory holds, without what every save changes.
const CONTENT = ['schemaVersion', 'sources', 'scene', 'entities', 'facts', 'beliefs', 'states', 'relationships', 'events', 'capsules', 'arcs', 'eras',
    'chronicle', 'extractions', 'threads', 'backgrounds', 'corrections', 'continuation', 'storySoFar'];
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Reads a file made by Export memory. Anything else is refused: it would be
 * taken for an empty memory and replace the one that the chat has.
 */
export function readExportedMemory(text) {
    let value = null;
    try { value = JSON.parse(text); }
    catch { /* Refused below. */ }
    if (isContinuationPackage(value)) throw new Error('This is a continuation-arc file. Open the new chat and use Start continuation arc instead. Nothing was changed.');
    // Every version so far has written these.
    const exported = isObject(value) && Number(value.schemaVersion) > 0 && isObject(value.sources)
        && ['entities', 'facts', 'events', 'capsules', 'extractions'].every(key => Array.isArray(value[key]));
    if (!exported) throw new Error('This file was not made by Export memory. Nothing was changed.');
    return value;
}

export function sameMemory(left, right) {
    return CONTENT.every(key => JSON.stringify(left?.[key] ?? null) === JSON.stringify(right?.[key] ?? null));
}

export function describeMemory(world) {
    const saved = Date.parse(world.updatedAt || ''), count = (world.extractions || []).length;
    return `${count} Digest${count === 1 ? '' : 's'}${Number.isFinite(saved) ? `, saved ${new Date(saved).toLocaleString()}` : ''}`;
}
