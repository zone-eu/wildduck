/* eslint no-control-regex: 0 */
'use strict';

const os = require('os');
const punycode = require('punycode.js');
const domainToUnicode = require('../imap-core/lib/domain-to-unicode');
const { MAX_DOMAIN_LENGTH } = require('../imap-core/lib/domain-to-ascii');
const libmime = require('libmime');
const consts = require('./consts');
const errors = require('./errors');
const fs = require('fs');
const he = require('he');
const pathlib = require('path');
const crypto = require('crypto');
const net = require('net');
const ipaddr = require('ipaddr.js');
const ObjectId = require('mongodb').ObjectId;
const log = require('npmlog');
const addressparser = require('nodemailer/lib/addressparser');
const https = require('https');
const packageData = require('../package.json');
const redisUrl = require('./redis-url');

let templates = false;

function checkRangeQuery(uids, ne, isContiguous = false) {
    // If isContiguous is true, assume the original criteria was a fixed range and skip gap checks.

    if (!uids.length) {
        // an empty set matches nothing, its negation matches everything
        return { [!ne ? '$in' : '$nin']: [] };
    }

    if (uids.length === 1) {
        return {
            [!ne ? '$eq' : '$ne']: uids[0]
        };
    }

    // uids are sorted ascending; check for a single unbroken run
    let contiguous = isContiguous;
    if (!contiguous) {
        contiguous = true;
        for (let i = 1, len = uids.length; i < len; i++) {
            if (uids[i] !== uids[i - 1] + 1) {
                contiguous = false;
                break;
            }
        }
    }

    if (contiguous) {
        let range = {
            $gte: uids[0],
            $lte: uids[uids.length - 1]
        };
        return !ne ? range : { $not: range };
    }

    // Dense set (few gaps): bound it with a range and exclude the gaps instead of enumerating
    // every uid into a huge $in. { $gte, $lte, $nin } matches the same uids but scans the index
    // once rather than seeking per value. Bail to $in once gaps outnumber the uids (sparse set).
    if (!ne) {
        let gaps = [];
        let dense = true;
        for (let i = 1, len = uids.length; i < len && dense; i++) {
            for (let missing = uids[i - 1] + 1; missing < uids[i]; missing++) {
                gaps.push(missing);
                if (gaps.length > uids.length) {
                    dense = false;
                    break;
                }
            }
        }

        if (dense) {
            return {
                $gte: uids[0],
                $lte: uids[uids.length - 1],
                $nin: gaps
            };
        }
    }

    // sparse set, or a negated match whose range form would need disjoint ranges
    return {
        [!ne ? '$in' : '$nin']: uids
    };
}

function normalizeDomain(domain) {
    domain = (domain || '').toLowerCase().trim();
    try {
        // the time the conversion takes grows with the square of the length
        if (domain.length <= MAX_DOMAIN_LENGTH && /xn--/.test(domain)) {
            domain = punycode.toUnicode(domain).normalize('NFC').toLowerCase().trim();
        }
    } catch (E) {
        // ignore
    }

    return domain;
}

function normalizeAddress(address, withNames, options) {
    if (typeof address === 'string') {
        address = {
            address
        };
    }
    if (!address || !address.address) {
        return '';
    }

    options = options || {};

    let removeLabel = typeof options.removeLabel === 'boolean' ? options.removeLabel : false;
    let removeDots = typeof options.removeDots === 'boolean' ? options.removeDots : false;

    let user = address.address.substr(0, address.address.lastIndexOf('@')).normalize('NFC').toLowerCase().trim();

    if (removeLabel) {
        user = user.replace(/\+[^@]*$/, '');
    }

    if (removeDots) {
        user = user.replace(/\./g, '');
    }

    let domain = normalizeDomain(address.address.substr(address.address.lastIndexOf('@') + 1));

    let addr = user + '@' + domain;

    if (withNames) {
        return {
            name: address.name || '',
            address: addr
        };
    }

    return addr;
}

/**
 * Generate a list of possible wildcard addresses by generating all possible
 * substrings of the username email address part.
 *
 * @param {String} username - The username part of the email address.
 * @param {String} domain - The domain part of the email address.
 * @return {Array} The list of all possible username wildcard addresses,
 *   that would match this email address (as given by the params).
 */
