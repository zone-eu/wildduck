'use strict';

const config = require('@zone-eu/wild-config');
const tools = require('./tools');
const consts = require('./consts');
const os = require('os');
const EventEmitter = require('events').EventEmitter;
const Redis = require('ioredis');
const log = require('npmlog');
const counters = require('./counters');
const errors = require('./errors');
const { SettingsHandler } = require('./settings-handler');
const { publish, MARKED_SPAM, MARKED_HAM } = require('./events');
const metrics = require('./metrics');

const LEGACY_CHANNEL = 'wd_events';
const WORKER_CHANNEL_PREFIX = 'wd_events:worker:';
const USER_WORKERS_PREFIX = 'wd:imap:users:';
const USER_WORKERS_TTL = Math.max(Number(config?.imap?.notifyUserWorkersTtl) || 120, 30);
const USER_WORKERS_REFRESH = Math.max(Number(config?.imap?.notifyUserWorkersRefresh) || Math.floor(USER_WORKERS_TTL / 4), 10);
const USER_WORKERS_TTL_MS = USER_WORKERS_TTL * 1000;
const USE_WORKER_WD_EVENTS_SETTING = 'const:imap:use_wd_worker_channels';
const USE_WORKER_WD_EVENTS_CACHE_TTL = 5000; // ms
// how long a process trusts its answer to "does this owner have ACL grants", see _hasAclGrants
const ACL_OWNER_CACHE_TTL = 30 * 1000; // ms
const WORKER_ID = `${config?.dbs?.workerId || os.hostname()}:${process.pid}`;
const PROCESS_USER_REGISTRY_STATE = {
    counts: new Map(),
    listeners: 0
};

class ImapNotifier extends EventEmitter {
    constructor(options) {
        super();

        this.database = options.database;
        this.redis = options.redis || new Redis(tools.redisConfig(config.dbs.redis));
        errors.registerRedisErrorLogger(this.redis, { role: 'imap-notifier' }); // if separate redis will add the appropriate role
        this.counters = counters(this.redis);
        this.settingsHandler = options.settingsHandler || new SettingsHandler({ db: this.database });
        this._userRegistryState = {
            counts: new Map(),
            workerId: WORKER_ID,
            workerChannel: `${WORKER_CHANNEL_PREFIX}${WORKER_ID}`,
            useWorkerWdEvents: false,
            useWorkerWdEventsUpdated: 0,
            useWorkerWdEventsPending: null,
            timer: null,
            redis: null
        };

        this._aclOwners = new Map();
        this._aclOwnersCleared = Date.now();

        this.apn = options.apn || null;

        this.logger = options.logger || {
            info: log.silly.bind(log, 'IMAP'),
            debug: log.silly.bind(log, 'IMAP'),
            error: log.error.bind(log, 'IMAP')
        };

        if (options.pushOnly) {
            // do not need to set up the following if we do not care about updates
            return;
        }

        this.connectionSessions = new WeakMap();

        // Subscriber needs its own client connection. This is relevant only in the context of IMAP
        this.subscriber = new Redis(tools.redisConfig(config.dbs.redis));
        errors.registerRedisErrorLogger(this.subscriber, { role: 'imap-notifier-subscriber' });

        this._listeners = new EventEmitter();
        this._listeners.setMaxListeners(0);

        let publishTimers = new Map();
        let scheduleDataEvent = ev => {
            let data;

            let fire = () => {
                clearTimeout(data.timeout);
                publishTimers.delete(ev);
                this._listeners.emit(ev);
            };

            if (publishTimers.has(ev)) {
                data = publishTimers.get(ev) || {};
                clearTimeout(data.timeout);
                data.count++;

                if (data.initial < Date.now() - 1000) {
                    // if the event has been held back already for a second, then fire immediately
                    return fire();
                }
            } else {
                // initialize new event object
                data = {
                    ev,
                    count: 1,
                    initial: Date.now(),
                    timeout: null
                };
            }

            data.timeout = setTimeout(() => {
                fire();
            }, 100);
            data.timeout.unref();

            if (!publishTimers.has(ev)) {
                publishTimers.set(ev, data);
            }
        };

        this.subscriber.on('message', (channel, message) => {
            if (channel !== this._userRegistryState.workerChannel && channel !== LEGACY_CHANNEL) {
                return;
            }

            let data;
            let needFullParse = !(message.length === 32 && message[2] === 'e' && message[5] === '"' && message[6 + 24] === '"');

            if (!needFullParse) {
                // get e and continue
                data = { e: message.slice(6, 6 + 24) };
            } else {
                // full parse
                try {
                    data = JSON.parse(message);
                } catch (E) {
                    return;
                }
            }

            if (this._listeners._events[data.e]?.length > 0) {
                // do not schedule or fire/emit empty events
                if (data.e && !data.p) {
                    // events without payload are scheduled, these are notifications about changes in journal
                    scheduleDataEvent(data.e);
                } else if (data.e) {
                    // events with payload are triggered immediately, these are actions for doing something
                    this._listeners.emit(data.e, data.p);
                }
            }
        });

        this.subscriber.subscribe(this._userRegistryState.workerChannel);
        this.subscriber.subscribe(LEGACY_CHANNEL);

        if (!this._userRegistryState.timer) {
            this._userRegistryState.redis = this.redis;
            this._userRegistryState.timer = setInterval(() => this._refreshUserWorkers(), USER_WORKERS_REFRESH * 1000);
            this._userRegistryState.timer.unref();
        }
    }

