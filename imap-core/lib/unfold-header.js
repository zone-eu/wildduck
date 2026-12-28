'use strict';

/**
 * Unfolds a header value: every run of whitespace that holds a line break becomes a single space, other
 * whitespace is left alone.
 *
 * The lookbehind lets a match start only at the beginning of a run. Without it a run that has no line break
 * is retried from each of its characters, and the time grows with the square of the run length.
 *
 * @param {String} value Header value
 * @returns {String} Unfolded value
 */
module.exports = value => value.replace(/(?<!\s)\s*\n\s*/g, ' ');
