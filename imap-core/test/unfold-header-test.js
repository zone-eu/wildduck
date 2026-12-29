/* eslint no-unused-expressions: 0, prefer-arrow-callback: 0 */

'use strict';

const { expect } = require('chai');
const unfoldHeader = require('../lib/unfold-header');

describe('#unfoldHeader', function () {
    it('should replace a whitespace run with a line break by a single space', function () {
        expect(unfoldHeader('a\r\n b')).to.equal('a b');
        expect(unfoldHeader('a \t\r\n\t b\n\n c')).to.equal('a b c');
        expect(unfoldHeader('a\u00a0\r\n\u00a0b')).to.equal('a b');
        expect(unfoldHeader('\r\n a\r\n')).to.equal(' a ');
    });

    it('should keep whitespace that has no line break in it', function () {
        expect(unfoldHeader('a  b\tc')).to.equal('a  b\tc');
        // a bare CR is not a line break
        expect(unfoldHeader('a \r b')).to.equal('a \r b');
        expect(unfoldHeader('')).to.equal('');
    });

    it('should handle a long whitespace run without a line break', function () {
        this.timeout(5000); // eslint-disable-line no-invalid-this
        let value = 'a' + ' '.repeat(1000 * 1000) + 'b';
        expect(unfoldHeader(value) === value).to.be.true;
    });
});