    /**
     * Registers an event handler for userid events
     *
     * @param {Object} session
     * @param {Function} handler Function to run once there are new entries in the journal
     */
    addListener(session, handler) {
        let userId = session.user.id.toString();
        this._listeners.addListener(userId, handler);
        this._incrementUserListener(userId);

        this.logger.debug('[%s] New journal listener for %s (%s)', session.id, session.user.id.toString(), session.user.username);
    }

    /**
     * Unregisters an event handler for path:user events
     *
     * @param {Object} session
     * @param {Function} handler Function to run once there are new entries in the journal
     */
    removeListener(session, handler) {
        let userId = session.user.id.toString();
        let listenerCount = this._listeners.listenerCount(userId);
        this._listeners.removeListener(userId, handler);
        if (this._listeners.listenerCount(userId) < listenerCount) {
            this._decrementUserListener(userId);
        }

        this.logger.debug('[%s] Removed journal listener from %s (%s)', session.id, session.user.id.toString(), session.user.username);
    }

    /**
     * Stores multiple journal entries to db
     *
     * @param {String|Object} mailbox Mailbox ID or mailbox data
     * @param {Array|Object} entries An array of entries to be journaled
     * @returns {Promise<Number|false>} Number of stored entries, false if there was nothing to store
     */
    async addEntriesAsync(mailbox, entries) {
        if (entries && !Array.isArray(entries)) {
            entries = [entries];
        } else if (!entries || !entries.length) {
            return false;
        }

        // find list of message ids that need to be updated
        let updated = entries.filter(entry => !entry.modseq && entry.message).map(entry => entry.message);

        let mailboxData = false;
        if (mailbox) {
            let mailboxQuery;

            if (mailbox._id) {
                // we were already provided a mailbox object
                mailboxQuery = {
                    _id: mailbox._id
                };
                mailboxData = mailbox;
            } else {
                mailboxQuery = {
                    _id: mailbox
                };
            }

            if (updated.length) {
                // provision new modseq value
                let item = await this.database.collection('mailboxes').findOneAndUpdate(
                    mailboxQuery,
                    {
                        $inc: {
                            modifyIndex: 1
                        }
                    },
                    {
                        returnDocument: 'after',
                        includeResultMetadata: true
                    }
                );
                mailboxData = item && item.value;
            } else if (!mailboxData) {
                mailboxData = await this.database.collection('mailboxes').findOne(mailboxQuery);
            }
        }

        if (!mailboxData) {
            let err = new Error('Selected mailbox does not exist');
            err.responseCode = 404;
            err.code = 'NoSuchMailbox';
            throw err;
        }

        let modseq = mailboxData.modifyIndex;
        let created = new Date();

        entries.forEach(entry => {
            entry.modseq = entry.modseq || modseq;
            entry.created = entry.created || created;
            entry.mailbox = entry.mailbox || mailboxData._id;
            entry.user = mailboxData.user;
        });

        // Message mutations are already committed. Update counters before journal
        // readers can see the entries, even if event publishing or journaling fails.
        try {
            await this.updateCounters(entries);
        } catch (err) {
            this.logger.error('Failed to update mailbox counters', err.message);
        }

        try {
            await this.updateAccountCounters(entries);
        } catch (err) {
            this.logger.error('Failed to invalidate account counters', err.message);
        }

        if (updated.length) {
            this.logger.debug('Updating message collection %s %s entries', mailboxData._id, updated.length);
            try {
                await this.database.collection('messages').updateMany(
                    {
                        _id: {
                            $in: updated
                        },
                        mailbox: mailboxData._id
                    },
                    {
                        // only update modseq if the new value is larger than old one
                        $max: {
                            modseq
                        }
                    }
                );
            } catch (err) {
                this.logger.error('Error updating modseq for messages. %s', err.message);
            }
        }

        try {
            await this.prepareAccountCounterInvalidations(entries);
        } catch (err) {
            this.logger.error('Failed to prepare account counter invalidations', err.message);
        }

        for (let entry of entries) {
            if ((entry.command === 'EXISTS' && entry.junk) || entry.markHam) {
                await publish(this.redis, {
                    ev: entry.command === 'EXISTS' && entry.junk > 0 ? MARKED_SPAM : MARKED_HAM,
                    user: entry.user.toString(),
                    mailbox: entry.mailbox.toString(),
                    message: entry.message.toString(),
                    id: entry.uid
                });
            }
        }

        let r = await this.database.collection('journal').insertMany(entries, {
            writeConcern: 1,
            ordered: false
        });
        metrics.recordJournalEntries(entries);

        // trigger APNs push for new messages (fire-and-forget, debounced)
        if (this.apn && mailboxData && mailboxData._id) {
            let hasNewMessages = entries.some(entry => entry.command === 'EXISTS');
            if (hasNewMessages) {
                this.apn.notify(mailboxData.user, mailboxData._id);
            }
        }

        return r.insertedCount;
    }