function getWildcardAddresses(username, domain) {
    if (typeof username !== 'string' || typeof domain !== 'string') {
        return [];
    }

    let result = ['*@' + domain];
    // <= generates the 'simple' wildcard (a la '*@') address.
    for (let i = 1; i < Math.min(username.length, consts.MAX_ALLOWED_WILDCARD_LENGTH) + 1; i++) {
        result.unshift('*' + username.substr(-i) + '@' + domain);
        result.unshift(username.substr(0, i) + '*@' + domain);
    }

    return result;
}

// returns a redis config object with a retry strategy
function redisConfig(defaultConfig) {
    return {
        // some defaults
        showFriendlyErrorStack: true,
        retryStrategy(times) {
            const delay = !times ? 1000 : Math.min(2 ** times * 500, 15 * 1000);
            log.info('Redis', 'Connection retry times=%s delay=%s', times, delay);
            return delay;
        },
        connectionName: `${packageData.name}@${packageData.version}[${process.pid}]`,
        ...(typeof defaultConfig === 'string' ? redisUrl(defaultConfig) : defaultConfig || {}) // unwrap other config
    };
}

function decodeAddresses(addresses) {
    addresses.forEach(address => {
        address.name = (address.name || '').toString();
        if (address.name) {
            try {
                address.name = libmime.decodeWords(address.name);
            } catch (E) {
                //ignore, keep as is
            }
        }
        if (/@xn--/.test(address.address)) {
            const domainStart = address.address.lastIndexOf('@') + 1;
            address.address = address.address.slice(0, domainStart) + domainToUnicode(address.address.slice(domainStart));
        }
        if (address.group) {
            decodeAddresses(address.group);
        }
    });
}

function flatAddresses(addresses) {
    let list = [];
    let walk = address => {
        if (address.address) {
            list.push(address);
        } else if (address.group) {
            address.group.forEach(walk);
        }
    };
    walk(addresses);
    return list;
}

async function getCachedTotal(redis, key, count, cached) {
    if (cached === undefined) {
        cached = await redis.get(key);
    }
    if (cached !== null && !isNaN(cached) && Number(cached) >= 0) {
        return Number(cached);
    }

    const total = await count();
    await redis.multi().set(key, total).expire(key, consts.MAILBOX_COUNTER_TTL).exec();
    return total;
}

async function getMailboxCounter(db, mailbox, type) {
    const key = `${type || 'total'}:${mailbox}`;
    const query = type ? { mailbox, [type]: true } : { mailbox };
    try {
        return await getCachedTotal(db.redis, key, () => db.database.collection('messages').countDocuments(query));
    } catch (err) {
        errors.notify(err);
        throw err;
    }
}

const usageFields = ['mailboxes', 'labels', 'asps', 'mcptokens', 'filters'];
const usageKey = (user, name) => `user-usage:{${user}}:${name}`;
const usageKeys = user => usageFields.map(name => usageKey(user, name));

async function getUsage(db, user, cached) {
    const usage = {};
    await Promise.all(
        usageFields.map(async (name, i) => {
            const database = name === 'asps' || name === 'mcptokens' ? db.users : db.database;
            const count = () => database.collection(name).countDocuments({ user }, { maxTimeMS: consts.DB_MAX_TIME_USERS });
            usage[name] = cached ? await getCachedTotal(db.redis, usageKey(user, name), count, cached[i]) : await count();
        })
    );
    return usage;
}

async function updateUsage(redis, user, name, delta) {
    if (!redis) {
        return;
    }
    try {
        if (name === 'asps' || name === 'mcptokens') {
            await redis.del(usageKey(user, name));
        } else if (name) {
            await redis.cachedcounter(usageKey(user, name), delta, consts.MAILBOX_COUNTER_TTL);
        } else {
            await redis.del(...usageKeys(user));
        }
    } catch (err) {
        // The resource write has already committed.
        log.error('Redis', 'Failed to update usage: %s', err.message);
    }
}

function getMessageRetentionState(mailboxData, addedAt = Date.now()) {
    const retention = mailboxData?.retention || 0;

    if (!retention) {
        return {
            retention: 0,
            exp: false
        };
    }

    return {
        retention,
        exp: true,
        rdate: addedAt + retention
    };
}

function applyMessageRetention(messageData, mailboxData, addedAt = Date.now()) {
    const retentionState = getMessageRetentionState(mailboxData, addedAt);

    messageData.retentionTime = addedAt;
    messageData.retention = retentionState.retention;
    messageData.exp = retentionState.exp;

    if ('rdate' in retentionState) {
        messageData.rdate = retentionState.rdate;
    } else {
        delete messageData.rdate;
    }

    return messageData;
}

