/*eslint no-unused-expressions: 0, prefer-arrow-callback: 0 */

'use strict';

const chai = require('chai');
const { ACCESS_TOKEN_MAX_LIFETIME } = require('../lib/consts');
const { getAccessTokenRemainingLifetime, normalizeDomain } = require('../lib/tools');

const expect = chai.expect;
chai.config.includeStack = true;

describe('#normalizeDomain', function () {
    it('should decode a Punycode label that is not at the beginning of a domain', function () {
        expect(normalizeDomain('  Mail.XN--BCHER-KVA.Example  ')).to.equal('mail.bücher.example');
    });
});

describe('#getAccessTokenRemainingLifetime', function () {
    it('allows indefinite renewal only with the explicit setting and a valid creation time', function () {
        const now = Date.now();
        const created = now - (ACCESS_TOKEN_MAX_LIFETIME + 1) * 1000;
        expect(getAccessTokenRemainingLifetime(created, undefined, now)).to.equal(-1);
        expect(getAccessTokenRemainingLifetime(created, 0, now)).to.equal(-1);
        expect(getAccessTokenRemainingLifetime(created, ACCESS_TOKEN_MAX_LIFETIME + 2, now)).to.equal(1);
        expect(getAccessTokenRemainingLifetime(created, 'unlimited', now)).to.equal(Infinity);
        expect(getAccessTokenRemainingLifetime(undefined, 'unlimited', now)).to.equal(0);
    });
});