    /**
     * Callback variant of addEntriesAsync()
     *
     * @param {String|Object} mailbox Mailbox ID or mailbox data
     * @param {Array|Object} entries An array of entries to be journaled
     * @param {Function} callback Runs once the entries are either stored or an error occurred
     */
    addEntries(mailbox, entries, callback) {
        this.addEntriesAsync(mailbox, entries).then(count => callback(null, count), callback);
    }

    /**
     * Sends a notification to the mailbox owner and to all users the mailbox is
     * shared with. Grantees are resolved with an indexed query against the acls
     * collection, skipped for owners known to have no grants (see _hasAclGrants).
     * Intentionally not gated on the ACL config flag: this code also runs in host
     * applications (Haraka, ZoneMTA) that do not share the IMAP configuration
     *
     * @param {Object} mailboxData Mailbox data object with _id and user
     * @param {Object} [payload] Optional payload for the notification
     */
    fireForMailbox(mailboxData, payload) {
        if (!mailboxData || !mailboxData.user) {
            return;
        }

        this.fire(mailboxData.user, payload);

        this._hasAclGrants(mailboxData.user)
            .then(hasGrants => {
                if (!hasGrants) {
                    return [];
                }
                return this.database
                    .collection('acls')
                    .find({
                        $or: [
                            // grantees of this mailbox
                            { type: 'mailbox', resource: mailboxData._id },
                            // grantees of an account wide grant on the owner see every mailbox
                            { type: 'mailbox', resource: null, owner: mailboxData.user }
                        ]
                    })
                    .project({
                        user: true
                    })
                    .toArray();
            })
            .then(aclList => {
                let fired = new Set([mailboxData.user.toString()]);
                for (let aclData of aclList) {
                    let granteeId = aclData.user.toString();
                    if (!fired.has(granteeId)) {
                        fired.add(granteeId);
                        this.fire(aclData.user, payload);
                    }
                }
            })
            .catch(() => false);
    }