const getAccountCounterVersionKey = user => `account-counters:{${user.toString()}}:version`;
const getTrackedLabelsKey = user => `account-counters:{${user.toString()}}:labels`;

async function getAccountCounterVersion(redis, user) {
    return (await redis.get(getAccountCounterVersionKey(user))) || '0';
}

// Share cold counts within a worker, separately for each database and account version.
const pendingAccountCounters = new WeakMap();

async function getVersionedAccountCounter(db, user, name, loader) {
    const versionKey = getAccountCounterVersionKey(user);
    const version = await getAccountCounterVersion(db.redis, user);
    const cacheKey = `account-counters:{${user.toString()}}:${version}:${name}`;
    let pending = pendingAccountCounters.get(db);
    if (!pending) {
        pending = new Map();
        pendingAccountCounters.set(db, pending);
    }
    if (pending.has(cacheKey)) {
        return pending.get(cacheKey);
    }

    const counting = (async () => {
        const cached = await db.redis.get(cacheKey);
        if (cached !== null) {
            return Number(cached);
        }

        const value = await loader();
        // A concurrent change makes this snapshot unsuitable for caching. Return it
        // uncached instead of repeatedly scanning an actively changing account.
        await db.redis.setversionedvalue(versionKey, cacheKey, version, String(value), consts.LABEL_COUNTER_TTL);
        return value;
    })();
    pending.set(cacheKey, counting);
    try {
        return await counting;
    } finally {
        pending.delete(cacheKey);
    }
}

async function trackLabels(redis, user, labels) {
    const values = [...new Set(labels)];
    if (!values.length) {
        return;
    }

    const key = getTrackedLabelsKey(user);
    await redis.multi().sadd(key, ...values).expire(key, consts.LABEL_COUNTER_TTL).exec();
}

async function getTrackedLabels(redis, user) {
    return redis.smembers(getTrackedLabelsKey(user));
}

async function bumpAccountCounterVersion(redis, user) {
    const key = getAccountCounterVersionKey(user);
    await redis.set(key, crypto.randomBytes(12).toString('hex'), 'EX', consts.LABEL_COUNTER_TTL);
}

async function getUserMailboxIds(db, user, searchable = false) {
    const query = { user };
    if (searchable) {
        // Match the mailbox scope used by getSearchableMailboxQuery in prepare-search-filter.
        query.specialUse = { $nin: ['\\Junk', '\\Trash'] };
    }
    const mailboxes = await db.database
        .collection('mailboxes')
        .find(
            query,
            {
                projection: { _id: true },
                maxTimeMS: consts.DB_MAX_TIME_MAILBOXES
            }
        )
        .toArray();
    return mailboxes.map(mailbox => mailbox._id);
}

async function getLabelCounter(db, user, label, type, searchable = false) {
    try {
        await trackLabels(db.redis, user, [label]);
        const labelData = await db.database.collection('labels').findOne(
            { user, name: label, deleting: { $ne: true } },
            { projection: { _id: true }, maxTimeMS: consts.DB_MAX_TIME_MAILBOXES }
        );
        if (!labelData) {
            return 0;
        }
        return await getLabelCounterById(db, user, labelData._id, type, searchable);
    } catch (err) {
        errors.notify(err);
        throw err;
    }
}

async function getLabelCounterById(db, user, label, type, searchable = false) {
    try {
        // Use a distinct cache namespace from releases that filtered individual messages by searchable.
        const name = `label-mailboxes:${label.toString()}:${searchable ? 'searchable' : 'all'}:${type || 'total'}`;
        return await getVersionedAccountCounter(db, user, name, async () => {
            const mailboxIds = await getUserMailboxIds(db, user, searchable);
            if (!mailboxIds.length) {
                return 0;
            }

            const query = {
                mailbox: { $in: mailboxIds },
                labels: label
            };
            if (type) {
                query[type] = true;
            }
            return db.database.collection('messages').countDocuments(query, { maxTimeMS: consts.DB_MAX_TIME_MESSAGES_SEARCH });
        });
    } catch (err) {
        errors.notify(err);
        throw err;
    }
}

const systemFlagQueries = new Map([
    ['answered', { flags: '\\Answered' }],
    ['flagged', { flagged: true }],
    ['deleted', { undeleted: false }],
    ['draft', { draft: true }]
]);

