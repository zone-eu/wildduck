/*eslint no-unused-expressions: 0, prefer-arrow-callback: 0 */

'use strict';

const chai = require('chai');
const { normalizeDomain, normalizeAddress, decodeAddresses } = require('../lib/tools');

const expect = chai.expect;
chai.config.includeStack = true;

describe('#normalizeDomain', function () {
    it('should decode a Punycode label that is not at the beginning of a domain', function () {
        expect(normalizeDomain('  Mail.XN--BCHER-KVA.Example  ')).to.equal('mail.bücher.example');
    });
});

describe('Punycode domains in addresses', function () {
    // converting it would take seconds
    const longDomain = `xn--${'a'.repeat(300 * 1024)}-${'a'.repeat(300 * 1024)}`;

    it('should decode the domain of an address and of group members', function () {
        const addresses = [
            { address: 'a@xn--bcher-kva.example' },
            { name: 'g', group: [{ address: 'b@xn--bcher-kva.example' }] },
            { address: 'c@xn--a-\u00fc.example' }
        ];
        decodeAddresses(addresses);
        expect(addresses[0].address).to.equal('a@bücher.example');
        expect(addresses[1].group[0].address).to.equal('b@bücher.example');
        // not valid punycode, kept as is
        expect(addresses[2].address).to.equal('c@xn--a-\u00fc.example');
    });

    it('should leave a domain that is too long to be one unconverted', function () {
        this.timeout(5000); // eslint-disable-line no-invalid-this
        const addresses = [{ address: `a@${longDomain}` }];
        decodeAddresses(addresses);
        expect(addresses[0].address === `a@${longDomain}`).to.equal(true);
        expect(normalizeAddress(`a@${longDomain}`) === `a@${longDomain}`).to.equal(true);
        expect(normalizeDomain(longDomain) === longDomain).to.equal(true);
    });
});
