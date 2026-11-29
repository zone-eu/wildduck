'use strict';

const SeqIndex = require('@zone-eu/seq-index');
const RelaxedBody = require('nodemailer/lib/dkim/relaxed-body');
const MessageSplitter = require('./message-splitter');
const Headers = require('@zone-eu/mailsplit').Headers;
const seqIndex = new SeqIndex();
const GridFSBucket = require('mongodb').GridFSBucket;
const { randomUUID: uuid } = require('crypto');
const os = require('os');
const hostname = os.hostname().toLowerCase();
const addressparser = require('nodemailer/lib/addressparser');
const punycode = require('punycode.js');
const crypto = require('crypto');
const tools = require('./tools');
const consts = require('./consts');
const plugins = require('./plugins');
const PassThrough = require('stream').PassThrough;
const { finished } = require('stream/promises');
const util = require('util');

class Maildropper {
    constructor(options) {
        this.options = options || {};
        this.db = options.db;
        this.zone = options.zone;
        this.collection = options.collection;
        this.gfs = options.gfs;
        this.maxQueueTime = Number(options.maxQueueTime) || consts.MAX_QUEUE_TIME;

        this.gridstore =
            options.gridstore ||
            new GridFSBucket(this.db.senderDb, {
                bucketName: this.gfs
            });
    }

    checkLoop(envelope, deliveries) {
        if (envelope.reason !== 'forward') {
            return false;
        }

        if (envelope.headers.get('Received').length >= 30) {
            envelope.looped = true;
            return true;
        }

        if (!this.options.loopSecret) {
            return false;
        }

        const loopKey = 'X-WildDuck-Seen';
        const algo = 'sha256';
        const secret = this.options.loopSecret;

        const targetStr = JSON.stringify(deliveries);

        const loopFields = envelope.headers.getDecoded(loopKey);

        // check existing loop headers (max 100 to avoid checking too many hashes)
        for (let i = 0, len = Math.min(loopFields.length, 100); i < len; i++) {
            let field = (loopFields[i].value || '').toLowerCase().trim();
            let salt = field.substr(0, 12);
            let hash = field.substr(12);
            let hmac = crypto.createHmac(algo, secret);
            hmac.update(salt);
            hmac.update(targetStr);
            let result = hmac.digest('hex');
            if (result.toLowerCase() === hash) {
                // Loop detected!
                envelope.looped = true;
                return true;
            }
        }

        const salt = crypto.randomBytes(6).toString('hex').toLowerCase();
        const loopHeader = salt + crypto.createHmac(algo, secret).update(salt).update(targetStr).digest('hex').toLocaleLowerCase();
        envelope.headers.add(loopKey, loopHeader);

        return false;
    }