// Seen and unread are derived from the per-mailbox total and unseen counters.
async function sumMailboxCounters(db, user, flag, searchable) {
    const countMailbox =
        flag === 'unread'
            ? mailbox => getMailboxCounter(db, mailbox, 'unseen')
            : async mailbox => {
                  const [total, unseen] = await Promise.all([getMailboxCounter(db, mailbox), getMailboxCounter(db, mailbox, 'unseen')]);
                  return total - unseen;
              };
    const mailboxIds = await getUserMailboxIds(db, user, searchable);
    const counts = await Promise.all(mailboxIds.map(countMailbox));
    const sum = counts.reduce((acc, count) => acc + count, 0);
    // Separate mailbox counters can briefly diverge during a concurrent update.
    return Math.max(0, sum);
}

// Keep the library helper's all-mailbox default; API routes explicitly pass their searchable default.
async function getFlagCounter(db, user, flag, type, searchable = false) {
    const usesMailboxCounters = flag === 'seen' || flag === 'unread';
    if (!usesMailboxCounters && !systemFlagQueries.has(flag)) {
        throw new Error('Unsupported system flag');
    }
    // A seen message cannot also be unseen.
    if (flag === 'seen' && type === 'unseen') {
        return 0;
    }

    try {
        const counterType = usesMailboxCounters ? 'total' : type || 'total';
        // Use a distinct cache namespace from releases that filtered individual messages by searchable.
        return await getVersionedAccountCounter(db, user, `flag-mailboxes:${flag}:${searchable ? 'searchable' : 'all'}:${counterType}`, async () => {
            if (usesMailboxCounters) {
                return sumMailboxCounters(db, user, flag, searchable);
            }

            const mailboxIds = await getUserMailboxIds(db, user, searchable);
            if (!mailboxIds.length) {
                return 0;
            }

            const query = {
                mailbox: { $in: mailboxIds },
                ...systemFlagQueries.get(flag)
            };
            if (type === 'unseen') {
                query.unseen = true;
            }
            return db.database.collection('messages').countDocuments(query, { maxTimeMS: consts.DB_MAX_TIME_MESSAGES_SEARCH });
        });
    } catch (err) {
        errors.notify(err);
        throw err;
    }
}

async function getFlaggedCounter(db, user, type, searchable = false) {
    return getFlagCounter(db, user, 'flagged', type, searchable);
}

async function getUserLabels(db, user, counters = false, searchable = false) {
    const records = await db.database
        .collection('labels')
        .find({ user, deleting: { $ne: true } }, { projection: { name: 1, metaData: 1 }, maxTimeMS: consts.DB_MAX_TIME_MAILBOXES })
        .sort({ name: 1 })
        .toArray();
    let countersById = new Map();
    if (counters && records.length) {
        await trackLabels(
            db.redis,
            user,
            records.map(record => record.name)
        );

        const mailboxIds = await getUserMailboxIds(db, user, searchable);
        if (mailboxIds.length) {
            const labelIds = records.map(record => record._id);
            const match = { mailbox: { $in: mailboxIds }, labels: { $in: labelIds } };
            const counterRows = await db.database
                .collection('messages')
                .aggregate(
                    [
                        { $match: match },
                        {
                            $project: {
                                labels: { $setIntersection: [{ $ifNull: ['$labels', []] }, { $literal: labelIds }] },
                                unseen: true
                            }
                        },
                        { $unwind: '$labels' },
                        { $match: { labels: { $in: labelIds } } },
                        {
                            $group: {
                                _id: '$labels',
                                total: { $sum: 1 },
                                unseen: { $sum: { $cond: ['$unseen', 1, 0] } }
                            }
                        }
                    ],
                    { maxTimeMS: consts.DB_MAX_TIME_MESSAGES_SEARCH }
                )
                .toArray();
            countersById = new Map(counterRows.map(row => [row._id.toString(), row]));
        }
    }

    const labels = [];
    for (const record of records) {
        const entry = {
            id: record._id.toString(),
            name: record.name,
            metaData: record.metaData
        };
        if (counters) {
            const counter = countersById.get(record._id.toString());
            entry.total = counter?.total || 0;
            entry.unseen = counter?.unseen || 0;
        }
        labels.push(entry);
    }
    return labels;
}

