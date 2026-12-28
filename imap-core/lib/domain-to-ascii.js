'use strict';

const punycode = require('punycode.js');

// RFC 1035 2.3.4 allows 255 octets on the wire, which is 253 characters in text form
const MAX_DOMAIN_LENGTH = 253;

/**
 * Converts a domain name to punycode. Anything too long to be a domain name is returned as is, the time
 * the conversion takes grows with the square of the length.
 *
 * @param {String} domain Domain name
 * @returns {String} Domain name in ASCII form, or the input if it can not be converted
 */
module.exports = domain => {
    if (domain.length > MAX_DOMAIN_LENGTH) {
        return domain;
    }
    try {
        return punycode.toASCII(domain);
    } catch (E) {
        return domain;
    }
};

module.exports.MAX_DOMAIN_LENGTH = MAX_DOMAIN_LENGTH;
