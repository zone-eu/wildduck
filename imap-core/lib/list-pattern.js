'use strict';

// Added to both the pattern and the path, so that the pattern has to match up to the end of the path.
// Neither can hold it already, normalizeMailbox() strips control characters
const END = '\0';

/**
 * Finds the end of the earliest placement of literals that are separated by '%'. Each literal goes to the
 * first position where the gap before it holds no '/', which is as good as any later position in the same
 * hierarchy level.
 *
 * @param {String} path Mailbox path
 * @param {Array} literals Literals, each one with a '%' in front of it
 * @param {Number} pos Where the gap before the first literal starts
 * @returns {Number} Position after the last literal, or -1 if the literals do not fit
 */
function placeLiterals(path, literals, pos) {
    for (let literal of literals) {
        let slash = path.indexOf('/', pos);
        let lastStart = slash < 0 ? path.length : slash;
        let offset = path.slice(pos, lastStart + literal.length).indexOf(literal);
        if (offset < 0) {
            return -1;
        }
        pos += offset + literal.length;
    }
    return pos;
}

// Matches a chunk at the start of the path, returns the position after it or -1
function matchAtStart(path, chunk) {
    return path.startsWith(chunk[0]) ? placeLiterals(path, chunk.slice(1), chunk[0].length) : -1;
}

// Matches a chunk at the earliest possible position from pos on, returns the position after it or -1
function matchAnywhere(path, chunk, pos) {
    let [first, ...rest] = chunk;
    for (;;) {
        let start = path.indexOf(first, pos);
        if (start < 0) {
            return -1;
        }
        let end = placeLiterals(path, rest, start + first.length);
        if (end >= 0) {
            return end;
        }
        // the rest does not fit after any other position in this hierarchy level either, so continue from
        // the first position that ends in the next one
        let slash = path.indexOf('/', start + first.length);
        if (slash < 0) {
            return -1;
        }
        pos = slash + 1 - first.length;
    }
}

/**
 * Compiles a mailbox name pattern of the LIST and LSUB commands (RFC 3501 6.3.8): '*' matches any
 * characters, '%' matches any characters except the hierarchy delimiter.
 *
 * The pattern comes from the client. As a regular expression every added '*%' multiplied the time a
 * mismatch took, so the pattern is matched piece by piece instead: it is split into chunks at every '*',
 * and as a '*' takes whatever is in between, the first position where a chunk fits is always good enough.
 *
 * @param {String} pattern Pattern with wildcards
 * @returns {Function} Function that takes a mailbox path and returns true if the pattern matches it
 */
module.exports = pattern => {
    let [first, ...others] = (pattern + END)
        // adjacent wildcards match the same as the widest one of these
        .replace(/[*%]{2,}/g, run => (run.includes('*') ? '*' : '%'))
        .split('*')
        .map(chunk => chunk.split('%'));

    return path => {
        path += END;
        let pos = matchAtStart(path, first);
        for (let i = 0; pos >= 0 && i < others.length; i++) {
            pos = matchAnywhere(path, others[i], pos);
        }
        return pos >= 0;
    };
};