function renderEmailTemplate(tags, template) {
    let result = JSON.parse(JSON.stringify(template));

    let specialTags = {
        TIMESTAMP: Date.now(),
        HOSTNAME: tags.DOMAIN || os.hostname()
    };

    let walk = (node, nodeKey) => {
        if (!node) {
            return;
        }

        Object.keys(node || {}).forEach(key => {
            if (!node[key] || ['content'].includes(key)) {
                return;
            }

            if (Array.isArray(node[key])) {
                return node[key].forEach(child => walk(child, nodeKey));
            }

            if (typeof node[key] === 'object') {
                return walk(node[key], key);
            }

            if (typeof node[key] === 'string') {
                let isHTML = /html/i.test(key);
                node[key] = node[key].replace(/\[([^\]]+)\]/g, (match, tag) => {
                    if (tag in tags) {
                        return isHTML ? he.encode(tags[tag]) : tags[tag];
                    } else if (tag in specialTags) {
                        return isHTML ? he.encode((specialTags[tag] || '').toString()) : specialTags[tag];
                    }
                    return match;
                });
                return;
            }
        });
    };

    walk(result, false);

    return result;
}

async function getEmailTemplates(tags) {
    if (templates) {
        return templates.map(template => renderEmailTemplate(tags, template));
    }
    let templateFolder = pathlib.join(__dirname, '..', 'emails');
    let files = await fs.promises.readdir(templateFolder);

    files = files.sort((a, b) => a.localeCompare(b));

    let filesMap = new Map();

    for (let file of files) {
        let fParts = pathlib.parse(file);
        try {
            let value = await fs.promises.readFile(pathlib.join(templateFolder, file));

            let ext = fParts.ext.toLowerCase();
            let name = fParts.name.toLowerCase();
            if (name.indexOf('.') >= 0) {
                name = name.substr(0, name.indexOf('.'));
            }

            let type = false;
            switch (ext) {
                case '.json': {
                    try {
                        value = JSON.parse(value.toString('utf-8'));
                        type = 'message';
                    } catch (E) {
                        //ignore?
                    }
                    break;
                }
                case '.html':
                case '.htm':
                    value = value.toString('utf-8');
                    type = 'html';
                    break;
                case '.text':
                case '.txt':
                    value = value.toString('utf-8');
                    type = 'text';
                    break;
                default: {
                    if (name.length < fParts.name.length) {
                        type = 'attachment';
                        value = {
                            filename: fParts.base.substr(name.length + 1),
                            content: value.toString('base64'),
                            encoding: 'base64'
                        };
                    }
                }
            }

            if (type) {
                if (!filesMap.has(name)) {
                    filesMap.set(name, {});
                }
                if (type === 'attachment') {
                    if (!filesMap.get(name).attachments) {
                        filesMap.get(name).attachments = [value];
                    } else {
                        filesMap.get(name).attachments.push(value);
                    }
                } else {
                    filesMap.get(name)[type] = value;
                }
            }
        } catch (err) {
            // ignore
        }
    }

    let newTemplates = Array.from(filesMap)
        .map(entry => {
            let name = escapeRegexStr(entry[0]);
            entry = entry[1];
            if (!entry.message || entry.disabled) {
                return false;
            }

            if (entry.html) {
                entry.message.html = entry.html;
            }

            if (entry.text) {
                entry.message.text = entry.text;
            }

            if (entry.attachments) {
                entry.message.attachments = [].concat(entry.message.attachments || []).concat(entry.attachments);

                if (entry.message.html) {
                    entry.message.attachments.forEach(attachment => {
                        if (entry.message.html.indexOf(attachment.filename) >= 0) {
                            // replace html image link with a link to the attachment
                            let fname = escapeRegexStr(attachment.filename);
                            entry.message.html = entry.message.html.replace(
                                new RegExp('(["\'])(?:.\\/)?(?:' + name + '.)?' + fname + '(?=["\'])', 'g'),
                                (m, p) => {
                                    attachment.cid = attachment.cid || crypto.randomBytes(8).toString('hex') + '-[TIMESTAMP]@[DOMAIN]';
                                    return p + 'cid:' + attachment.cid;
                                }
                            );
                        }
                    });
                }
            }

            if (entry.text) {
                entry.message.text = entry.text;
            }

            return entry.message;
        })
        .filter(entry => entry && !entry.disabled);

    templates = newTemplates;
    return templates.map(template => renderEmailTemplate(tags, template));
}

/**
 * Checks if the session has the given mailbox selected. Responses that name a sequence number are
 * only meaningful for the mailbox the session is in.
 *
 * @param {Object} session IMAP session
 * @param {ObjectId} mailboxId Mailbox to compare against
 * @returns {Boolean} true if the session has this mailbox selected
 */