    /**
     * Resolves whether an owner has any ACL grants, so that the hot notification path of an
     * owner who shares nothing costs no query. Answers are cached per process and all of them
     * are dropped every ACL_OWNER_CACHE_TTL, which bounds memory and how long a new grant can
     * go without notifications from this process
     *
     * @param {ObjectId} owner Mailbox owner
     * @returns {Promise<Boolean>} true if the owner has at least one grant
     */
    async _hasAclGrants(owner) {
        let now = Date.now();
        if (now - this._aclOwnersCleared > ACL_OWNER_CACHE_TTL) {
            this._aclOwners.clear();
            this._aclOwnersCleared = now;
        }

        let key = owner.toString();
        if (!this._aclOwners.has(key)) {
            let aclData = await this.database.collection('acls').findOne({ owner }, { projection: { _id: true } });
            this._aclOwners.set(key, !!aclData);
        }
        return this._aclOwners.get(key);
    }

    /**
     * Sends a notification that there are new updates in the selected mailbox
     *
     * @param {String} user User ID
     */
    fire(user, payload) {
        if (!user) {
            return;
        }
        setImmediate(() => {
            const userId = user.toString();
            const data = JSON.stringify({
                e: userId,
                p: payload
            });
            this._usesWorkerWdEvents()
                .then(useWorkerWdEvents => {
                    if (!useWorkerWdEvents) {
                        metrics.recordNotification('legacy');
                        return this.redis.publish(LEGACY_CHANNEL, data);
                    }

                    const key = this._getUserWorkersKey(userId);
                    const minScore = Date.now() - USER_WORKERS_TTL_MS;
                    // send message only to workers that actually service this user
                    return this.redis.zrangebyscore(key, minScore, '+inf').then(workers => {
                        if (!workers || !workers.length) {
                            metrics.recordNotification('no-workers');
                            return;
                        }

                        metrics.recordNotification('worker');
                        const pipeline = this.redis.pipeline();
                        workers.forEach(workerId => pipeline.publish(this._getWorkerChannel(workerId), data));
                        return pipeline.exec();
                    });
                })
                .catch(() => false);
        });
    }

    _usesWorkerWdEvents() {
        // Use promise memoization
        if (this._userRegistryState.useWorkerWdEventsUpdated > Date.now() - USE_WORKER_WD_EVENTS_CACHE_TTL) {
            return Promise.resolve(this._userRegistryState.useWorkerWdEvents);
        }

        // return memoized promise
        if (this._userRegistryState.useWorkerWdEventsPending) {
            return this._userRegistryState.useWorkerWdEventsPending;
        }

        // Return settingsHandler async request promise
        this._userRegistryState.useWorkerWdEventsPending = this.settingsHandler
            .get(USE_WORKER_WD_EVENTS_SETTING, { default: false })
            .then(useWorkerWdEvents => {
                this._userRegistryState.useWorkerWdEvents = !!useWorkerWdEvents;
                this._userRegistryState.useWorkerWdEventsUpdated = Date.now();
                return this._userRegistryState.useWorkerWdEvents;
            })
            .catch(() => {
                this._userRegistryState.useWorkerWdEventsUpdated = Date.now();
                return this._userRegistryState.useWorkerWdEvents;
            })
            .finally(() => {
                this._userRegistryState.useWorkerWdEventsPending = null;
            });

        // return promise
        return this._userRegistryState.useWorkerWdEventsPending;
    }

    _getUserWorkersKey(userId) {
        return `${USER_WORKERS_PREFIX}${userId}`;
    }

    _getWorkerChannel(workerId) {
        return `${WORKER_CHANNEL_PREFIX}${workerId}`;
    }

