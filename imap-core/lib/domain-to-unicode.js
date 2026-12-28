'use strict';

const punycode = require('punycode.js');
const { MAX_DOMAIN_LENGTH } = require('./domain-to-ascii');

/**
 * Converts the punycode labels of a domain name to Unicode. Anything too long to be a domain name is
 * returned as is, the time the conversion takes grows with the square of the length.
 *
 * @param {String} domain Domain name
 * @returns {String} Domain name in Unicode form, or the input if it can not be converted
 */
module.exports = domain => {
    if (domain.length > MAX_DOMAIN_LENGTH) {
        return domain;
    }
    try {
        return punycode.toUnicode(domain);
    } catch (E) {
        return domain;
    }
};
