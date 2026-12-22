'use strict';

const { encrypt, decrypt } = require('./encrypt');
const consts = require('./consts');
const tools = require('./tools');
const config = require('@zone-eu/wild-config');

const SETTING_KEYS = [
    {
        key: 'const:journal:time',
        name: 'Change journal retention',
        description:
            'Time in ms change journal entries are kept. JMAP clients can catch up on changes this far back. Takes effect when the server next starts. At least one hour',
        type: 'duration',
        constKey: 'JOURNAL_TIME',
        schema: { type: 'number', wdType: 'number', minimum: 3600 * 1000 }
    },

    {
        key: 'const:archive:time',
        name: 'Archive time',
        description: 'Time in ms after deleted messages will be purged',
        type: 'duration',
        constKey: 'ARCHIVE_TIME',
        schema: { type: 'number', wdType: 'number' }
    },

    {
        key: 'const:max:storage',
        name: 'Disk quota',
        description: 'Maximum allowed storage size in bytes',
        type: 'size',
        constKey: false,
        confValue: (Number(config.maxStorage) || 0) * 1024 * 1024 || consts.MAX_STORAGE,
        schema: { type: 'number', wdType: 'number' }
    },

    {
        key: 'const:max:recipients',
        name: 'Max daily recipients',
        description: 'Daily maximum recipients count',
        type: 'number',
        constKey: 'MAX_RECIPIENTS',
        schema: { type: 'number', wdType: 'number' }
    },

    {
        key: 'const:max:mailboxes',
        name: 'Max mailboxes',
        description: 'Maximum amount of mailboxes for a user',
        type: 'number',
        constKey: 'MAX_MAILBOXES',
        schema: { type: 'number', wdType: 'number' }
    },

    {
        key: 'const:max:rcpt_to',
        name: 'Max message recipients',
        description: 'Maximum recipients count for a single email',
        type: 'number',
        constKey: 'MAX_RCPT_TO',
        schema: { type: 'number', wdType: 'number' }
    },

    {
        key: 'const:max:forwards',
        name: 'Max forwards',
        description: 'Daily maximum forward count',
        type: 'number',
        constKey: 'MAX_FORWARDS',
        schema: { type: 'number', wdType: 'number' }
    },

    {
        key: 'const:authlog:time',
        name: 'Auth log time',
        description: 'Time in ms after authentication log entries will be purged',
        type: 'duration',
        constKey: 'AUTHLOG_TIME',
        schema: { type: 'number', wdType: 'number' }
    },

    {
        key: 'const:autoreply:interval',
        name: 'Autoreply interval',
        description: 'Delay between autoreplies for the same sender',
        type: 'duration',
        constKey: 'MAX_AUTOREPLY_INTERVAL',
        schema: { type: 'number', wdType: 'number' }
    },

    {
        key: 'const:asp:limit',
        name: 'ASP limit',
        description: 'How many application passwords users can register',
        type: 'number',
        constKey: 'MAX_ASP_COUNT',
        schema: { type: 'number', wdType: 'number' }
    },

    {
        key: 'const:max:imap:download',
        name: 'Max IMAP download',
        description: 'Maximum default daily IMAP download size',
        type: 'size',
        constKey: false,
        confValue: ((config.imap && config.imap.maxDownloadMB) || consts.MAX_IMAP_DOWNLOAD) * 1024 * 1024,
        schema: { type: 'number', wdType: 'number' }
    },

    {
        key: 'const:max:api:download',
        name: 'Max API attachment download',
        description: 'Default API attachment download allowance per 24 hours in bytes; zero disables the deployment allowance',
        type: 'size',
        constKey: 'MAX_API_DOWNLOAD',
        schema: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, wdType: 'number' }
    },

    {
        key: 'const:max:pop3:download',
        name: 'Max POP3 download',
        description: 'Maximum default daily POP3 download size',
        type: 'size',
        constKey: false,
        confValue: ((config.pop3 && config.pop3.maxDownloadMB) || consts.MAX_POP3_DOWNLOAD) * 1024 * 1024,
        schema: { type: 'number', wdType: 'number' }
    },

    {
        key: 'const:max:imap:upload',
        name: 'Max IMAP upload',
        description: 'Maximum default daily IMAP upload size',
        type: 'size',
        constKey: false,
        confValue: ((config.imap && config.imap.maxUploadMB) || consts.MAX_IMAP_UPLOAD) * 1024 * 1024,
        schema: { type: 'number', wdType: 'number' }
    },

    {
        key: 'const:imap:use_wd_worker_channels',
        name: 'Use worker wd_events channels',
        description: 'Publish IMAP notifications to worker-specific wd_events channels instead of the legacy shared wd_events channel',
        type: 'boolean',
        confValue: false,
        schema: { type: 'boolean', wdType: 'booleanStrict' }
    },

    {
        key: 'const:max:filters',
        name: 'Max filters',
        description: 'Maximum number of filters for an account',
        type: 'number',
        constKey: 'MAX_FILTERS',
        schema: { type: 'number', wdType: 'number' }
    },

    {
        key: 'const:sender:defer_times',
        name: 'Deferred email delay',
        description: 'Comma separated list of times between deferred delivery attempts. Eg. "5m, 15m, 20m, 1h, 1h, 1h"',
        type: 'string',
        confValue: '5m, 7m, 8m, 25m, 75m, 2h, 4h, 4h, 4h, 4h, 4h, 4h, 4h, 4h, 4h, 4h, 4h',
        // Joi allowed the empty string next to the pattern (.allow('').trim().pattern(...))
        schema: { type: 'string', wdTrim: true, anyOf: [{ const: '' }, { pattern: '^\\d+\\s*[a-z]*(\\s*,\\s*\\d+\\s*[a-z]*)*$' }] }
    },

    {
        key: 'const:max:bulk_batch_size',
        name: 'Max bulk batch write size',
        description: 'The maximum number of entries that are collected and then written in one insert query',
        type: 'number',
        constKey: 'BULK_BATCH_SIZE',
        schema: { type: 'number', wdType: 'number' }
    },

    {
        key: 'const:domaincache:enabled',
        name: 'Domain cache enabled status',
        description: 'A true/false boolean value indicating whether domains are stored in a separate cache. Only these domains are allowed for inbound emails',
        type: 'boolean',
        confValue: false,
        schema: { type: 'boolean', wdType: 'booleanStrict' }
    }
];

