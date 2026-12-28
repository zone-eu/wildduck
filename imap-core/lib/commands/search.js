'use strict';

const imapHandler = require('../handler/imap-handler');
const imapTools = require('../imap-tools');

// Max IMAP number is an unsigned 32-bit value
const MAX_IMAP_NUMBER = 0xffffffff;

// Every sequence set in a query is resolved to its own list of UIDs, so a short command can ask for the
// entire mailbox thousands of times. This is how many UIDs all the lists of one query may hold together:
// the entire mailbox ten times over, or the fixed number if the mailbox is small
const MAX_RESOLVED_MAILBOX_COPIES = 10;
const MIN_RESOLVED_UIDS_LIMIT = 1000 * 1000;

// search strings are always read as UTF-8, RFC 3501 6.4.4 requires US-ASCII and UTF-8 support
const SUPPORTED_CHARSETS = ['US-ASCII', 'UTF-8'];

module.exports = {
    state: 'Selected',

    // RFC 3501 7.4.1: an EXPUNGE response MUST NOT be sent while responding to SEARCH, otherwise the
    // sequence numbers in the * SEARCH reply no longer match the numbering the client ends up with
    disableNotifications: true,

    schema: false, // recursive, can't predefine

    handler(command, callback) {
        // Check if SEARCH method is set
        if (typeof this._server.onSearch !== 'function') {
            return callback(null, {
                response: 'NO',
                message: command.command + ' not implemented'
            });
        }

        let isUid = (command.command || '').toString().toUpperCase() === 'UID SEARCH' ? true : false;

        let terms = [];
        let getTerms = elements => {
            elements.forEach(element => {
                if (Array.isArray(element)) {
                    return getTerms(element);
                }
                terms.push(element.value);
            });
        };
        getTerms([].concat(command.attributes || []));

        let parsed;

        try {
            parsed = parseQueryTerms(terms, this.selected.uidList);
        } catch (E) {
            if (E.code === 'LIMIT') {
                // RFC 5530 3: the operation ran up against an implementation limit
                return callback(null, {
                    response: 'NO',
                    code: 'LIMIT',
                    message: E.message
                });
            }
            return callback(E);
        }

        // RFC 3501 6.4.4: "If the server does not support the specified [CHARSET], it MUST return a
        // tagged NO response (not a BAD). This response SHOULD contain the BADCHARSET response code"
        if (parsed.charset && !SUPPORTED_CHARSETS.includes(parsed.charset.toString().toUpperCase())) {
            return callback(null, {
                response: 'NO',
                code: `BADCHARSET (${SUPPORTED_CHARSETS.join(' ')})`,
                message: 'Unsupported charset'
            });
        }

        // mark CONDSTORE as enabled
        if (parsed.terms.indexOf('modseq') >= 0 && !this.selected.condstoreEnabled) {
            this.condstoreEnabled = this.selected.condstoreEnabled = true;
        }

        let startTime = Date.now();
        let logdata = {
            short_message: '[SEARCH]',
            _mail_action: 'search',
            _user: this.session.user.id.toString(),
            _mailbox: this.selected.mailbox.toString(),
            _mailbox_path: this.selected.path,
            _sess: this.id,
            _is_uid: isUid ? 'yes' : 'no',
            _query: JSON.stringify(parsed.query),
            _terms: JSON.stringify(parsed.terms)
        };
        this._server.onSearch(
            this.selected.mailbox,
            {
                query: parsed.query,
                terms: parsed.terms,
                isUid
            },
            this.session,
            (err, results) => {
                logdata._query_time = Date.now() - startTime;

                if (err) {
                    logdata._error = err.message;
                    logdata._code = err.code;
                    logdata._response = err.response;
                    this._server.loggelf(logdata);
                    return callback(null, {
                        response: 'NO',
                        code: 'TEMPFAIL'
                    });
                }

                let matches = results.uidList;

                if (typeof matches === 'string') {
                    logdata._response = matches;
                    this._server.loggelf(logdata);
                    return callback(null, {
                        response: 'NO',
                        code: matches.toUpperCase()
                    });
                }

                logdata._response = true;
                logdata._message_count = Array.isArray(matches) ? matches.length : 0;
                this._server.loggelf(logdata);

                let response = {
                    tag: '*',
                    command: 'SEARCH',
                    attributes: []
                };

                if (Array.isArray(matches) && matches.length) {
                    matches.sort((a, b) => a - b);

                    if (isUid) {
                        response.attributes.push({
                            type: 'TEXT',
                            value: matches.join(' ')
                        });
                    } else {
                        let uidList = this.selected.uidList || [];
                        let uidIndex = new Map();
                        let seqList = [];

                        for (let i = 0; i < uidList.length; i++) {
                            uidIndex.set(uidList[i], i + 1);
                        }

                        for (let i = 0; i < matches.length; i++) {
                            let seq = uidIndex.get(matches[i]);
                            if (seq) {
                                seqList.push(seq);
                            }
                        }

                        if (seqList.length) {
                            response.attributes.push({
                                type: 'TEXT',
                                value: seqList.join(' ')
                            });
                        }
                    }
                }

                // append (MODSEQ 123) for queries that include MODSEQ criteria
                if (results.highestModseq && parsed.terms.indexOf('modseq') >= 0) {
                    response.attributes.push([
                        {
                            type: 'atom',
                            value: 'MODSEQ'
                        },
                        {
                            type: 'atom',
                            value: String(results.highestModseq)
                        }
                    ]);
                }

                this.send(imapHandler.compiler(response));

                return callback(null, {
                    response: 'OK'
                });
            }
        );
    },

    parseQueryTerms // expose for testing
};