    push(options, callback) {
        let id = options.id || seqIndex.get();
        let seq = 0;
        let documents = [];

        let envelope = {
            id,

            from: options.from || '',
            to: Array.isArray(options.to) ? options.to : [].concat(options.to || []),

            interface: options.interface || 'maildrop',
            transtype: 'API',
            time: Date.now(),

            dkim: {
                hashAlgo: 'sha256'
            }
        };

        if (options.user) {
            envelope.userId = options.user.toString();
        }

        if (options.userEmail) {
            // prefer email address as the username
            envelope.user = options.userEmail;
        }

        if (options.passwordType) {
            envelope.passwordType = options.passwordType;
        }

        if (options.parentId) {
            envelope.parentId = options.parentId;
        }

        if (options.reason) {
            envelope.reason = options.reason;
        }

        envelope.origin = options.origin || '127.0.0.1';

        let messageInfo = {
            'message-id': '<>',
            from: envelope.from || '<>',
            to: [].concat(envelope.to || []).join(',') || '<>',
            src: envelope.origin,
            format() {
                let values = [];
                Object.keys(this).forEach(key => {
                    if (typeof this[key] === 'function' || typeof this[key] === 'undefined') {
                        return;
                    }
                    values.push(util.format('%s=%s', key, !/^"/.test(this[key]) && /\s/.test(this[key]) ? JSON.stringify(this[key]) : this[key]));
                });
                return values.join(' ');
            },
            keys() {
                let data = {};
                Object.keys(this).forEach(key => {
                    if (typeof this[key] === 'function' || typeof this[key] === 'undefined') {
                        return;
                    }
                    data[key] = this[key];
                });
                return data;
            }
        };

        let deliveries = [];

        let mxData = false;

        if (options.mtaRelay) {
            // user has MTA Relay set, use it to send outbound email
            let relayData = options.mtaRelay.value;
            if (typeof relayData === 'string') {
                relayData = tools.getRelayData(relayData);
            }

            mxData = {
                mx: relayData.mx,
                mxPort: relayData.mxPort,
                mxAuth: relayData.mxAuth,
                mxSecure: relayData.mxSecure,
                skipSRS: true,
                skipSTS: true
            };
        }

        if (options.targets) {
            options.targets.forEach(target => {
                switch (target.type) {
                    case 'mail':
                        {
                            let delivery = {
                                to: target.value,
                                forwardedFor: target.recipient
                            };

                            if (mxData) {
                                delivery = { ...delivery, ...mxData };
                            }

                            deliveries.push(delivery);
                        }
                        break;
                    case 'relay':
                        {
                            let recipients = new Set([].concat(options.to || []).concat(target.recipient || []));
                            recipients.forEach(to => {
                                let relayData = target.value;
                                if (typeof relayData === 'string') {
                                    relayData = tools.getRelayData(relayData);
                                }
                                deliveries.push({
                                    to,
                                    mx: relayData.mx,
                                    mxPort: relayData.mxPort,
                                    mxAuth: relayData.mxAuth,
                                    mxSecure: relayData.mxSecure,
                                    skipSRS: true,
                                    skipSTS: true,
                                    forwardedFor: target.recipient
                                });
                            });
                        }
                        break;

                    case 'http':
                        {
                            let recipients = new Set([].concat(options.to || []).concat(target.recipient || []));
                            recipients.forEach(to => {
                                deliveries.push({
                                    to,
                                    http: true,
                                    targetUrl: target.value,
                                    skipSRS: true,
                                    skipSTS: true,
                                    forwardedFor: target.recipient
                                });
                            });
                        }
                        break;
                }
            });
        }

        if (!deliveries.length) {
            deliveries = envelope.to.map(to => {
                let delivery = { to };

                if (mxData) {
                    delivery = { ...delivery, ...mxData };
                }

                return delivery;
            });
        }

        if (!deliveries.length) {
            let err = new Error('No valid recipients');
            err.responseCode = 400;
            err.code = 'ENORECIPIENTS';
            setImmediate(() => callback(err));
            return false;
        }

        const checkForwardSpam = envelope.reason === 'forward' && plugins.checkForwardSpam;
        if (checkForwardSpam) {
            envelope.to = [...new Set(deliveries.map(delivery => delivery.to))];
            messageInfo.to = envelope.to.join(', ');
        }

        let forwardScan;
        let messageSplitter = new MessageSplitter();
        let dkimStream = new RelaxedBody(envelope.dkim);

        messageSplitter.once('headers', headers => {
            envelope.headers = headers;
            this.updateHeaders(envelope, options);
        });

        dkimStream.on('hash', bodyHash => {
            // store relaxed body hash for signing
            envelope.dkim.bodyHash = bodyHash;
            envelope.bodySize = dkimStream.byteLength;
        });

        messageSplitter.once('error', err => dkimStream.emit('error', err));

        plugins.handler.runHooks('message:store', [envelope, dkimStream], err => {
            if (err) {
                if (dkimStream.readable) {
                    dkimStream.resume(); // let the original stream to end normally before displaying the error message
                }
                return setImmediate(() => callback(err));
            }

            this.store(id, dkimStream, async err => {
                if (err) {
                    return callback(err);
                }

                if (this.checkLoop(envelope, deliveries)) {
                    // looped message
                    let err = new Error('Message loop detected');
                    err.responseCode = 500;
                    err.code = 'ELOOP';
                    return this.removeMessage(id, () => callback(err));
                }

                if (forwardScan) {
                    const scanError = await forwardScan;
                    const verdict = envelope.spam?.default;
                    // Rspamd can skip further checks after a definitive rejection.
                    const action = verdict?.action;
                    if (scanError || !Number.isFinite(verdict?.score) || typeof action !== 'string' || !action || (verdict.is_skipped && action !== 'reject')) {
                        const err = new Error('Forwarding spam check did not return a verdict', { cause: scanError || undefined });
                        err.code = 'ForwardSpamCheckUnavailable';
                        err.responseCode = 451;
                        return this.removeMessage(id, () => callback(err));
                    }

                    if (action === 'reject') {
                        const err = new Error('Forwarded message was rejected by the spam filter');
                        err.code = 'ForwardSpamRejected';
                        err.responseCode = 550;
                        return this.removeMessage(id, () => callback(err));
                    }
                }

                plugins.handler.runHooks('message:queue', [envelope, messageInfo], err => {
                    if (err) {
                        return setImmediate(() => this.removeMessage(id, () => callback(err)));
                    }

                    envelope.headers = envelope.headers.getList();
                    this.setMeta(id, envelope, err => {
                        if (err) {
                            return this.removeMessage(id, () => callback(err));
                        }

                        let date = new Date();

                        for (let i = 0, len = deliveries.length; i < len; i++) {
                            let recipient = deliveries[i];

                            let deliveryZone = options.zone || this.zone || 'default';
                            let recipientDomain = recipient.to.substr(recipient.to.lastIndexOf('@') + 1).replace(/[[\]]/g, '');

                            seq++;
                            let deliverySeq = (seq < 0x100 ? '0' : '') + (seq < 0x10 ? '0' : '') + seq.toString(16);
                            let delivery = {
                                id,
                                seq: deliverySeq,

                                // Actual delivery data
                                domain: recipientDomain,
                                sendingZone: deliveryZone,

                                assigned: 'no',

                                // actual recipient address
                                recipient: recipient.to,

                                locked: false,
                                lockTime: 0,

                                // earliest time to attempt delivery, defaults to now
                                queued: options.sendTime || date,

                                // queued date might change but created should not
                                created: date
                            };

                            if (recipient.http) {
                                delivery.http = recipient.http;
                                delivery.targetUrl = recipient.targetUrl;
                            }

                            ['mx', 'mxPort', 'mxAuth', 'mxSecure'].forEach(key => {
                                if (recipient[key]) {
                                    delivery[key] = recipient[key];
                                }
                            });

                            if (recipient.skipSRS) {
                                delivery.skipSRS = true;
                            }

                            if (recipient.skipSTS) {
                                delivery.skipSTS = true;
                            }

                            documents.push(delivery);
                        }

                        this.db.senderDb.collection(this.collection).insertMany(
                            documents,
                            {
                                writeConcern: 1,
                                ordered: false
                            },
                            err => {
                                if (err) {
                                    return callback(err);
                                }

                                callback(null, envelope);
                            }
                        );
                    });
                });
            });
        });

        messageSplitter.pipe(dkimStream);

        if (!options.runPlugins && !checkForwardSpam) {
            return messageSplitter;
        }

        const source = new PassThrough();
        const analyzed = new PassThrough();
        const scanSource = checkForwardSpam && options.forwardScanSource;

        if (checkForwardSpam) {
            forwardScan = finished(analyzed, { cleanup: true }).then(() => null, err => err);
        }

        if (scanSource) {
            // For encrypted forwards, scan the plaintext and store the encrypted copy.
            analyzed.resume();
            source.once('error', err => messageSplitter.emit('error', err));
            source.pipe(messageSplitter);
        } else {
            analyzed.once('error', err => messageSplitter.emit('error', err));
            analyzed.pipe(messageSplitter);
        }

        plugins.handler.runAnalyzerHooks(envelope, scanSource || source, analyzed);

        return source;
    }

    convertAddresses(addresses, withNames, addressList) {
        addressList = addressList || new Map();

        this.flatten(addresses || []).forEach(address => {
            if (address.address) {
                let normalized = this.normalizeAddress(address, withNames);
                let key = typeof normalized === 'string' ? normalized : normalized.address;
                addressList.set(key, normalized);
            } else if (address.group) {
                this.convertAddresses(address.group, withNames, addressList);
            }
        });

        return addressList;
    }

    parseAddressList(headers, key, withNames) {
        return this.parseAddresses(
            headers.getDecoded(key).map(header => header.value),
            withNames
        );
    }

    parseAddresses(headerList, withNames) {
        let map = this.convertAddresses(
            headerList.map(address => {
                if (typeof address === 'string') {
                    address = addressparser(address);
                }
                return address;
            }),
            withNames
        );
        return Array.from(map).map(entry => entry[1]);
    }

    normalizeDomain(domain) {
        domain = domain.toLowerCase().trim();
        try {
            domain = punycode.toASCII(domain);
        } catch (E) {
            // ignore
        }
        return domain;
    }

    // helper function to flatten arrays
    flatten(arr) {
        let flat = [].concat(...arr);
        return flat.some(Array.isArray) ? this.flatten(flat) : flat;
    }

    normalizeAddress(address, withNames) {
        if (typeof address === 'string') {
            address = {
                address
            };
        }
        if (!address || !address.address) {
            return '';
        }
        let user = address.address.substr(0, address.address.lastIndexOf('@'));
        let domain = address.address.substr(address.address.lastIndexOf('@') + 1);
        let addr = user.trim() + '@' + this.normalizeDomain(domain);

        if (withNames) {
            return {
                name: address.name || '',
                address: addr
            };
        }

        return addr;
    }

    updateHeaders(envelope, options) {
        let updateDate = options && options.updateDate;
        // Fetch sender and receiver addresses
        envelope.parsedEnvelope = {
            from: this.parseAddressList(envelope.headers, 'from').shift() || false,
            to: this.parseAddressList(envelope.headers, 'to'),
            cc: this.parseAddressList(envelope.headers, 'cc'),
            bcc: this.parseAddressList(envelope.headers, 'bcc'),
            replyTo: this.parseAddressList(envelope.headers, 'reply-to').shift() || false,
            sender: this.parseAddressList(envelope.headers, 'sender').shift() || false
        };

        // Check Message-ID: value. Add if missing
        let mId = envelope.headers.getFirst('message-id');
        if (!mId) {
            mId = '<' + uuid() + '@' + (envelope.from.substr(envelope.from.lastIndexOf('@') + 1) || hostname) + '>';

            envelope.headers.remove('message-id'); // in case there's an empty value
            envelope.headers.add('Message-ID', mId);
        }
        envelope.messageId = mId;

        // Check Date: value. Add if missing or invalid or future date
        let date = envelope.headers.getFirst('date');
        let dateVal = new Date(date);

        if (updateDate || !date || dateVal.toString() === 'Invalid Date' || dateVal < new Date(1000)) {
            date = tools.formatDateHeader(new Date());
            envelope.headers.remove('date'); // remove old empty or invalid values
            envelope.headers.add('Date', date);
        }

        envelope.date = date;

        // Remove BCC if present
        envelope.headers.remove('bcc');
    }

    store(id, stream, callback) {
        let returned = false;
        let store = this.gridstore.openUploadStream('message ' + id, {
            fsync: true,
            contentType: 'message/rfc822',
            metadata: {
                created: new Date()
            }
        });

        stream.once('error', err => {
            if (returned) {
                return;
            }
            returned = true;

            store.once('finish', () => {
                this.removeMessage(id, () => callback(err));
            });

            store.end();
        });

        store.once('error', err => {
            if (returned) {
                return;
            }
            returned = true;
            callback(err);
        });

        store.once('finish', () => {
            if (returned) {
                return;
            }
            returned = true;

            return callback(null, id);
        });

        stream.pipe(store);
    }

    removeMessage(id, callback) {
        this.db.senderDb.collection(this.gfs + '.files').findOne(
            {
                filename: 'message ' + id
            },
            (err, entry) => {
                if (err) {
                    return callback(err);
                }
                if (!entry) {
                    return callback(null, false);
                }
                this.gridstore.delete(entry._id, callback);
            }
        );
    }

    setMeta(id, data, callback) {
        this.db.senderDb.collection(this.gfs + '.files').findOneAndUpdate(
            {
                filename: 'message ' + id
            },
            {
                $set: {
                    'metadata.data': data
                }
            },
            {},
            err => {
                if (err) {
                    return callback(err);
                }
                return callback();
            }
        );
    }

    /**
     * Resolves the GridFS entry of a queued message and makes sure that it can be modified by the user.
     *
     * Ownership is normally taken from the queue metadata, but not every producer stamps it, and entries
     * queued before a producer was fixed never will. A user therefore also owns a queue entry when one of
     * their own messages references it, which is the relation that handed the queue ID to the user in the
     * first place. Entries that are owned by somebody else are always rejected.
     *
     * @param {String} id Queue ID of the message
     * @param {ObjectId} [user] If set, then the queued message must belong to this user
     * @returns {Object} Either {queueFile} or {error} where error is a response object with success:false
     */
    async resolveQueueFile(id, user) {
        let queueFile = await this.db.senderDb.collection(this.gfs + '.files').findOne({
            filename: 'message ' + id
        });

        if (!queueFile) {
            return { error: { success: false, code: 'NoSuchQueueEntry' } };
        }

        if (!user) {
            return { queueFile };
        }

        // metadata is stored separately from the message, so it might not be set yet
        let queueUserId = queueFile.metadata && queueFile.metadata.data && queueFile.metadata.data.userId;

        if (queueUserId) {
            if (user.toString() !== queueUserId.toString()) {
                // message belongs to another user
                return { error: { success: false, code: 'NotEnoughPrivileges' } };
            }
            return { queueFile };
        }

        let referencedBy = await this.db.database.collection('messages').findOne(
            {
                user,
                outbound: id
            },
            {
                projection: { _id: true }
            }
        );

        if (!referencedBy) {
            return { error: { success: false, code: 'NotEnoughPrivileges' } };
        }

        return { queueFile };
    }

    async removeFromQueue(id, user) {
        let { queueFile, error } = await this.resolveQueueFile(id, user);

        if (error) {
            return error;
        }

        // delete message entries that are not locked
        let queueDelRes = await this.db.senderDb.collection(this.collection).deleteMany({ id, locked: false });
        let deleted = queueDelRes.deletedCount;

        let stillQueued = await this.db.senderDb.collection(this.collection).countDocuments({ id });
        if (!stillQueued) {
            // delete gridstore file as there are no more queued queue entries
            await this.gridstore.delete(queueFile._id);
        }

        return { success: true, queueId: id, deleted };
    }

    /**
     * Updates the delivery time of a queued message
     *
     * All remaining queue entries of the message must be reschedulable. Entries that are locked for delivery keep
     * the Date header they were queued with, so moving the shared Date header of a partially rescheduled message
     * would hand those recipients a Date value from the future.
     *
     * @param {String} id Queue ID of the message
     * @param {ObjectId} [user] If set, then the queued message must belong to this user
     * @param {Date} sendTime New delivery time
     * @returns {Object} Response object, either success:true with the count of updated queue entries or success:false with an error code
     */
    async updateQueueTime(id, user, sendTime) {
        let { queueFile, error } = await this.resolveQueueFile(id, user);

        if (error) {
            return error;
        }

        // The MTA expires queue entries by the time these were inserted and drops these without a bounce,
        // so refuse delivery times that the message would never survive until
        let maxSendTime = new Date(queueFile.uploadDate.getTime() + this.maxQueueTime);

        if (sendTime > maxSendTime) {
            return { success: false, code: 'SendTimeTooLate', maxSendTime };
        }

        // Entries that are locked are being delivered right now, so these can not be rescheduled. The delivery
        // time is set before the Date header is updated, as an entry that is picked up in between still carries
        // the previous Date value, which is in the past and therefore harmless.
        let queueUpdateRes = await this.db.senderDb.collection(this.collection).updateMany(
            {
                id,
                locked: false
            },
            {
                $set: {
                    queued: sendTime
                }
            }
        );

        // matched, not modified, as re-sending the same delivery time must not look like a failure
        let updated = queueUpdateRes.matchedCount;

        // Counting after the update also catches entries that were locked while we were writing
        let pending = await this.db.senderDb.collection(this.collection).countDocuments({ id });

        if (!pending) {
            // the last entry was delivered while we were updating the message
            return { success: false, code: 'NoSuchQueueEntry' };
        }

        if (pending > updated) {
            // some entries are being delivered right now, leave the Date header alone
            return { success: false, code: 'QueueEntryLocked', updated, locked: pending - updated };
        }

        let dateUpdated = await this.updateQueuedDate(queueFile, sendTime);

        return { success: true, queueId: id, updated, dateUpdated };
    }

    /**
     * Keeps the Date header of a submitted message in sync with the delivery time. Queued headers are stored
     * separately from the message body and the MTA builds the outgoing message from these, so it is enough to
     * update the stored header list.
     *
     * Only messages submitted by the user are updated. Forwarded and autoreply messages are left as is as these
     * carry the Date value of the original message and might also have signatures that cover the Date header.
     *
     * @param {Object} queueFile GridFS entry of the queued message
     * @param {Date} sendTime New delivery time
     * @returns {Boolean} True if the Date header was updated
     */
    async updateQueuedDate(queueFile, sendTime) {
        let metadata = (queueFile.metadata && queueFile.metadata.data) || {};

        if (metadata.reason !== 'submit' || !metadata.headers) {
            return false;
        }

        let headers = new Headers(metadata.headers);
        let date = tools.formatDateHeader(sendTime);

        headers.update('Date', date);

        await this.db.senderDb.collection(this.gfs + '.files').updateOne(
            {
                _id: queueFile._id
            },
            {
                $set: {
                    'metadata.data.headers': headers.getList(),
                    'metadata.data.date': date
                }
            }
        );

        return true;
    }
}

module.exports = Maildropper;