    _incrementUserListener(userId) {
        let counts = this._userRegistryState.counts;
        let count = counts.get(userId) || 0;
        count++;
        counts.set(userId, count);

        let processCount = (PROCESS_USER_REGISTRY_STATE.counts.get(userId) || 0) + 1;
        PROCESS_USER_REGISTRY_STATE.counts.set(userId, processCount);
        PROCESS_USER_REGISTRY_STATE.listeners++;

        if (processCount === 1) {
            this._registerUserWorker(userId);
        }
        this._updateListenerMetrics();
    }

    _decrementUserListener(userId) {
        let counts = this._userRegistryState.counts;
        let count = counts.get(userId) || 0;
        if (!count) {
            return;
        }

        if (count === 1) {
            counts.delete(userId);
        } else {
            counts.set(userId, count - 1);
        }

        let processCount = PROCESS_USER_REGISTRY_STATE.counts.get(userId) || 0;
        if (processCount <= 1) {
            PROCESS_USER_REGISTRY_STATE.counts.delete(userId);
            this._unregisterUserWorker(userId);
        } else {
            PROCESS_USER_REGISTRY_STATE.counts.set(userId, processCount - 1);
        }
        PROCESS_USER_REGISTRY_STATE.listeners = Math.max(PROCESS_USER_REGISTRY_STATE.listeners - 1, 0);
        this._updateListenerMetrics();
    }

    _updateListenerMetrics() {
        metrics.setNotificationListenerCounts(PROCESS_USER_REGISTRY_STATE.counts.size, PROCESS_USER_REGISTRY_STATE.listeners);
    }

    _registerUserWorker(userId) {
        let key = this._getUserWorkersKey(userId);
        this.redis
            .pipeline()
            .zadd(key, Date.now(), this._userRegistryState.workerId)
            .expire(key, USER_WORKERS_TTL + 60)
            .exec()
            .catch(() => false);
    }

    _unregisterUserWorker(userId) {
        let key = this._getUserWorkersKey(userId);
        this.redis.zrem(key, this._userRegistryState.workerId).catch(() => false);
    }

    _refreshUserWorkers() {
        let counts = this._userRegistryState.counts;
        if (!counts || !counts.size) {
            return;
        }

        let redis = this._userRegistryState.redis || this.redis;
        let pipeline = redis.pipeline();
        let now = Date.now();
        let minScore = now - USER_WORKERS_TTL_MS;
        for (let userId of counts.keys()) {
            let key = this._getUserWorkersKey(userId);
            pipeline.zremrangebyscore(key, 0, minScore);
            pipeline.zadd(key, now, this._userRegistryState.workerId);
            pipeline.expire(key, USER_WORKERS_TTL + 60);
        }
        pipeline.exec().catch(() => false);
    }

    /**
     * Returns all entries from the journal that have higher than provided modification index
     *
     * @param {String} mailbox Mailbox ID
     * @param {Number} modifyIndex Last known modification id
     * @param {Function} callback Returns update entries as an array
     */
    getUpdates(mailbox, modifyIndex, callback) {
        modifyIndex = Number(modifyIndex) || 0;
        this.database
            .collection('journal')
            .find({
                mailbox: mailbox._id || mailbox,
                modseq: {
                    $gt: modifyIndex
                }
            })
            .toArray()
            .then(updates => callback(null, updates), callback);
    }

    async updateCounters(entries) {
        if (!entries) {
            return;
        }

        let counters = new Map();
        (Array.isArray(entries) ? entries : [].concat(entries || [])).forEach(entry => {
            let m = entry.mailbox.toString();
            if (!counters.has(m)) {
                counters.set(m, { total: 0, unseen: 0, unseenChange: false });
            }

            switch (entry && entry.command) {
                case 'EXISTS':
                    counters.get(m).total += 1;
                    if (entry.unseen) {
                        counters.get(m).unseen += 1;
                    }
                    break;
                case 'EXPUNGE':
                    counters.get(m).total -= 1;
                    if (entry.unseen) {
                        counters.get(m).unseen -= 1;
                    }
                    break;
                case 'FETCH':
                    if (entry.unseen) {
                        // either increase or decrease
                        counters.get(m).unseen += typeof entry.unseen === 'number' ? entry.unseen : 1;
                    } else if (entry.unseenChange) {
                        // volatile change, just clear the cache
                        counters.get(m).unseenChange = true;
                    }
                    break;
            }
        });

        for (let row of Array.from(counters)) {
            if (!row || !row.length) {
                continue;
            }

            let mailbox = row[0];
            let delta = row[1];

            await this.redis.cachedcounter(`total:${mailbox}`, delta.total, consts.MAILBOX_COUNTER_TTL);

            if (delta.unseenChange) {
                // Message info changed in mailbox, so just te be sure, clear the unseen counter as well
                // Unseen counter is more volatile and also easier to count (usually only a small number on indexed messages)
                await this.redis.del('unseen:' + mailbox);
            } else if (delta.unseen) {
                await this.redis.cachedcounter(`unseen:${mailbox}`, delta.unseen, consts.MAILBOX_COUNTER_TTL);
            }
        }
    }

