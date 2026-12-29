/* eslint no-unused-expressions: 0, prefer-arrow-callback: 0, no-invalid-this: 0 */

'use strict';

const { expect } = require('chai');
const compileListPattern = require('../lib/list-pattern');

const matches = (pattern, path) => compileListPattern(pattern)(path);

// Every string of up to the given length over the alphabet
function allStrings(alphabet, maxLength) {
    let result = [''];
    let previous = [''];
    for (let i = 0; i < maxLength; i++) {
        previous = previous.flatMap(str => alphabet.map(chr => str + chr));
        result = result.concat(previous);
    }
    return result;
}

describe('#compileListPattern', function () {
    it('should match names without wildcards exactly', function () {
        expect(matches('INBOX', 'INBOX')).to.be.true;
        expect(matches('INBOX', 'INBOX/a')).to.be.false;
        expect(matches('INBOX', 'xINBOX')).to.be.false;
        expect(matches('', '')).to.be.true;
        expect(matches('', 'a')).to.be.false;
    });

    it('should match any level with *', function () {
        expect(matches('*', 'a/b/c')).to.be.true;
        expect(matches('a*', 'a/b/c')).to.be.true;
        expect(matches('*c', 'a/b/c')).to.be.true;
        expect(matches('a*b*c', 'a/b/c')).to.be.true;
        expect(matches('a*c*b', 'a/b/c')).to.be.false;
    });

    it('should match a single level with %', function () {
        expect(matches('%', 'abc')).to.be.true;
        expect(matches('%', 'a/b')).to.be.false;
        expect(matches('a/%', 'a/b')).to.be.true;
        expect(matches('a/%', 'a/b/c')).to.be.false;
        expect(matches('%/%/c', 'a/b/c')).to.be.true;
    });

    it('should look for a later position when the first one leads nowhere', function () {
        // the first "a" has a delimiter before the next "b"
        expect(matches('*a%b', 'a/ab')).to.be.true;
        expect(matches('*a%b*', 'xa/xa/acb/d')).to.be.true;
        expect(matches('*a%b*', 'xa/xa/ac/bd')).to.be.false;
    });

    it('should not use the same characters twice', function () {
        expect(matches('ab*ba', 'aba')).to.be.false;
        expect(matches('ab*ba', 'abba')).to.be.true;
        expect(matches('ab%ba', 'aba')).to.be.false;
        expect(matches('*ab*ab*', 'xabx')).to.be.false;
    });

    it('should agree with a regular expression for all short patterns', function () {
        this.timeout(20000);
        let paths = allStrings(['a', 'b', '/'], 5);
        for (let pattern of allStrings(['a', 'b', '/', '*', '%'], 5)) {
            let regex = new RegExp('^' + pattern.replace(/[*%]+/g, run => (run.includes('*') ? '.*' : '[^/]*')) + '$');
            let matcher = compileListPattern(pattern);
            for (let path of paths) {
                if (matcher(path) !== regex.test(path)) {
                    expect.fail(`"${pattern}" on "${path}" should be ${regex.test(path)}`);
                }
            }
        }
    });

    it('should not slow down with the number of wildcards', function () {
        this.timeout(5000);
        expect(matches('*%'.repeat(8) + 'x', 'a'.repeat(28))).to.be.false;
        expect(matches('*a%'.repeat(5000) + 'x', 'a'.repeat(512))).to.be.false;

        // as long as a path can be: 128 levels, 512 characters in each
        let path = Array(128).fill('a'.repeat(512)).join('/');
        expect(matches('*a%a'.repeat(4000) + '*x', path)).to.be.false;
        expect(matches('*' + 'a%/%'.repeat(100) + 'x', path)).to.be.false;
        expect(matches('*' + 'a%'.repeat(400) + '*', path)).to.be.true;
    });
});