function isSelectedMailbox(session, mailboxId) {
    return !!(session && session.selected && session.selected.mailbox && mailboxId && session.selected.mailbox.toString() === mailboxId.toString());
}

// regex specials, plus the null byte: MongoDB refuses a pattern that contains a raw one
const REGEX_ESCAPE = /[-[\]/{}()*+?.\\^$|\0]/g;

function escapeRegexStr(string) {
    return string.replace(REGEX_ESCAPE, c => (c === '\0' ? '\\x00' : '\\' + c));
}

function getRelayData(url) {
    let urlparts;
    try {
        urlparts = new URL(url);
    } catch {
        urlparts = {};
    }
    let hostname = urlparts.hostname || '';
    if (/^\[[^\]]+\]$/.test(hostname)) {
        hostname = hostname.slice(1, -1);
    }
    let targetMx = {
        host: hostname,
        port: urlparts.port || 25,
        auth:
            urlparts.username || urlparts.password
                ? {
                      user: decodeURIComponent(urlparts.username || ''),
                      pass: decodeURIComponent(urlparts.password || '')
                  }
                : false,
        secure: urlparts.protocol === 'smtps:',
        A: [].concat(net.isIPv4(hostname) ? hostname : []),
        AAAA: [].concat(net.isIPv6(hostname) ? hostname : [])
    };
    let data = {
        mx: [
            {
                priority: 0,
                mx: true,
                exchange: targetMx.host,
                A: targetMx.A,
                AAAA: targetMx.AAAA
            }
        ],
        mxPort: targetMx.port,
        mxAuth: targetMx.auth,
        mxSecure: targetMx.secure,
        url
    };

    return data;
}

function isId(value) {
    if (!value) {
        // obviously
        return false;
    }

    if (typeof value === 'object' && ObjectId.isValid(value)) {
        return true;
    }

    if (typeof value === 'string' && /^[a-fA-F0-9]{24}$/.test(value) && ObjectId.isValid(value)) {
        return true;
    }

    return false;
}

function uview(address) {
    if (!address) {
        return '';
    }

    if (typeof address !== 'string') {
        address = address.toString() || '';
    }

    let atPos = address.indexOf('@');
    if (atPos < 0) {
        return address.replace(/\./g, '').toLowerCase();
    } else {
        return (address.substr(0, atPos).replace(/\./g, '') + address.substr(atPos)).toLowerCase();
    }
}

function validationErrors(validationResult) {
    const errors = {};
    if (validationResult.error && validationResult.error.details) {
        validationResult.error.details.forEach(detail => {
            if (!errors[detail.path]) {
                errors[detail.path] = detail.message;
            }
        });
    }
    return errors;
}

function checkSocket(socket) {
    if (!socket || socket.destroyed || socket.readyState !== 'open') {
        throw new Error('Socket not open');
    }
}

function getHostname(req) {
    let host =
        []
            .concat(req.headers.host || [])
            .concat(req.authority || [])
            .concat(req.ip || [])
            .shift() || '';
    host = host.split(':').shift();

    if (host) {
        host = normalizeDomain(host);
    }

    return host;
}

function normalizeIp(ip) {
    ip = (ip || '').toString().toLowerCase().trim();

    if (/^[a-f0-9:]+:(\d+\.){3}\d+$/.test(ip)) {
        // remove pseudo IPv6 prefix
        ip = ip.replace(/^[a-f0-9:]+:((\d+\.){3}\d+)$/, '$1');
    }

    if (net.isIPv6(ip)) {
        // use the short version
        return ipaddr.parse(ip).toString();
    }

    return ip;
}

function prepareArmoredPubKey(pubKey) {
    pubKey = (pubKey || '').toString().replace(/\r?\n/g, '\n').trim();
    if (/^-----[^-]+-----\n/.test(pubKey) && !/\n\n/.test(pubKey)) {
        // header is missing, add blank line after first newline
        pubKey = pubKey.replace(/\n/, '\n\n');
    }
    return pubKey;
}

function getPGPUserId(pubKey) {
    let name = '';
    let address = '';

    if (!pubKey || !pubKey.users || !pubKey.users.length) {
        return { name, address };
    }

    let userData = pubKey.users.find(u => u && u.userID && (u.userID.userID || u.userID.name || u.userID.email));
    if (!userData) {
        return { name, address };
    }

    name = userData.userID.name || '';
    address = userData.userID.address || '';

    if (!name || !address) {
        let user = addressparser(userData.userID.userID);
        if (user && user.length) {
            if (!address && user[0].address) {
                address = normalizeAddress(user[0].address);
            }
            if (!name && user[0].name) {
                try {
                    name = libmime.decodeWords(user[0].name || '').trim();
                } catch (E) {
                    // failed to parse value
                    name = user[0].name || '';
                }
            }
        }
    }

    return { name, address };
}