function isFixedRange(value) {
    value = (value || '').toString();
    return value.indexOf(':') >= 0 && value.indexOf(',') < 0;
}

function getWithinTargetDate(interval) {
    return new Date(Math.floor(Date.now() / 1000) * 1000 - interval * 1000);
}

function parseQueryTerms(terms, uidList) {
    terms = [].concat(terms || []);

    let pos = 0;
    let term;
    let returnTerms = [];
    let parsed = {
        terms: []
    };

    let resolvedUids = 0;
    let maxResolvedUids = Math.max(((uidList && uidList.length) || 0) * MAX_RESOLVED_MAILBOX_COPIES, MIN_RESOLVED_UIDS_LIMIT);
    let resolveSequence = (sequence, isUid) => {
        let messageRange = imapTools.getMessageRange(uidList, sequence, isUid);
        resolvedUids += messageRange.length;
        if (resolvedUids > maxResolvedUids) {
            let err = new Error('Too many messages in sequence sets');
            err.code = 'LIMIT';
            throw err;
        }
        return messageRange;
    };

    let getTerm = level => {
        level = level || 0;
        if (pos >= terms.length) {
            return undefined; // eslint-disable-line no-undefined
        }

        let term = terms[pos++];
        let termType = imapTools.searchSchema[term.toLowerCase()];
        let termCount = termType && termType.length;
        let curTerm = [term.toLowerCase()];

        // MODSEQ is special case as it includes 2 optional arguments
        // If the next argument is a number then there is only one argument,
        // otherwise there is 3 arguments
        if (curTerm[0] === 'modseq') {
            termType = isNaN(terms[pos]) ? termType[0] : termType[1];
            termCount = termType.length;
        }

        if (!termType) {
            // try if it is a sequence set
            if (imapTools.validateSequence(term)) {
                // resolve sequence list to an array of UID values
                curTerm = ['uid', resolveSequence(term, false)];
            } else {
                // no idea what the term is for
                throw new Error('Unknown search term ' + term.toUpperCase());
            }
        } else if (termCount) {
            for (let i = 0, len = termCount; i < len; i++) {
                if (termType[i] === 'expression') {
                    curTerm.push(getTerm(level + 1));
                } else if (termType[i] === 'sequence') {
                    if (!imapTools.validateSequence(terms[pos])) {
                        throw new Error('Invalid sequence set for ' + term.toUpperCase());
                    }
                    // resolve sequence list to an array of UID values
                    {
                        let sequence = terms[pos++];
                        let messageRange = resolveSequence(sequence, true);
                        if (isFixedRange(sequence)) {
                            messageRange.isContiguous = true;
                        }
                        curTerm.push(messageRange);
                    }
                } else {
                    curTerm.push(terms[pos++]);
                }
            }
        }

        if (curTerm[0] === 'charset') {
            parsed.charset = curTerm[1] || '';
        }

        if (imapTools.searchMapping.hasOwnProperty(curTerm[0])) {
            curTerm = normalizeTerm(curTerm, imapTools.searchMapping[curTerm[0]]);
        }

        // return multiple values at once, should be already formatted
        if (typeof curTerm[0] === 'object') {
            return curTerm;
        }

        // keep a list of used terms
        if (parsed.terms.indexOf(curTerm[0]) < 0) {
            parsed.terms.push(curTerm[0]);
        }

        let response = {
            key: curTerm[0]
        };

        switch (response.key) {
            case 'not':
                // make sure not is not an array, instead return several 'not' expressions
                response = [].concat(curTerm[1] || []).map(val => ({
                    key: 'not',
                    value: val
                }));

                if (response.length === 1) {
                    response = response[0];
                }

                break;

            case 'or':
                // ensure that value is always an array
                response.value = [].concat(curTerm.slice(1) || []);
                break;

            case 'header':
                response.header = (curTerm[1] || '').toString().toLowerCase();
                response.value = (curTerm[2] || '').toString(); // empty header value means that the header key must be present
                break;

            case 'date':
            case 'internaldate':
                {
                    let dateval = (curTerm[2] || '').toString();
                    if (!imapTools.validateSearchDate(dateval)) {
                        throw new Error('Invalid date argument for ' + term.toUpperCase());
                    }
                    response.operator = curTerm[1];
                    response.value = dateval;
                }
                break;

            case 'size':
                if (isNaN(curTerm[2])) {
                    throw new Error('Invalid size argument for ' + response.key);
                }
                response.operator = curTerm[1];
                response.value = Number(curTerm[2]) || 0;
                break;

            case 'modseq':
                if (isNaN(curTerm[curTerm.length - 1])) {
                    throw new Error('Invalid MODSEQ argument');
                }
                response.value = Number(curTerm[curTerm.length - 1]) || 0;
                break;

            case 'older':
            case 'younger':
                {
                    let interval = (curTerm[1] || '').toString();
                    if (!/^[1-9]\d*$/.test(interval)) {
                        throw new Error('Invalid interval argument for ' + term.toUpperCase());
                    }
                    interval = Number(interval);
                    if (!Number.isSafeInteger(interval) || interval > MAX_IMAP_NUMBER) {
                        throw new Error('Invalid interval argument for ' + term.toUpperCase());
                    }

                    response.key = 'internaldate';
                    response.operator = curTerm[0] === 'older' ? '<=' : '>=';
                    response.value = getWithinTargetDate(interval);
                }
                break;

            default:
                if (curTerm.length) {
                    response.value = curTerm.length > 2 ? curTerm.slice(1) : curTerm[1];
                }
        }

        return response;
    };

    while (typeof (term = getTerm()) !== 'undefined') {
        if (Array.isArray(term)) {
            // flatten arrays
            returnTerms.push(...term);
        } else {
            returnTerms.push(term);
        }
    }

    parsed.terms.sort();
    parsed.query = returnTerms;

    return parsed;
}

function normalizeTerm(term, mapping) {
    let flags;

    let result = [mapping.key].concat(mapping.value.map(val => (val === '$1' ? term[1] : val)));

    if (result[0] === 'flag') {
        flags = [];
        result.forEach((val, i) => {
            if (i && i % 2 !== 0) {
                flags.push({
                    key: 'flag',
                    value: val,
                    exists: !!result[i + 1]
                });
            }
        });
        return flags;
    }

    return result;
}