    async prepareAccountCounterInvalidations(entries) {
        const deletions = (Array.isArray(entries) ? entries : [entries]).filter(entry => entry?.command === 'DELETE' && entry.user);
        const entriesByUser = new Map();

        for (const entry of deletions) {
            entry.flaggedCounterInvalidated = true;
            const userKey = entry.user.toString();
            if (!entriesByUser.has(userKey)) {
                entriesByUser.set(userKey, []);
            }
            entriesByUser.get(userKey).push(entry);
        }

        for (const [userKey, userEntries] of entriesByUser) {
            const counterLabels = await tools.getTrackedLabels(this.redis, userKey);
            for (const entry of userEntries) {
                entry.counterLabels = counterLabels;
            }
        }
    }

    async updateAccountCounters(entries) {
        const list = Array.isArray(entries) ? entries : [].concat(entries || []);

        const user = list[0]?.user;
        if (!user) {
            return;
        }

        const labels = list.flatMap(entry => [...(entry?.labels ?? []), ...(entry?.addedLabels ?? []), ...(entry?.removedLabels ?? [])]);
        await tools.trackLabels(this.redis, user, labels);

        const countersChanged =
            labels.length > 0 ||
            list.some(
                entry =>
                    ['EXISTS', 'EXPUNGE', 'DELETE'].includes(entry?.command) ||
                    (entry?.command === 'FETCH' && Array.isArray(entry.flags)) ||
                    entry?.flagged === true ||
                    typeof entry?.flaggedChangedTo === 'boolean' ||
                    entry?.unseenChange
            );
        if (countersChanged) {
            await tools.bumpAccountCounterVersion(this.redis, user);
        }
    }

    allocateConnection(data, callback) {
        if (!data || !data.session || this.connectionSessions.has(data.session)) {
            return callback(null, true);
        }

        let rlkey = 'lim:' + data.service;
        const { closed: socketClosed, connecting, destroyed } = data.session?.socket || {};

        if (!socketClosed && !connecting && !destroyed) {
            // socket alive, not closed
            this.counters.limitedcounter(rlkey, data.user, 1, data.limit || 15, (err, res) => {
                if (err) {
                    return callback(err);
                }

                if (!res.success) {
                    return callback(null, false);
                }

                this.connectionSessions.set(data.session, { service: data.service, user: data.user });

                return callback(null, true);
            });
        } else {
            // socket dead/closed/undefined
            const err = new Error('[ALERT] Socket closed unexpectedly before authentication completed.');
            err.response = 'NO';
            return callback(err, false);
        }
    }

    releaseConnection(data, callback) {
        // unauthenticated sessions are unknown
        if (!data || !data.session || !this.connectionSessions.has(data.session)) {
            return callback(null, true);
        }

        let entry = this.connectionSessions.get(data.session);
        this.connectionSessions.delete(data.session);

        let rlkey = 'lim:' + entry.service;
        this.counters.limitedcounter(rlkey, entry.user, -1, 0, err => {
            if (err) {
                this.logger.debug('[%s] Failed to release connection for user %s. %s', data.session.id, entry.user, err.message);
            }
            return callback(null, true);
        });
    }
}

module.exports = ImapNotifier;