function getUserEncryptionKey(userData) {
    if (userData.smimeCerts && userData.smimeCerts.length) {
        return {
            type: 'smime',
            certs: userData.smimeCerts,
            cipher: userData.smimeCipher || consts.SMIME_DEFAULT_CIPHER,
            keyTransport: userData.smimeKeyTransport || consts.SMIME_DEFAULT_RSA_KEY_TRANSPORT
        };
    }
    if (userData.pubKey) {
        return { type: 'pgp', key: userData.pubKey };
    }
    return false;
}

function formatFingerprint(fingerprint) {
    if (typeof fingerprint === 'string') {
        return fingerprint.match(/.{1,2}/g).join(':');
    }

    let out = [];
    for (let nr of fingerprint) {
        out.push((nr < 0x10 ? '0' : '') + nr.toString(16).toLowerCase());
    }
    return out.join(':');
}

function getEnabled2fa(enabled2fa) {
    let list = Array.isArray(enabled2fa) ? enabled2fa : [].concat(enabled2fa ? 'totp' : []);

    if (list.includes('u2f')) {
        let listSet = new Set(list);
        listSet.delete('u2f');
        listSet.add('webauthn'); // legacy U2F entries are handled through WebAuthn endpoints
        list = Array.from(listSet);
    }

    return list;
}

/**
 * Formats a date as a RFC 5322 Date header value
 *
 * @param {Date} date Date to format
 * @returns {String} Date value for the Date header, eg. "Tue, 25 Aug 2026 12:00:00 +0000"
 */
function formatDateHeader(date) {
    return date.toUTCString().replace(/GMT/, '+0000');
}

function roundTime(seconds) {
    let days = Math.floor(seconds / (24 * 3600));
    if (days) {
        return `${days} ${days === 1 ? 'day' : 'days'}`;
    }

    let hours = Math.floor(seconds / 3600);
    if (hours) {
        return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
    }

    let minutes = Math.floor(seconds / 60);
    if (minutes) {
        return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
    }

    return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
}

function parsePemBundle(bundle) {
    bundle = (bundle || '').toString().split(/\r?\n/).join('\x00');
    let matches = bundle.match(/[-]{3,}BEGIN [^-]+[-]{3,}.*?[-]{3,}END [^-]+[-]{3,}/g);
    if (matches) {
        matches = Array.from(matches).map(cert => cert.replace(/\x00/g, '\n') + '\n');
    }
    return matches;
}

function buildCertChain(cert, ca) {
    return [cert]
        .concat(ca || [])
        .flatMap(ca => ca)
        .map(ca => ca.trim() + '\n')
        .filter(ca => ca.trim())
        .join('\n');
}

const httpsAgent = new https.Agent({
    keepAlive: true,
    maxSockets: 4 * 256, // 4 * maxFreeSockets value
    maxFreeSockets: 256, // default value
    timeout: 10 * 1000 // 10 seconds timeout
});

function checkPwnedPassword(password, opts = {}) {
    const PREFIX_LENGTH = 5;
    const API_URL = opts.url || 'https://api.pwnedpasswords.com/range/';
    const API_TIMEOUT = 1000;
    const HTTP_STATUS_OK = 200;
    const HTTP_STATUS_NOT_FOUND = 404;

    function hash(password) {
        const shasum = crypto.createHash('sha1');
        shasum.update(password);
        return shasum.digest('hex');
    }

    function get(hashedPasswordPrefix) {
        const opts = {
            timeout: API_TIMEOUT,
            agent: httpsAgent
        };

        return new Promise((resolve, reject) => {
            const req = https
                .get(API_URL + hashedPasswordPrefix, opts, res => {
                    let data = '';

                    // According to API spec, 404 is returned when no hash found, so it is a valid response.
                    if (res.statusCode !== HTTP_STATUS_OK && res.statusCode !== HTTP_STATUS_NOT_FOUND) {
                        return reject(new Error(`Failed to load pwnedpasswords API: ${res.statusCode}`));
                    }

                    res.on('data', chunk => {
                        data += chunk;
                    });

                    res.on('end', () => {
                        resolve(data);
                    });

                    return true;
                })
                .on('error', err => {
                    reject(err);
                })
                .on('timeout', () => {
                    req.destroy();
                    reject(new Error('pwnedpassword API timeout'));
                });
        });
    }

    if (typeof password !== 'string') {
        const err = new Error('Input password must be a string.');
        return Promise.reject(err);
    }

    const hashedPassword = hash(password);
    const hashedPasswordPrefix = hashedPassword.substring(0, PREFIX_LENGTH);
    const hashedPasswordSuffix = hashedPassword.substring(PREFIX_LENGTH);

    function checkRes(res) {
        const count = Number(
            res
                .split('\n')
                .map(line => line.split(':'))
                .find(([suffix]) => suffix.toLowerCase() === hashedPasswordSuffix)?.[1] ?? 0
        );

        return { count, lines: res };
    }

    if (opts.cache) {
        return checkRes(opts.cache);
    }

    return get(hashedPasswordPrefix)
        .then(res => checkRes(res))
        .catch(err => {
            throw err;
        });
}