class SettingsHandler {
    constructor(opts) {
        opts = opts || {};
        this.db = opts.db;

        this.keys = SETTING_KEYS;
    }

    async set(key, value, options) {
        options = options || {};

        let encrypted = false;
        if (options.secret && options.encrypt) {
            value = await encrypt(JSON.stringify(value), options.secret);
            encrypted = true;
        } else {
            value = JSON.stringify(value);
        }

        let $set = {
            key,
            value
        };

        if (encrypted) {
            $set.encrypted = true;
        } else {
            $set.encrypted = false;
        }

        let $setOnInsert = {
            created: new Date()
        };

        if (options && 'enumerable' in options) {
            $set.enumerable = !!options.enumerable;
        } else {
            // default for new keys
            $setOnInsert.enumerable = true;
        }

        let r = await this.db.collection('settings').findOneAndUpdate(
            {
                key
            },
            {
                $set,
                $setOnInsert
            },
            { upsert: true, returnDocument: 'after', includeResultMetadata: true }
        );

        return r.value && r.value.value;
    }

    async getMulti(keys, options) {
        options = options || {};

        let rows = await this.db
            .collection('settings')
            .find({
                key: { $in: keys }
            })
            .toArray();

        let result = {};
        for (let key of keys) {
            let row = rows.find(row => row.key === key);
            if (row && row.encrypted && typeof row.value === 'string') {
                if (!options.secret) {
                    throw new Error('Secret not provided for encrypted value');
                }
                let value = await decrypt(row.value, options.secret);
                result[key] = JSON.parse(value);
            } else if (row && typeof row.value === 'string') {
                result[key] = JSON.parse(row.value);
            } else {
                let keyInfo = this.keys.find(k => k.key === key) || {};

                let confDefaultValue = keyInfo.constKey ? consts[keyInfo.constKey] : keyInfo.confValue;
                let defaultValue = 'default' in options ? options.default : confDefaultValue;

                result[key] = row ? row.value : defaultValue;
            }
        }

        return result;
    }

    async get(key, options) {
        options = options || {};

        let row = await this.db.collection('settings').findOne({
            key
        });

        if (row && row.encrypted && typeof row.value === 'string') {
            if (!options.secret) {
                throw new Error('Secret not provided for encrypted value');
            }
            let value = await decrypt(row.value, options.secret);
            return JSON.parse(value);
        } else if (row && typeof row.value === 'string') {
            return JSON.parse(row.value);
        }

        let keyInfo = this.keys.find(k => k.key === key) || {};

        let confDefaultValue = keyInfo.constKey ? consts[keyInfo.constKey] : keyInfo.confValue;
        let defaultValue = 'default' in options ? options.default : confDefaultValue;

        return row ? row.value : defaultValue;
    }

    /**
     * True for a setting the settings listing does not show: one stored as not enumerable (secrets
     * such as the ACME account key), or an internal key (jmap: prefix, for example the VAPID key pair)
     *
     * @param {String} key
     * @returns {Promise<Boolean>}
     */
    async isHidden(key) {
        if (this.keys.some(entry => entry.key === key)) {
            return false;
        }
        if (/^jmap:/i.test(key)) {
            return true;
        }
        let row = await this.db.collection('settings').findOne({ key }, { projection: { enumerable: true } });
        return !!row && row.enumerable === false;
    }

    async del(key) {
        return await this.db.collection('settings').deleteOne({
            key
        });
    }

    async list(filter, options) {
        options = options || {};
        let query = { enumerable: true };
        if (filter) {
            query.key = {
                $regex: tools.escapeRegexStr(filter),
                $options: 'i'
            };
        }

        let list = await this.db.collection('settings').find(query).project({ key: true, value: true }).toArray();
        let results = [];
        for (let row of list) {
            try {
                if (row && row.encrypted && typeof row.value === 'string') {
                    if (!options.secret) {
                        throw new Error('Secret not provided for encrypted value');
                    }
                    let value = await decrypt(row.value, options.secret);
                    row.value = JSON.parse(value);
                } else if (row && typeof row.value === 'string') {
                    row.value = JSON.parse(row.value);
                }

                let keyInfo = this.keys.find(k => k.key === row.key) || {};

                results.push({
                    key: row.key,
                    value: row.value,
                    name: keyInfo.name,
                    description: keyInfo.description,
                    default: keyInfo.constKey ? consts[keyInfo.constKey] : keyInfo.confValue,
                    type: keyInfo.type,
                    custom: true
                });
            } catch (err) {
                // ignore?
            }
        }

        for (let row of this.keys) {
            if (results.some(k => k.key === row.key)) {
                continue;
            }

            results.push({
                key: row.key,
                value: row.constKey ? consts[row.constKey] : row.confValue,
                name: row.name,
                description: row.description,
                default: row.constKey ? consts[row.constKey] : row.confValue,
                type: row.type,
                custom: false
            });
        }

        return results.sort((a, b) => a.key.localeCompare(b.key));
    }
}

module.exports.SettingsHandler = SettingsHandler;
