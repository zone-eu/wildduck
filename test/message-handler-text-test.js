/* eslint no-unused-expressions: 0, prefer-arrow-callback: 0, no-invalid-this: 0 */

'use strict';

const { expect } = require('chai');
const MessageHandler = require('../lib/message-handler');

// neither of the methods uses the instance
const { createIntro, normalizeSubject } = MessageHandler.prototype;

describe('MessageHandler text helpers', function () {
    describe('#normalizeSubject', function () {
        const strip = subject => normalizeSubject(subject, { removePrefix: true });

        it('should only collapse whitespace by default', function () {
            expect(normalizeSubject('  Re:\r\n  Hello \t world ')).to.equal('Re: Hello world');
        });

        it('should remove reply and forward markers', function () {
            expect(strip('Re: [EXTERNAL] Re: Fwd: Example subject (fwd)')).to.equal('Example subject');
            expect(strip('RE : fw: FWD:Example')).to.equal('Example');
            expect(strip('Example (fwd) (FWD)')).to.equal('Example');
            expect(strip('Re: (fwd)')).to.equal('');
        });

        it('should keep text that only looks like a marker', function () {
            expect(strip('Regarding: Re: a')).to.equal('Regarding: Re: a');
            expect(strip('a (fwd) b')).to.equal('a (fwd) b');
            expect(strip('Fwdd: a')).to.equal('Fwdd: a');
        });

        it('should remove a tag only if text follows it', function () {
            expect(strip('[list] Hello')).to.equal('Hello');
            expect(strip('[list]Hello')).to.equal('[list]Hello');
            expect(strip('[list]')).to.equal('[list]');
            expect(strip('Re: [list]')).to.equal('[list]');
            expect(strip('[] Hello')).to.equal('[] Hello');
            expect(strip('[a]b] Hello')).to.equal('Hello');
            // the suffix still counts as text while the tag is checked
            expect(strip('[list] (fwd)')).to.equal('');
            expect(strip('[list] (fwd) (fwd)')).to.equal('');
            expect(strip('[list](fwd)')).to.equal('[list]');
        });

        it('should handle a long subject of nothing but markers', function () {
            this.timeout(5000);
            expect(strip('Re:'.repeat(300 * 1000) + 'x')).to.equal('x');
            expect(strip('[a] '.repeat(300 * 1000) + 'x')).to.equal('x');
            expect(strip('x' + ' (fwd)'.repeat(200 * 1000))).to.equal('x');
            // the unclosed tag is looked up once, not again for every suffix
            expect(strip('[' + 'x'.repeat(500 * 1000) + '(fwd)'.repeat(200 * 1000))).to.have.length(500 * 1000 + 1);
        });
    });

    describe('#createIntro', function () {
        it('should remove quoted text, urls and separator lines', function () {
            expect(createIntro('Hello\r\n-----\r\n> quoted\r\n  ====  \r\n\r\nworld [http://example.com] !')).to.equal('Hello world !');
            expect(createIntro('---------')).to.equal('');
        });

        it('should keep lines that are not separators', function () {
            expect(createIntro('-\n--a\n-- --\nb')).to.equal('- --a -- -- b');
        });

        it('should cut long text at a word boundary', function () {
            expect(createIntro('word '.repeat(100))).to.equal('word '.repeat(25).trim() + '…');
        });

        it('should handle a long whitespace run', function () {
            this.timeout(1000);
            for (let chr of [' ', '\u00a0', '\n', '\t']) {
                expect(createIntro('a\n' + chr.repeat(2040) + 'b')).to.equal('a b');
            }
        });
    });
});
