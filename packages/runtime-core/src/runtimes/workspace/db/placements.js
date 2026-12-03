'use strict';

/**
 * Where a document is filed in one tree, from a `listDocumentPlacements`
 * entry.
 *
 * A directory tree lists the folders the document was filed into. A context
 * tree lists every path the document's layers cover, and filing into /a/b/c
 * ticks a, b and c, so /a and /a/b are covered as well. Nobody filed the
 * document there: in a context tree only the deepest covered paths count.
 *
 * @param {{ type: string, paths: string[] }} placement
 * @returns {string[]}
 */
export function filedPaths(placement) {
    const paths = placement?.paths || [];
    if (placement?.type !== 'context') { return paths; }
    return paths.filter((p) => !paths.some((other) => other !== p && other.startsWith(p === '/' ? '/' : `${p}/`)));
}

/**
 * A document's placements as the rule matcher reads them
 * (`payload.treePaths`): `{ treeName: [paths] }`, every context tree under
 * `context`, as on a live event.
 *
 * @param {Array<{ tree: string, type: string, paths: string[] }>} placements
 * @returns {Object<string, string[]>}
 */
export function filedTreePaths(placements) {
    const treePaths = {};
    for (const placement of placements || []) {
        const paths = filedPaths(placement);
        if (!paths.length) { continue; }
        const key = placement.type === 'context' ? 'context' : placement.tree;
        treePaths[key] = [...new Set([...(treePaths[key] || []), ...paths])];
    }
    return treePaths;
}