function parseFilterQueryText(queryText) {
    if (!queryText || typeof queryText !== 'string') {
        return { andTerms: [], orTerms: [] };
    }

    const normalized = queryText.trim();

    const { cleanQuery, phrases: exactPhrases } = extractQuotedPhrases(normalized);

    const replaceRegex = /^\s*OR\s*|\s*OR\s*$/g;

    const orParts = cleanQuery.split(/\s+OR\s+/).map(part => (part ? part.replace(replaceRegex, '') : '')); // Has to be uppercase

    const orTerms = [];
    const andTerms = [];

    if (orParts.length === 1) {
        const terms = cleanQuery.split(/[,\s]+/).filter(term => term.length > 0);
        andTerms.push(...terms);
    } else {
        for (const part of orParts) {
            const trimmedPart = part.trim();
            if (trimmedPart) {
                orTerms.push(trimmedPart);
            }
        }
    }

    return { andTerms, orTerms, exactPhrases };
}

function filterQueryTermMatches(text, term, exactPhrases = []) {
    text = text.toLowerCase();
    const phraseMatch = term.match(/__PHRASE_(\d+)__/);

    if (phraseMatch) {
        const phraseIndex = parseInt(phraseMatch[1], 10);
        const exactPhrase = exactPhrases[phraseIndex];

        if (exactPhrase) {
            return text.includes(exactPhrase.trim().toLowerCase());
        }
        return false;
    }

    term = term.toLowerCase();

    if (term.includes(' ') || term.includes(',')) {
        const words = term.split(/[,\s]+/).filter(term => term.length > 0);
        return words.every(word => text.includes(word));
    }

    return text.includes(term);
}

function extractQuotedPhrases(query) {
    const phrases = [];
    let cleanQuery = query;

    const quoteRegex = /"([^"]*)"/g;
    let match;
    let index = 0;

    while ((match = quoteRegex.exec(query)) !== null) {
        const phrase = match[1].trim();
        if (phrase) {
            phrases.push(phrase);
            cleanQuery = cleanQuery.replace(match[0], `__PHRASE_${index}__`);
            index++;
        }
    }

    return { cleanQuery, phrases };
}

module.exports = {
    normalizeAddress,
    normalizeDomain,
    normalizeIp,
    getHostname,
    getWildcardAddresses,
    redisConfig,
    checkRangeQuery,
    decodeAddresses,
    flatAddresses,
    getMailboxCounter,
    getMessageRetentionState,
    applyMessageRetention,
    getLabelCounter,
    getFlaggedCounter,
    getFlagCounter,
    getUserLabels,
    trackLabels,
    getTrackedLabels,
    bumpAccountCounterVersion,
    usageKeys,
    getUsage,
    updateUsage,
    getEmailTemplates,
    getRelayData,
    isId,
    uview,
    escapeRegexStr,
    isSelectedMailbox,
    validationErrors,
    checkSocket,
    prepareArmoredPubKey,
    getPGPUserId,
    formatFingerprint,
    formatDateHeader,
    getUserEncryptionKey,
    getEnabled2fa,
    roundTime,
    parsePemBundle,
    buildCertChain,
    checkPwnedPassword,
    parseFilterQueryText,
    filterQueryTermMatches,
    extractQuotedPhrases,

    formatMetaData: metaData => {
        if (typeof metaData === 'string') {
            try {
                metaData = JSON.parse(metaData);
            } catch (err) {
                // ignore
            }
        }
        return metaData || {};
    }
};
