'use strict';

const config = require('@zone-eu/wild-config');
const { objectIdSchema, labelSchema, labelsSchema, queueIdSchema } = require('../schemas/json-schemas');
const log = require('npmlog');
const libmime = require('libmime');
const MailComposer = require('nodemailer/lib/mail-composer');
const { htmlToText } = require('html-to-text');
const ObjectId = require('mongodb').ObjectId;
const tools = require('../tools');
const consts = require('../consts');
const { getUserLimit } = require('../user-limits');
const { createApiDownloadLimiter } = require('../api-download');
const libbase64 = require('libbase64');
const libqp = require('libqp');
const { Transform, Writable, pipeline } = require('stream');
const { pipeline: pipelinePromise } = require('stream/promises');
const { buffer } = require('stream/consumers');
const forward = require('../forward');
const Maildropper = require('../maildropper');
const roles = require('../roles');
const { preprocessAttachments } = require('../data-url');
const TaskHandler = require('../task-handler');
const { prepareSearchFilter, uidRangeStringToQuery } = require('../prepare-search-filter');
const { getMongoDBQuery /*, getElasticSearchQuery*/ } = require('../search-query');
//const { getClient } = require('../elasticsearch');
let iconv = require('iconv-lite');

const BimiHandler = require('../bimi-handler');
const { AddressOptionalNameArray, Header, Attachment, ReferenceWithAttachments, Bimi, AddressOptionalName } = require('../schemas/request/messages-schemas');
const { MsgEnvelope, MsgVerificationResults } = require('../schemas/response/messages-schemas');

const userId = { $ref: 'wd:userId' };
const mailboxId = { $ref: 'wd:mailboxId' };
const messageId = { $ref: 'wd:messageId' };
const sessSchema = { $ref: 'wd:sess' };
const sessIPSchema = { $ref: 'wd:ip' };
const nextPageCursorSchema = { $ref: 'wd:cursor', description: 'Cursor value for next page, retrieved from nextCursor response value' };
const previousPageCursorSchema = { $ref: 'wd:cursor', description: 'Cursor value for previous page, retrieved from previousCursor response value' };

// Joi.string().trim().empty(''): no length cap (only the fulltext query field had max 255)
const shortTextQuery = description => ({ type: 'string', minLength: 1, wdTrim: true, wdEmpty: true, description });

// message uid set: comma separated list or colon separated range
const uidRangeSchema = description => ({
    type: 'string',
    pattern: '^\\d+(,\\d+)*$|^\\d+:(\\d+|\\*)$',
    wdRequired: true,
    description
});

// Joi.alternatives(Joi.date(), booleanSchema): datestring or boolean false.
// wdEmpty belongs next to anyOf, not inside a branch: the convert pre-pass only
// reads it at the level it walks, so an empty value would otherwise be a 400
// (Joi dropped the key through .empty(''))
const expiresSchema = description => ({
    wdEmpty: true,
    anyOf: [
        { wdType: 'date', wdInstanceof: 'Date' },
        { type: 'boolean', wdType: 'boolean' }
    ],
    description
});

// ---- response building blocks: containers stay open so serialization is a
// pass-through of what the restify implementation sent ----

const AddressResponse = {
    type: 'object',
    title: 'Address',
    additionalProperties: true,
    properties: {
        name: { type: 'string', description: 'Name of the sender/recipient' },
        address: { type: 'string', description: 'Address of the sender/recipient' }
    }
};

const attachmentListItemResponse = {
    type: 'object',
    additionalProperties: true,
    properties: {
        id: { type: 'string', description: 'Attachment ID' },
        hash: { type: 'string', description: 'SHA-256 hash of the contents of the attachment' },
        filename: { type: 'string', description: 'Filename of the attachment' },
        contentType: { type: 'string', description: 'MIME type' },
        disposition: { description: 'Attachment disposition' },
        transferEncoding: { description: 'Which transfer encoding was used (actual content when fetching attachments is not encoded)' },
        related: { type: 'boolean', description: 'Was this attachment found from a multipart/related node. This usually means that this is an embedded image' },
        sizeKb: { type: 'number', description: 'Approximate size of the attachment in kilobytes' },
        size: { type: 'number', description: 'Attachment filesize in bytes' }
    }
};

const bimiResponse = {
    type: 'object',
    additionalProperties: true,
    description: 'BIMI logo info. If logo validation failed in any way, then this property is not set',
    properties: {
        certified: { type: 'boolean', description: 'If true, then this logo is from a VMC file' },
        url: { type: 'string', description: 'URL of the resource the logo was retrieved from' },
        image: { type: 'string', description: 'Data URL for the SVG image' },
        type: { type: 'string', description: 'Certificate type (only for VMC files)' }
    }
};

const contentTypeResponse = {
    type: 'object',
    title: 'ContentType',
    additionalProperties: true,
    description: 'Parsed Content-Type header. Usually needed to identify encrypted messages and such',
    properties: {
        value: { type: 'string', description: 'MIME type of the message, eg. "multipart/mixed"' },
        params: { type: 'object', additionalProperties: true, description: 'An object with Content-Type params as key-value pairs' }
    }
};

const messageListingItemResponse = {
    type: 'object',
    title: 'GetMessagesResult',
    additionalProperties: true,
    properties: {
        id: { type: 'number', description: 'ID of the Message' },
        mailbox: { type: 'string', description: 'ID of the Mailbox' },
        thread: { type: 'string', description: 'ID of the Thread' },
        threadMessageCount: { type: 'number', description: 'Amount of messages in the Thread. Included if threadCounters query argument was true' },
        hasDrafts: {
            type: 'boolean',
            description:
                'For collapsed results, true if the Thread contains at least one draft. For non-collapsed results, true if at least one draft references the message. Included if includeHasDrafts query argument was true'
        },
        from: { ...AddressResponse, description: 'Sender in From: field' },
        to: { type: 'array', items: AddressResponse, description: 'Recipients in To: field' },
        cc: { type: 'array', items: AddressResponse, description: 'Recipients in Cc: field' },
        bcc: { type: 'array', items: AddressResponse, description: 'Recipients in Bcc: field. Usually only available for drafts' },
        messageId: { type: 'string', description: 'Message ID' },
        subject: { type: 'string', description: 'Message subject' },
        date: { description: 'Date string from header' },
        idate: { description: 'Date string of receive time' },
        intro: { type: 'string', description: 'First 128 bytes of the message' },
        attachments: { type: 'boolean', description: 'Does the message have attachments' },
        attachmentsList: { type: 'array', items: attachmentListItemResponse, description: 'Attachments for the message' },
        size: { type: 'number', description: 'Message size in bytes' },
        seen: { type: 'boolean', description: 'Is this message already seen. For collapsed results, true if all messages in the thread are seen' },
        deleted: {
            type: 'boolean',
            description: 'Does this message have a Deleted flag (should not have as messages are automatically deleted once this flag is set)'
        },
        flagged: { type: 'boolean', description: 'Does this message have a Flagged flag. For collapsed results, true if any message in the thread is flagged' },
        draft: { type: 'boolean', description: 'is this message a draft' },
        answered: { type: 'boolean', description: 'Does this message have a Answered flag' },
        forwarded: { type: 'boolean', description: 'Does this message have a $Forwarded flag' },
        labels: { type: 'array', items: { type: 'string' }, description: 'Custom labels set on this message' },
        references: { type: 'array', items: { type: 'string' }, description: 'References' },
        bimi: bimiResponse,
        contentType: contentTypeResponse,
        encrypted: { type: 'boolean', description: 'Specifies whether the message is encrypted' },
        metaData: { description: 'Custom metadata value. Included if metaData query argument was true' },
        headers: { type: 'object', additionalProperties: true, description: 'All parsed message headers. Included when includeHeaders is true' }
    }
};

const messageListingResponse = (title, itemResponse = messageListingItemResponse) => ({
    type: 'object',
    title,
    additionalProperties: true,
    properties: {
        success: { $ref: 'wd:successRes' },
        query: { type: 'string', description: 'Query' },
        total: { $ref: 'wd:totalRes' },
        page: { $ref: 'wd:pageRes' },
        specialUse: { description: 'Special use. If available' },
        previousCursor: { $ref: 'wd:previousCursorRes' },
        nextCursor: { $ref: 'wd:nextCursorRes' },
        results: { type: 'array', items: itemResponse, description: 'Message listing' }
    },
    required: ['success']
});

const searchMessagesResponse = messageListingResponse('SearchMessagesResponse');
searchMessagesResponse.properties.total = {
    allOf: [{ $ref: 'wd:totalRes' }],
    description: 'Total number of matching messages or threads. Omitted when includeTotal is false'
};

// archived messages are identified by their archive ObjectId, not a numeric
// mailbox uid; a numeric id type would make the serializer reject the listing
const archivedListingProperties = Object.assign({}, messageListingItemResponse.properties, {
    id: { description: 'ID of the archived Message' }
});
// the archive listing computes no hasDrafts value
delete archivedListingProperties.hasDrafts;
const archivedMessageListingItemResponse = Object.assign({}, messageListingItemResponse, {
    title: 'GetArchivedMessagesResult',
    properties: archivedListingProperties
});
const { mongopagingFindWrapper, mongopagingAggregateWrapper } = require('../mongopaging-find-wrapper');
const { isEncryptedContentType } = require('../message-handler');
const { parseListId, parseListUnsubscribe } = require('../list-headers');
const unfoldHeader = require('../../imap-core/lib/unfold-header');
const { ensureLabels, attachLabelNames } = require('../label-handler');

/**
 * Passes the stored bytes of an attachment through and fails at the end when there were not exactly as many as
 * the attachment has, which means the stored payload is damaged
 */
function storedLengthCheck(attachmentData) {
    let received = 0;
    return new Transform({
        transform(chunk, encoding, done) {
            received += chunk.length;
            done(null, chunk);
        },
        flush(done) {
            done(received === attachmentData.length ? null : new Error(`Attachment has ${received} bytes instead of ${attachmentData.length}`));
        }
    });
}

// Explicit mailbox searches use ObjectId equality. Searchable Junk/Trash
// exclusion can generate either $in or $nin, so neither identifies user scope.
const hasExplicitMailboxScope = filter => {
    if (filter.mailbox instanceof ObjectId) {
        return true;
    }

    // One scoped AND clause bounds the entire query; every OR branch must be
    // scoped. Negated mailbox clauses do not bound the search to those folders.
    if (Array.isArray(filter.$and) && filter.$and.some(hasExplicitMailboxScope)) {
        return true;
    }

    return Array.isArray(filter.$or) && filter.$or.length > 0 && filter.$or.every(hasExplicitMailboxScope);
};

module.exports = (db, server, messageHandler, userHandler, storageHandler, settingsHandler) => {
    const prepareApiDownload = createApiDownloadLimiter(db, settingsHandler);
    let maildrop = new Maildropper({
        db,
        zone: config.sender.zone,
        collection: config.sender.collection,
        gfs: config.sender.gfs,
        maxQueueTime: config.sender.maxQueueTime,
        loopSecret: config.sender.loopSecret
    });

    const bimiHandler = BimiHandler.create({
        database: db.database,
        loggelf: message => server.loggelf(message)
    });

    const taskHandler = new TaskHandler({ database: db.database });

    const getMailboxCounter = tools.getMailboxCounter;
    const getLabelCounter = tools.getLabelCounter;
    const getFlagCounter = tools.getFlagCounter;
    const getFlaggedCounter = tools.getFlaggedCounter;
    const getUserLabels = tools.getUserLabels;

    // expands the getMessageAttachment route pattern (restify-era code used the
    // router's render() for this)
    const attachmentUrl = (user, mailbox, message, attachment) =>
        `/users/${encodeURIComponent(user)}/mailboxes/${encodeURIComponent(mailbox)}/messages/${encodeURIComponent(message)}/attachments/${encodeURIComponent(
            attachment
        )}`;

    const getMessageListingProjection = (metaData, includeHeaders) => {
        const projection = {
            _id: true,
            uid: true,
            msgid: true,
            mailbox: true,
            'mimeTree.attachmentMap': true,
            hdate: true,
            idate: true,
            subject: true,
            ha: true,
            attachments: true,
            size: true,
            intro: true,
            unseen: true,
            undeleted: true,
            flagged: true,
            draft: true,
            thread: true,
            flags: true,
            labels: true,
            verificationResults: true
        };

        projection[metaData ? 'meta' : 'meta.from'] = true;

        if (includeHeaders === true) {
            // get all headers
            projection['mimeTree.parsedHeader'] = true;
        } else {
            // get only required headers
            for (let requiredHeader of [
                'mimeTree.parsedHeader.from',
                'mimeTree.parsedHeader.sender',
                'mimeTree.parsedHeader.to',
                'mimeTree.parsedHeader.cc',
                'mimeTree.parsedHeader.bcc',
                'mimeTree.parsedHeader.content-type',
                'mimeTree.parsedHeader.references'
            ]) {
                projection[requiredHeader] = true;
            }
        }

        return projection;
    };

    // Updates the stored copies of a queued message, eg. the entry in the Sent Mail folder, to match
    // the delivery time of the queue entry. Returns the count of messages that were updated.
    const updateStoredOutboundDate = async (user, queueId, sendTime) => {
        // a queue ID is referenced by the stored copy of the submitted message and, for forwards and
        // autoreplies, by the message that triggered these, so this is a handful of documents at most
        let messages = await db.database
            .collection('messages')
            .find({
                user,
                outbound: queueId
            })
            .project({
                _id: false,
                mailbox: true,
                uid: true
            })
            .toArray();

        let updated = 0;
        for (let messageData of messages) {
            updated += await messageHandler.updateAsync(user, messageData.mailbox, messageData.uid, { date: sendTime });
        }

        return updated;
    };

    const addThreadCountersToMessageList = async (
        user,
        list,
        {
            collection = 'messages',
            includeThreadMessageCount = true,
            includeThreadUnseen = false,
            includeThreadFlagged = false,
            includeHasDrafts = false,
            matchDraftReferences = false
        } = {}
    ) => {
        const threadIdsToCount = list.map(message => message.thread);
        const group = {
            _id: '$thread'
        };

        if (includeThreadMessageCount) {
            group.count = {
                $sum: 1
            };
        }

        if (includeThreadUnseen) {
            group.unseen = {
                $max: {
                    $cond: ['$unseen', 1, 0]
                }
            };
        }

        if (includeThreadFlagged) {
            group.flagged = {
                $max: {
                    $cond: ['$flagged', 1, 0]
                }
            };
        }

        if (includeHasDrafts && !matchDraftReferences) {
            group.hasDrafts = {
                $max: {
                    $cond: ['$draft', 1, 0]
                }
            };
        }

        if (includeHasDrafts && matchDraftReferences) {
            // References contains the entire thread ancestry. In-Reply-To identifies the direct parent for both API and IMAP drafts.
            group.draftReferences = {
                $addToSet: {
                    $cond: ['$draft', '$mimeTree.parsedHeader.in-reply-to', false]
                }
            };
            // API forward drafts have no In-Reply-To header. Their metadata identifies the exact source message.
            group.forwardDraftReferences = {
                $addToSet: {
                    $cond: [{ $and: ['$draft', { $eq: ['$meta.reference.action', 'forward'] }] }, '$meta.reference', false]
                }
            };
        }

        const threadCounts = await db.database
            .collection(collection)
            .aggregate([
                {
                    $match: {
                        user: new ObjectId(user),
                        thread: { $in: threadIdsToCount }
                    }
                },
                {
                    $group: group
                }
            ])
            .toArray();

        const threadCountMap = new Map(threadCounts.map(thread => [thread._id.toString(), thread]));

        return list.map(message => {
            const matchingThreadCount = threadCountMap.get(message.thread.toString());

            if (includeThreadMessageCount) {
                message.threadMessageCount = matchingThreadCount ? matchingThreadCount.count : undefined;
            }

            if (includeThreadUnseen) {
                message.unseen = !!(matchingThreadCount && matchingThreadCount.unseen);
            }

            if (includeThreadFlagged) {
                message.flagged = !!(matchingThreadCount && matchingThreadCount.flagged);
            }

            if (!includeHasDrafts) {
                return message;
            }

            if (matchDraftReferences) {
                const draftReferences = new Set(
                    ((matchingThreadCount && matchingThreadCount.draftReferences) || [])
                        .flatMap(reference => [].concat(reference || []))
                        .flatMap(reference => reference.toString().split(/\s+/))
                        .filter(reference => reference)
                );

                const hasForwardDraft = ((matchingThreadCount && matchingThreadCount.forwardDraftReferences) || []).some(
                    reference => reference && reference.mailbox && reference.mailbox.toString() === message.mailbox.toString() && reference.id === message.uid
                );

                message.hasDrafts = draftReferences.has(message.msgid) || hasForwardDraft;
            } else {
                message.hasDrafts = !!(matchingThreadCount && matchingThreadCount.hasDrafts);
            }

            return message;
        });
    };

    const getCollapsedMessagePipeline = (filter, sortAscending, paginatedField = 'idate') => {
        const sortDirection = sortAscending ? 1 : -1;
        const sort = {
            [paginatedField]: sortDirection
        };

        if (paginatedField !== '_id') {
            sort._id = sortDirection;
        }

        // Only carry the identifiers of each thread's newest message through the
        // aggregation. On a sharded cluster everything after the per-shard sort runs
        // on a single merging node, so grouping full documents with $$ROOT would move
        // the entire mailbox over the network and spill to disk there. The page of
        // matching documents is fetched separately by _id in getCollapsedListing()
        const group = {
            _id: '$thread',
            mid: {
                $first: '$_id'
            }
        };

        // expose the same field names the paging cursor logic reads from a message
        // document, with _id being the id of the message, not the thread
        const tupleProjection = {
            _id: '$mid'
        };

        if (paginatedField !== '_id') {
            group[paginatedField] = {
                $first: `$${paginatedField}`
            };
            tupleProjection[paginatedField] = true;
        }

        return [
            {
                $match: filter
            },
            {
                $sort: sort
            },
            {
                $group: group
            },
            {
                $project: tupleProjection
            }
        ];
    };

    const getCollapsedListing = async (filter, { limit, projection, paginatedField, sortAscending, next, previous, maxTimeMS, includeTotal }) => {
        const listingWrapper = await mongopagingAggregateWrapper(db.database.collection('messages'), {
            pipeline: getCollapsedMessagePipeline(filter, sortAscending, paginatedField),
            limit,
            paginatedField,
            sortAscending,
            next,
            previous,
            includeTotal,
            aggregateOptions: {
                allowDiskUse: true,
                maxTimeMS
            }
        });

        const tuples = listingWrapper.listing.results || [];
        if (tuples.length) {
            const documentQuery = { _id: { $in: tuples.map(tuple => tuple._id) } };

            // keep equality keys from the original filter so the query stays routed
            // to the shards that hold this mailbox instead of hitting every shard
            for (const routingKey of ['mailbox', 'user']) {
                if (filter[routingKey] && typeof filter[routingKey].toHexString === 'function') {
                    documentQuery[routingKey] = filter[routingKey];
                }
            }

            const documents = await db.database.collection('messages').find(documentQuery, { projection, maxTimeMS }).toArray();

            const documentMap = new Map(documents.map(messageData => [messageData._id.toString(), messageData]));
            listingWrapper.listing.results = tuples.map(tuple => documentMap.get(tuple._id.toString())).filter(messageData => messageData);
        }

        return listingWrapper;
    };

    const applyBimiToListing = async messages => {
        let bimiList = new Set();
        for (let messageData of messages) {
            if (
                messageData.verificationResults &&
                messageData.verificationResults.bimi &&
                typeof messageData.verificationResults.bimi.toHexString === 'function'
            ) {
                let bimiId = messageData.verificationResults.bimi.toString();
                bimiList.add(bimiId);
            }
        }

        if (bimiList.size) {
            try {
                let bimiEntries = await db.database
                    .collection('bimi')
                    .find({ _id: { $in: Array.from(bimiList).map(id => new ObjectId(id)) } })
                    .toArray();

                for (let messageData of messages) {
                    if (messageData.verificationResults && messageData.verificationResults.bimi) {
                        let bimiData = bimiEntries.find(entry => entry._id.equals(messageData.verificationResults.bimi));
                        if (bimiData?.content && !bimiData?.error) {
                            messageData.bimi = {
                                certified: bimiData.type === 'authority',
                                url: bimiData.url,
                                image: `data:image/svg+xml;base64,${bimiData.content.toString('base64')}`,
                                type: bimiData.type === 'authority' ? bimiData.vmc?.type || 'VMC' : undefined
                            };
                        }
                        delete messageData.verificationResults.bimi;
                    }
                }
            } catch (err) {
                log.error('BIMI', 'messages=%s error=%s', Array.from(bimiList).join(','), err.message);
            }
        }
    };

    const labelIdSchema = objectIdSchema('ID of the label', { wdRequired: true });
    const labelMetaDataSchema = description => ({ type: 'object', additionalProperties: true, description });

    const labelResponse = title => ({
        type: 'object',
        title,
        additionalProperties: true,
        properties: {
            success: { $ref: 'wd:successRes' },
            id: { type: 'string', description: 'ID of the label' },
            name: { type: 'string', description: 'Label name' },
            metaData: { type: 'object', additionalProperties: true, description: 'Custom label metadata' }
        },
        required: ['success', 'id', 'name']
    });

    server.route({
        method: 'GET',
        url: '/users/:user/labels',
        schema: {
            summary: 'List labels of a user',
            description:
                'Lists persistent labels, including empty labels, with optional message counters. With searchable=true (the default), the counters exclude messages in Junk and Trash. With searchable=false, they include all mailboxes.',
            tags: ['Messages']
        },
        config: {
            name: 'getUserLabels',
            allowUnknown: true,
            validationObjs: {
                requestBody: {},
                pathParams: {
                    user: userId
                },
                queryParams: {
                    counters: {
                        $ref: 'wd:boolean',
                        default: false,
                        description: 'Should the response include counters (total + unseen). Counters come with some overhead.'
                    },
                    searchable: {
                        $ref: 'wd:boolean',
                        default: true,
                        description: 'When counters are requested, whether to exclude messages in Junk and Trash'
                    },
                    sess: sessSchema,
                    ip: sessIPSchema
                },
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'UserLabelsResponse',
                            additionalProperties: true,
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                labels: {
                                    type: 'array',
                                    description: 'Labels of the user',
                                    items: {
                                        type: 'object',
                                        additionalProperties: true,
                                        properties: {
                                            id: { type: 'string', description: 'ID of the label' },
                                            name: { type: 'string', description: 'Label name' },
                                            metaData: { type: 'object', additionalProperties: true, description: 'Custom label metadata' },
                                            total: { type: 'number', description: 'Total number of messages with this label' },
                                            unseen: { type: 'number', description: 'Unseen number of messages with this label' }
                                        },
                                        required: ['id', 'name']
                                    }
                                }
                            },
                            required: ['success', 'labels']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).readOwn('labels'));
            } else {
                req.validate(roles.can(req.role).readAny('labels'));
            }

            const user = new ObjectId(values.user);
            const userExists = await db.users.collection('users').countDocuments({ _id: user }, { limit: 1 });
            if (!userExists) {
                return reply.code(404).send({
                    error: 'This user does not exist',
                    code: 'UserNotFound'
                });
            }

            const labels = await getUserLabels(db, user, values.counters, values.searchable);

            return reply.send({
                success: true,
                labels
            });
        }
    });

    server.route({
        method: 'GET',
        url: '/users/:user/labels/:label',
        schema: {
            summary: 'Get label details',
            description: 'Returns a persistent label of the user.',
            tags: ['Messages']
        },
        config: {
            name: 'getLabel',
            allowUnknown: true,
            validationObjs: {
                requestBody: {},
                pathParams: {
                    user: userId,
                    label: labelIdSchema
                },
                queryParams: { sess: sessSchema, ip: sessIPSchema },
                response: {
                    200: {
                        description: 'Success',
                        model: labelResponse('GetLabelResponse')
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).readOwn('labels'));
            } else {
                req.validate(roles.can(req.role).readAny('labels'));
            }

            const record = await db.database
                .collection('labels')
                .findOne(
                    { _id: new ObjectId(values.label), user: new ObjectId(values.user), deleting: { $ne: true } },
                    { projection: { name: 1, metaData: 1 }, maxTimeMS: consts.DB_MAX_TIME_MAILBOXES }
                );
            if (!record) {
                return reply.code(404).send({ error: 'This label does not exist', code: 'LabelNotFound' });
            }
            return reply.send({ success: true, id: record._id.toString(), name: record.name, metaData: record.metaData });
        }
    });

    server.route({
        method: 'POST',
        url: '/users/:user/labels',
        schema: {
            summary: 'Create a label',
            description: 'Creates a persistent label. Repeated creation returns the existing label.',
            tags: ['Messages']
        },
        config: {
            name: 'createLabel',
            allowUnknown: true,
            validationObjs: {
                pathParams: { user: userId },
                queryParams: {},
                requestBody: {
                    name: labelSchema('Label name, at most 256 characters', { wdRequired: true }),
                    metaData: labelMetaDataSchema('Custom JSON metadata'),
                    sess: sessSchema,
                    ip: sessIPSchema
                },
                response: {
                    200: {
                        description: 'Success',
                        model: labelResponse('CreateLabelResponse')
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).createOwn('labels'));
            } else {
                req.validate(roles.can(req.role).createAny('labels'));
            }

            const user = new ObjectId(values.user);
            const userData = req.userData?._id.equals(user)
                ? req.userData
                : await db.users.collection('users').findOne({ _id: user }, { projection: { maxLabels: true }, maxTimeMS: consts.DB_MAX_TIME_USERS });
            if (!userData) {
                return reply.code(404).send({
                    error: 'This user does not exist',
                    code: 'UserNotFound'
                });
            }

            const name = values.name;
            const labelResult = await ensureLabels(db.database, user, [name], { metaData: values.metaData, userData, redis: db.redis });
            const record = labelResult.labels[0];
            server.loggelf({
                short_message: labelResult.created.includes(name) ? '[LABELS] Created label' : '[LABELS] Existing label requested',
                _mail_action: 'label_create',
                _user: user.toString(),
                _label: name,
                _label_id: record._id.toString(),
                _label_created: labelResult.created.includes(name),
                _sess: values.sess,
                _ip: values.ip || req.remoteAddress
            });

            return reply.send({
                success: true,
                id: record._id.toString(),
                name,
                metaData: record.metaData
            });
        }
    });

    server.route({
        method: 'PUT',
        url: '/users/:user/labels/:label',
        schema: {
            summary: 'Rename a label',
            description: 'Updates a label while preserving its stable ID and all message and filter assignments.',
            tags: ['Messages']
        },
        config: {
            name: 'renameLabel',
            allowUnknown: true,
            validationObjs: {
                requestBody: {
                    name: labelSchema('New label name'),
                    metaData: labelMetaDataSchema('Custom JSON metadata'),
                    sess: sessSchema,
                    ip: sessIPSchema
                },
                queryParams: {},
                pathParams: {
                    user: userId,
                    label: labelIdSchema
                },
                response: {
                    200: {
                        description: 'Success',
                        model: labelResponse('RenameLabelResponse')
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).updateOwn('labels'));
            } else {
                req.validate(roles.can(req.role).updateAny('labels'));
            }

            const user = new ObjectId(values.user);
            const label = new ObjectId(values.label);
            const userExists = await db.users.collection('users').countDocuments({ _id: user }, { limit: 1 });
            if (!userExists) {
                return reply.code(404).send({
                    error: 'This user does not exist',
                    code: 'UserNotFound'
                });
            }

            const collection = db.database.collection('labels');
            const record = await collection.findOne(
                { _id: label, user },
                { projection: { name: 1, metaData: 1, deleting: 1 }, maxTimeMS: consts.DB_MAX_TIME_MAILBOXES }
            );
            if (!record) {
                return reply.code(404).send({
                    error: 'This label does not exist',
                    code: 'LabelNotFound'
                });
            }

            if (record.deleting) {
                return reply.code(409).send({
                    error: 'This label is being deleted',
                    code: 'LabelDeleting'
                });
            }

            const name = values.name || record.name;
            if (values.name === undefined && values.metaData === undefined) {
                return reply.code(400).send({ error: 'Provide name or metaData', code: 'InputValidationError' });
            }
            if (name === record.name && values.metaData === undefined) {
                return reply.send({
                    success: true,
                    id: record._id.toString(),
                    name,
                    metaData: record.metaData
                });
            }

            const conflict =
                name !== record.name &&
                (await collection.findOne({ user, name, _id: { $ne: label } }, { projection: { name: 1 }, maxTimeMS: consts.DB_MAX_TIME_MAILBOXES }));
            if (conflict) {
                return reply.code(409).send({
                    error: `Label ${name} already exists`,
                    code: 'LabelConflict'
                });
            }

            let renamed;
            try {
                renamed = await collection.findOneAndUpdate(
                    { _id: label, user, deleting: { $ne: true } },
                    { $set: { name, ...(values.metaData === undefined ? {} : { metaData: values.metaData }), updated: new Date() } },
                    {
                        returnDocument: 'after',
                        projection: { name: 1, metaData: 1 },
                        maxTimeMS: consts.DB_MAX_TIME_MAILBOXES,
                        includeResultMetadata: true
                    }
                );
            } catch (err) {
                if (err.code === 11000) {
                    return reply.code(409).send({
                        error: 'A label with the new name already exists',
                        code: 'LabelConflict'
                    });
                }
                throw err;
            }
            if (!renamed?.value) {
                return reply.code(404).send({
                    error: 'This label does not exist',
                    code: 'LabelNotFound'
                });
            }

            server.loggelf({
                short_message: '[LABELS] Renamed label',
                _mail_action: 'label_rename',
                _user: user.toString(),
                _label: record.name,
                _label_id: label.toString(),
                _new_name: name,
                _sess: values.sess,
                _ip: values.ip || req.remoteAddress
            });

            return reply.send({
                success: true,
                id: record._id.toString(),
                name,
                metaData: renamed.value.metaData
            });
        }
    });

    server.route({
        method: 'DELETE',
        url: '/users/:user/labels/:label',
        schema: {
            summary: 'Delete a label',
            description: 'Asynchronously removes this label and its assignments from messages and filters.',
            tags: ['Messages']
        },
        config: {
            name: 'deleteLabel',
            allowUnknown: true,
            validationObjs: {
                pathParams: {
                    user: userId,
                    label: labelIdSchema
                },
                queryParams: {
                    sess: sessSchema,
                    ip: sessIPSchema
                },
                requestBody: {},
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'DeleteLabelResponse',
                            additionalProperties: true,
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                scheduled: { type: 'string', description: 'ID of the label deletion task' },
                                existing: { type: 'boolean', description: 'True if an existing deletion task was reused' }
                            },
                            required: ['success', 'scheduled', 'existing']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).deleteOwn('labels'));
            } else {
                req.validate(roles.can(req.role).deleteAny('labels'));
            }

            const user = new ObjectId(values.user);
            const label = new ObjectId(values.label);
            const record = await db.database.collection('labels').findOne({ _id: label, user });
            if (!record) {
                return reply.code(404).send({
                    error: 'This label does not exist',
                    code: 'LabelNotFound'
                });
            }

            await db.database
                .collection('labels')
                .updateOne({ user, _id: label }, { $set: { deleting: true, deletingAt: new Date() } }, { maxTimeMS: consts.DB_MAX_TIME_MAILBOXES });

            let task;
            try {
                task = await taskHandler.ensure('label-delete', { user, label }, { user, label, name: record.name });
            } catch (err) {
                await db.database.collection('labels').updateOne({ user, _id: label }, { $unset: { deleting: true, deletingAt: true } });
                throw err;
            }

            server.loggelf({
                short_message: '[LABELS] Scheduled label deletion',
                _mail_action: 'label_delete',
                _task_id: task.task.toString(),
                _user: user.toString(),
                _label: record.name,
                _label_id: label.toString(),
                _task_existing: task.existing,
                _sess: values.sess,
                _ip: values.ip || req.remoteAddress
            });
            return reply.send({
                success: true,
                scheduled: task.task.toString(),
                existing: task.existing
            });
        }
    });

    server.route({
        method: 'GET',
        url: '/users/:user/label-counters/:label',
        schema: {
            summary: 'Get label counters',
            description: 'Returns total and unseen counters for a custom label. With searchable=true (the default), excludes messages in Junk and Trash.',
            tags: ['Messages']
        },
        config: {
            name: 'getLabelCounters',
            allowUnknown: true,
            validationObjs: {
                requestBody: {},
                pathParams: {
                    user: userId,
                    label: labelSchema('Label to count', { wdRequired: true })
                },
                queryParams: {
                    searchable: {
                        $ref: 'wd:boolean',
                        default: true,
                        description: 'If true, exclude messages in Junk and Trash'
                    },
                    sess: sessSchema,
                    ip: sessIPSchema
                },
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'LabelCounterResponse',
                            additionalProperties: true,
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                label: { type: 'string', description: 'Label name' },
                                total: { type: 'number', description: 'Total number of messages with this label' },
                                unseen: { type: 'number', description: 'Unseen number of messages with this label' }
                            },
                            required: ['success', 'label', 'total', 'unseen']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).readOwn('labels'));
            } else {
                req.validate(roles.can(req.role).readAny('labels'));
            }

            const user = new ObjectId(values.user);
            const label = values.label;

            const userExists = await db.users.collection('users').countDocuments({ _id: user }, { limit: 1 });
            if (!userExists) {
                return reply.code(404).send({
                    error: 'This user does not exist',
                    code: 'UserNotFound'
                });
            }

            const [total, unseen] = await Promise.all([
                getLabelCounter(db, user, label, undefined, values.searchable),
                getLabelCounter(db, user, label, 'unseen', values.searchable)
            ]);

            return reply.send({
                success: true,
                label,
                total,
                unseen
            });
        }
    });

    server.route({
        method: 'GET',
        url: '/users/:user/flag-counters/:flag',
        schema: {
            summary: 'Get system flag counters',
            description:
                'Returns total and unseen counters for a system flag. With searchable=true (the default), all flags exclude messages in the Junk and Trash mailboxes. The unseen count for seen is always zero.',
            tags: ['Messages']
        },
        config: {
            name: 'getFlagCounters',
            allowUnknown: true,
            validationObjs: {
                requestBody: {},
                pathParams: {
                    user: userId,
                    flag: {
                        type: 'string',
                        enum: ['seen', 'answered', 'flagged', 'deleted', 'draft', 'unread'],
                        wdRequired: true,
                        description: 'System flag to count'
                    }
                },
                queryParams: {
                    searchable: {
                        $ref: 'wd:boolean',
                        default: true,
                        description: 'If true, exclude messages in the Junk and Trash mailboxes.'
                    },
                    sess: sessSchema,
                    ip: sessIPSchema
                },
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'FlagCounterResponse',
                            additionalProperties: true,
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                flag: { type: 'string', description: 'System flag name' },
                                total: { type: 'number', description: 'Total number of messages with this flag' },
                                unseen: { type: 'number', description: 'Unseen number of messages with this flag' }
                            },
                            required: ['success', 'flag', 'total', 'unseen']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).readOwn('messages'));
            } else {
                req.validate(roles.can(req.role).readAny('messages'));
            }

            const user = new ObjectId(values.user);

            const userExists = await db.users.collection('users').countDocuments({ _id: user }, { limit: 1 });
            if (!userExists) {
                return reply.code(404).send({
                    error: 'This user does not exist',
                    code: 'UserNotFound'
                });
            }

            const flag = values.flag;
            let total, unseen;
            if (flag === 'unread') {
                total = await getFlagCounter(db, user, flag, undefined, values.searchable);
                unseen = total;
            } else {
                [total, unseen] = await Promise.all([
                    getFlagCounter(db, user, flag, undefined, values.searchable),
                    getFlagCounter(db, user, flag, 'unseen', values.searchable)
                ]);
            }

            return reply.send({
                success: true,
                flag,
                total,
                unseen
            });
        }
    });

    server.route({
        method: 'GET',
        url: '/users/:user/flagged-counter',
        schema: {
            summary: 'Get flagged message counters',
            description:
                'Returns total and unseen counters for flagged messages. This is an alias for flag-counters/flagged. With searchable=true (the default), it excludes messages in the Junk and Trash mailboxes.',
            tags: ['Messages']
        },
        config: {
            name: 'getFlaggedCounter',
            allowUnknown: true,
            validationObjs: {
                requestBody: {},
                pathParams: {
                    user: userId
                },
                queryParams: {
                    searchable: { $ref: 'wd:boolean', default: true, description: 'If true, exclude messages in the Junk and Trash mailboxes' },
                    sess: sessSchema,
                    ip: sessIPSchema
                },
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'FlaggedCounterResponse',
                            additionalProperties: true,
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                total: { type: 'number', description: 'Total number of messages with this flag' },
                                unseen: { type: 'number', description: 'Unseen number of messages with this flag' }
                            },
                            required: ['success', 'total', 'unseen']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).readOwn('messages'));
            } else {
                req.validate(roles.can(req.role).readAny('messages'));
            }

            const user = new ObjectId(values.user);

            const userExists = await db.users.collection('users').countDocuments({ _id: user }, { limit: 1 });
            if (!userExists) {
                return reply.code(404).send({
                    error: 'This user does not exist',
                    code: 'UserNotFound'
                });
            }

            const [total, unseen] = await Promise.all([
                getFlaggedCounter(db, user, undefined, values.searchable),
                getFlaggedCounter(db, user, 'unseen', values.searchable)
            ]);

            return reply.send({
                success: true,
                total,
                unseen
            });
        }
    });

    // Expands an uid query to also cover the sibling messages of the matched threads in the same
    // mailbox. Returns false if the original query did not match anything.
    const expandMessageQueryToThreads = async (user, mailbox, messageQuery) => {
        const selectedMessages = await db.database
            .collection('messages')
            .find(
                {
                    user,
                    mailbox,
                    uid: messageQuery
                },
                {
                    projection: {
                        uid: true,
                        thread: true
                    },
                    maxTimeMS: consts.DB_MAX_TIME_MESSAGES
                }
            )
            .toArray();

        if (!selectedMessages.length) {
            return false;
        }

        const threadIds = Array.from(new Set(selectedMessages.filter(messageData => messageData.thread).map(messageData => messageData.thread.toString()))).map(
            thread => new ObjectId(thread)
        );

        const threadMessages = threadIds.length
            ? await db.database
                  .collection('messages')
                  .find(
                      {
                          user,
                          mailbox,
                          thread: { $in: threadIds }
                      },
                      {
                          projection: {
                              uid: true
                          },
                          maxTimeMS: consts.DB_MAX_TIME_MESSAGES
                      }
                  )
                  .toArray()
            : [];

        const messageUids = Array.from(new Set(selectedMessages.concat(threadMessages).map(messageData => messageData.uid))).sort((a, b) => a - b);

        // thread siblings are mostly contiguous, so let checkRangeQuery collapse the list into an
        // index range instead of enumerating every uid into a huge $in
        return tools.checkRangeQuery(messageUids);
    };

    // Expands an uid query to cover sibling messages of the matched threads in every
    // mailbox belonging to the user. The result is grouped by mailbox because UIDs are
    // only unique within a mailbox.
    const expandMessageQueryToAllMailboxes = async (user, mailbox, messageQuery) => {
        const selectedMessages = await db.database
            .collection('messages')
            .find(
                {
                    user,
                    mailbox,
                    uid: messageQuery
                },
                {
                    projection: {
                        _id: true,
                        thread: true
                    },
                    maxTimeMS: consts.DB_MAX_TIME_MESSAGES
                }
            )
            .toArray();

        if (!selectedMessages.length) {
            return false;
        }

        const threadIds = Array.from(new Set(selectedMessages.filter(messageData => messageData.thread).map(messageData => messageData.thread.toString()))).map(
            thread => new ObjectId(thread)
        );
        const selectedIdsWithoutThread = selectedMessages.filter(messageData => !messageData.thread).map(messageData => messageData._id);
        let query = { user };
        if (threadIds.length && selectedIdsWithoutThread.length) {
            query.$or = [{ thread: { $in: threadIds } }, { _id: { $in: selectedIdsWithoutThread } }];
        } else if (threadIds.length) {
            query.thread = { $in: threadIds };
        } else {
            query._id = { $in: selectedIdsWithoutThread };
        }

        const cursor = db.database.collection('messages').find(query, {
            projection: {
                mailbox: true,
                uid: true
            },
            maxTimeMS: consts.DB_MAX_TIME_MESSAGES
        });

        const byMailbox = new Map();
        try {
            let messageData;
            while ((messageData = await cursor.next())) {
                const mailboxId = messageData.mailbox.toString();
                let entry = byMailbox.get(mailboxId);
                if (!entry) {
                    entry = { mailbox: messageData.mailbox, uids: [] };
                    byMailbox.set(mailboxId, entry);
                }
                entry.uids.push(messageData.uid);
            }
        } finally {
            await cursor.close();
        }

        return Array.from(byMailbox.values()).map(entry => ({
            mailbox: entry.mailbox,
            messageQuery: tools.checkRangeQuery(entry.uids.sort((a, b) => a - b))
        }));
    };

    const putMessageHandler = async (req, reply) => {
        const values = req.params;

        const updateAllThreadMessages = values.updateThread && values.updateThreadAll;

        if (values.updateThread) {
            // metaData, expires and draft describe a single message, applying these to every sibling
            // of the thread would overwrite values that were never part of the request
            let conflicting = ['metaData', 'expires', 'draft'].filter(key => typeof values[key] !== 'undefined');
            if (conflicting.length) {
                return reply.code(400).send({
                    error: `updateThread can not be combined with the following per message values: ${conflicting.join(', ')}`,
                    code: 'InputValidationError'
                });
            }
        }

        if (updateAllThreadMessages && values.moveTo) {
            return reply.code(400).send({
                error: 'updateThreadAll can not be combined with moveTo',
                code: 'InputValidationError'
            });
        }

        if (values.metaData) {
            if (typeof values.metaData === 'object') {
                try {
                    values.metaData = JSON.stringify(values.metaData);
                } catch (err) {
                    return reply.code(400).send({
                        error: 'metaData value must be serializable to JSON',
                        code: 'InputValidationError'
                    });
                }
            } else {
                try {
                    let value = JSON.parse(values.metaData);
                    if (!value || typeof value !== 'object') {
                        throw new Error('Not an object');
                    }
                } catch (err) {
                    return reply.code(400).send({
                        error: 'metaData value must be valid JSON object string',
                        code: 'InputValidationError'
                    });
                }
            }
        }

        // permissions check
        if (req.user && req.user === values.user) {
            req.validate(roles.can(req.role).updateOwn('messages'));
        } else {
            req.validate(roles.can(req.role).updateAny('messages'));
        }

        let user = new ObjectId(values.user);
        let mailbox = new ObjectId(values.mailbox);
        let moveTo = values.moveTo ? new ObjectId(values.moveTo) : false;
        let message = values.message;

        let messageQuery = uidRangeStringToQuery(message);

        if (!messageQuery) {
            return reply.code(404).send({
                error: 'Invalid message identifier',
                code: 'MessageNotFound'
            });
        }

        let messageQueries;
        if (updateAllThreadMessages) {
            try {
                messageQueries = await expandMessageQueryToAllMailboxes(user, mailbox, messageQuery);
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }

            if (!messageQueries) {
                return reply.code(404).send({
                    error: 'No message matched query',
                    code: 'MessageNotFound'
                });
            }
        } else {
            if (values.updateThread) {
                try {
                    messageQuery = await expandMessageQueryToThreads(user, mailbox, messageQuery);
                } catch (err) {
                    return reply.code(500).send({
                        error: 'MongoDB Error: ' + err.message,
                        code: 'InternalDatabaseError'
                    });
                }

                if (!messageQuery) {
                    return reply.code(404).send({
                        error: 'No message matched query',
                        code: 'MessageNotFound'
                    });
                }
            }

            messageQueries = [{ mailbox, messageQuery }];
        }

        if (moveTo) {
            let info;

            let lockKey = ['mbwr', mailbox.toString()].join(':');

            let lock;
            let extendLockIntervalTimer = null;

            try {
                const LOCK_TTL = 2 * 60 * 1000;

                lock = await server.lock.waitAcquireLock(lockKey, LOCK_TTL, 1 * 60 * 1000);
                if (!lock.success) {
                    throw new Error('Failed to get folder write lock');
                }
                log.verbose(
                    'API',
                    'Acquired lock for moving messages user=%s mailbox=%s message=%s moveTo=%s lock=%s',
                    user.toString(),
                    mailbox.toString(),
                    message,
                    moveTo,
                    lock.id
                );
                extendLockIntervalTimer = setInterval(
                    async () => {
                        try {
                            let info = await server.lock.extendLock(lock, LOCK_TTL);
                            log.verbose('API', `Lock extended lock=${info.id} result=${info.success ? 'yes' : 'no'}`);
                        } catch (err) {
                            log.verbose('API', 'Failed to extend lock lock=%s error=%s', lock?.id, err.message);
                        }
                    },
                    Math.round(LOCK_TTL * 0.8)
                );
            } catch (err) {
                return reply.code(500).send({
                    error: err.message,
                    code: err.code || 'LockFail'
                });
            }

            try {
                const data = await messageHandler.moveAsync({
                    user,
                    source: { user, mailbox },
                    destination: { user, mailbox: moveTo },
                    updates: values,
                    messageQuery
                });
                info = data.info;
            } catch (err) {
                return reply.code(err.responseCode || 500).send({
                    error: err.message,
                    code: err.code
                });
            } finally {
                clearInterval(extendLockIntervalTimer);
                await server.lock.releaseLock(lock);
            }

            if (!info || !info.destinationUid || !info.destinationUid.length) {
                return reply.code(404).send({
                    error: 'Could not move message, check if message exists',
                    code: 'MessageNotFound'
                });
            }

            return reply.send({
                success: true,
                mailbox: moveTo,
                id: info && info.sourceUid && info.sourceUid.map((uid, i) => [uid, info.destinationUid && info.destinationUid[i]])
            });
        }

        let updated = 0;
        try {
            for (const entry of messageQueries) {
                updated += await messageHandler.updateAsync(user, entry.mailbox, entry.messageQuery, values);
            }
        } catch (err) {
            return reply.code(err.responseCode || 500).send({
                error: err.message,
                code: err.code
            });
        }

        if (!updated) {
            return reply.code(404).send({
                error: 'No message matched query',
                code: 'MessageNotFound'
            });
        }

        return reply.send({
            success: true,
            updated
        });
    };

    server.route({
        method: 'GET',
        url: '/users/:user/mailboxes/:mailbox/messages',
        schema: {
            summary: 'List messages in a mailbox',
            description: 'Lists all messages in a mailbox',
            tags: ['Messages']
        },
        config: {
            name: 'getMessages',
            allowUnknown: true,
            validationObjs: {
                requestBody: {},
                pathParams: {
                    user: userId,
                    mailbox: mailboxId
                },
                queryParams: {
                    unseen: {
                        $ref: 'wd:boolean',
                        description: 'If true, then returns only unseen messages. If false, then returs only seen messages. Leave blank to return all messages'
                    },
                    metaData: { $ref: 'wd:boolean', default: false, description: 'If true, then includes metaData in the response' },
                    threadCounters: {
                        $ref: 'wd:boolean',
                        default: false,
                        description: 'If true, then includes threadMessageCount in the response. Counters come with some overhead'
                    },
                    includeHasDrafts: {
                        $ref: 'wd:boolean',
                        default: false,
                        description: 'If true, then calculates and includes hasDrafts in the response. This comes with some overhead'
                    },
                    collapseThreads: {
                        $ref: 'wd:boolean',
                        default: false,
                        description: 'If true, then returns only the newest or oldest message from each thread, depending on the order argument'
                    },
                    limit: { $ref: 'wd:pageLimit', wdEmpty: true },
                    // Joi.any().allow('asc', 'desc'): any value passes, non-'asc' sorts descending
                    order: { default: 'desc', wdEmpty: true, description: 'Ordering of the records by insert date' },
                    next: nextPageCursorSchema,
                    previous: previousPageCursorSchema,
                    sess: sessSchema,
                    ip: sessIPSchema,
                    includeHeaders: {
                        $ref: 'wd:boolean',
                        default: false,
                        description:
                            'If true, then includes all message headers in the response. If false, then includes only From, Sender, To, Cc, Bcc, Content-Type and References headers'
                    }
                },
                response: {
                    200: {
                        description: 'Success',
                        model: messageListingResponse('GetMessagesResponse')
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).readOwn('messages'));
            } else {
                req.validate(roles.can(req.role).readAny('messages'));
            }

            let user = new ObjectId(values.user);
            let mailbox = new ObjectId(values.mailbox);
            let limit = values.limit;
            let threadCounters = values.threadCounters;
            let includeHasDrafts = values.includeHasDrafts;
            let collapseThreads = values.collapseThreads;
            let pageNext = values.next;
            let pagePrevious = values.previous;
            let sortAscending = values.order === 'asc';
            const filterUnseen = values.unseen;

            const includeHeaders = values.includeHeaders;

            let mailboxData;
            try {
                mailboxData = await db.database.collection('mailboxes').findOne(
                    {
                        _id: mailbox,
                        user
                    },
                    {
                        projection: {
                            path: true,
                            specialUse: true,
                            uidNext: true
                        }
                    }
                );
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }

            if (!mailboxData) {
                return reply.code(404).send({
                    error: 'This mailbox does not exist',
                    code: 'NoSuchMailbox'
                });
            }

            let filter = {
                mailbox
            };

            if (typeof filterUnseen === 'boolean') {
                filter.unseen = filterUnseen;
            }

            let total = collapseThreads ? undefined : await getFilteredMessageCount(filter);
            let projection = getMessageListingProjection(values.metaData, includeHeaders);

            let opts = {
                limit,
                query: filter,
                fields: projection,
                findOptions: { maxTimeMS: consts.DB_MAX_TIME_MESSAGES },
                paginatedField: 'idate',
                sortAscending
            };

            if (pageNext) {
                opts.next = pageNext;
            }
            if (pagePrevious) {
                opts.previous = pagePrevious;
            }

            let listingWrapper;
            try {
                listingWrapper = collapseThreads
                    ? await getCollapsedListing(filter, {
                          limit,
                          projection,
                          paginatedField: 'idate',
                          sortAscending,
                          next: pageNext,
                          previous: pagePrevious,
                          maxTimeMS: consts.DB_MAX_TIME_MESSAGES,
                          includeTotal: true
                      })
                    : await mongopagingFindWrapper(db.database.collection('messages'), opts);
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }

            if (collapseThreads) {
                total = listingWrapper.total;
            }

            if (threadCounters || includeHasDrafts || collapseThreads) {
                listingWrapper.listing.results = await addThreadCountersToMessageList(user, listingWrapper.listing.results, {
                    includeThreadMessageCount: threadCounters,
                    includeThreadUnseen: collapseThreads,
                    includeThreadFlagged: collapseThreads,
                    includeHasDrafts,
                    matchDraftReferences: !collapseThreads
                });
            }

            await applyBimiToListing(listingWrapper.listing.results);
            await attachLabelNames(db.database, user, listingWrapper.listing.results);

            let response = {
                success: true,
                total,
                page: listingWrapper.page,
                previousCursor: listingWrapper.previousCursor,
                nextCursor: listingWrapper.nextCursor,
                specialUse: mailboxData.specialUse,
                results: (listingWrapper.listing.results || []).map(entry => formatMessageListing(entry, includeHeaders))
            };

            return reply.send(response);
        }
    });

    const searchSchema = {
        q: { type: 'string', maxLength: 1024, minLength: 1, wdTrim: true, wdEmpty: true, description: 'Additional query string' },

        mailbox: {
            type: 'string',
            pattern: '^[0-9a-fA-F]{24}$',
            minLength: 24,
            maxLength: 24,
            wdEmpty: true,
            description: 'ID of the Mailbox'
        },
        id: {
            type: 'string',
            pattern: '^\\d+(,\\d+)*$|^\\d+:(\\d+|\\*)$',
            wdTrim: true,
            wdEmpty: true,
            description:
                'Message ID values, only applies when used in combination with `mailbox`. Either comma separated numbers (1,2,3) or colon separated range (3:15), or a range from UID to end (3:*)'
        },
        thread: {
            type: 'string',
            pattern: '^[0-9a-fA-F]{24}$',
            minLength: 24,
            maxLength: 24,
            wdEmpty: true,
            description: 'Thread ID'
        },

        or: {
            type: 'object',
            additionalProperties: false,
            description: 'At least onOne of the included terms must match',
            properties: {
                query: {
                    type: 'string',
                    maxLength: 255,
                    minLength: 1,
                    wdTrim: true,
                    wdEmpty: true,
                    description: 'Search string, uses MongoDB fulltext index. Covers data from message body and also common headers like from, to, subject etc.'
                },
                from: shortTextQuery('Partial match for the From: header line'),
                to: shortTextQuery('Partial match for the To: and Cc: header lines'),
                subject: shortTextQuery('Partial match for the Subject: header line')
            }
        },

        query: {
            type: 'string',
            maxLength: 255,
            minLength: 1,
            wdTrim: true,
            wdEmpty: true,
            description: 'Search string, uses MongoDB fulltext index. Covers data from message body and also common headers like from, to, subject etc.'
        },
        datestart: { wdType: 'date', wdInstanceof: 'Date', wdEmpty: true, description: 'Datestring for the earliest message storing time' },
        dateend: { wdType: 'date', wdInstanceof: 'Date', wdEmpty: true, description: 'Datestring for the latest message storing time' },
        from: shortTextQuery('Partial match for the From: header line'),
        to: shortTextQuery('Partial match for the To: and Cc: header lines'),
        subject: shortTextQuery('Partial match for the Subject: header line'),
        minSize: { type: 'number', wdType: 'number', wdEmpty: true, description: 'Minimal message size in bytes' },
        maxSize: { type: 'number', wdType: 'number', wdEmpty: true, description: 'Maximal message size in bytes' },
        attachments: { $ref: 'wd:boolean', description: 'If true, then matches only messages with attachments' },
        flagged: { $ref: 'wd:boolean', description: 'If true, then matches only messages with \\Flagged flags' },
        unseen: { $ref: 'wd:boolean', description: 'If true, then matches only messages without \\Seen flags. Takes precedence over the seen flag' },
        seen: { $ref: 'wd:boolean', description: 'If true, then matches only messages with \\Seen flags' },
        label: labelSchema(
            'If set, then matches only messages that have this custom label set. Accepts either the label ID (a 24 character hex string) or the label name, which is matched exactly, including whitespace',
            {
                wdEmpty: true
            }
        ),
        useAndSearch: { $ref: 'wd:boolean', default: false, description: 'If true, then fulltext search terms are combined with AND semantics' },
        includeHeaders: {
            $ref: 'wd:boolean',
            default: false,
            description:
                'If true, then includes all message headers in the response. If false, then includes only From, Sender, To, Cc, Bcc, Content-Type and References headers'
        },
        metaData: { $ref: 'wd:boolean', default: false, description: 'If true, then includes metaData in the response' },
        searchable: { $ref: 'wd:boolean', description: 'If true, then matches messages not in Junk or Trash' },
        sess: sessSchema,
        ip: sessIPSchema
    };

    server.route({
        method: 'GET',
        url: '/users/:user/search',
        schema: {
            summary: 'Search messages',
            description: 'Searches for messages that match the query, across all mailboxes or in one mailbox.',
            tags: ['Messages']
        },
        config: {
            name: 'searchMessages',
            allowUnknown: true,
            validationObjs: {
                queryParams: {
                    ...searchSchema,
                    ...{
                        threadCounters: {
                            $ref: 'wd:boolean',
                            default: false,
                            description: 'If true, then includes threadMessageCount in the response. Counters come with some overhead'
                        },
                        includeHasDrafts: {
                            $ref: 'wd:boolean',
                            default: false,
                            description: 'If true, then calculates and includes hasDrafts in the response. This comes with some overhead'
                        },
                        includeTotal: {
                            $ref: 'wd:boolean',
                            default: true,
                            description: 'If false, skips calculating the total number of matching messages or threads and omits total from the response'
                        },
                        collapseThreads: {
                            $ref: 'wd:boolean',
                            default: false,
                            description: 'If true, then returns only the newest or oldest matching message from each thread, depending on the order argument'
                        },
                        limit: { $ref: 'wd:pageLimit' },
                        // Joi.any().allow('asc', 'desc'): any value passes
                        order: {
                            wdEmpty: true,
                            description: 'Ordering of the records by insert date. If no order is supplied, results are sorted by heir mongoDB ObjectId.'
                        },
                        next: nextPageCursorSchema,
                        previous: previousPageCursorSchema
                    }
                },
                pathParams: { user: userId },
                requestBody: {},
                response: {
                    200: {
                        description: 'Success',
                        model: searchMessagesResponse
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).readOwn('messages'));
            } else {
                req.validate(roles.can(req.role).readAny('messages'));
            }

            let user = new ObjectId(values.user);
            let threadCounters = values.threadCounters;
            let includeHasDrafts = values.includeHasDrafts;
            let collapseThreads = values.collapseThreads;
            const includeTotal = values.includeTotal !== false;
            let limit = values.limit;
            let pageNext = values.next;
            let pagePrevious = values.previous;
            let order = values.order;

            const includeHeaders = values.includeHeaders;

            let filter;
            let query;

            if (values.q) {
                let hasESFeatureFlag = await db.redis.sismember(`feature:indexing`, user.toString());
                if (hasESFeatureFlag) {
                    // search from ElasticSearch
                    /*
                    // TODO: paging and cursors for ElasticSearch results

                    let searchQuery = await getElasticSearchQuery(db, user, values.q);

                    const esclient = getClient();

                    const searchOpts = {
                        index: config.elasticsearch.index,
                        body: { query: searchQuery, sort: { uid: 'desc' } }
                    };

                    let searchResult = await esclient.search(searchOpts);
                    const searchHits = searchResult && searchResult.body && searchResult.body.hits;

                    console.log('ES RESULTS');
                    console.log(util.inspect(searchResult, false, 22, true));
                    */
                }

                filter = await getMongoDBQuery(db, user, values.q, { useAndSearch: values.useAndSearch, searchable: values.searchable });
                query = values.q;
            } else {
                let prepared = await prepareSearchFilter(db, user, values);
                filter = prepared.filter;
                query = prepared.query;
            }

            const explicitMailboxScope = hasExplicitMailboxScope(filter);
            const searchMaxTimeMS = collapseThreads || explicitMailboxScope ? consts.DB_MAX_TIME_MESSAGES : consts.DB_MAX_TIME_MESSAGES_SEARCH;

            const totalPromise =
                collapseThreads || !includeTotal
                    ? false
                    : getFilteredMessageCount(filter).then(
                          total => ({ total }),
                          error => ({ error })
                      );
            log.verbose('API', 'Searching %s', JSON.stringify(filter));

            const paginatedField = order !== undefined ? 'idate' : '_id';
            const sortAscending = order === 'asc' ? true : undefined;
            const projection = getMessageListingProjection(values.metaData, includeHeaders);

            let opts = {
                limit,
                // The retry removes the mailbox constraint, so keep its filter separate
                // from the concurrently running count query.
                query: { ...filter },
                fields: projection,
                findOptions: { maxTimeMS: consts.DB_MAX_TIME_MESSAGES_SEARCH },
                paginatedField,
                sortAscending
            };

            if (pageNext) {
                opts.next = pageNext;
            }
            if (pagePrevious) {
                opts.previous = pagePrevious;
            }

            const getSearchListing = maxTimeMS => {
                opts.findOptions.maxTimeMS = maxTimeMS;

                if (!collapseThreads) {
                    return mongopagingFindWrapper(db.database.collection('messages'), opts);
                }

                return getCollapsedListing(opts.query, {
                    limit,
                    projection: opts.fields,
                    paginatedField,
                    sortAscending,
                    next: pageNext,
                    previous: pagePrevious,
                    maxTimeMS,
                    includeTotal
                });
            };

            let listingWrapper;
            try {
                const start = Date.now();
                listingWrapper = await getSearchListing(searchMaxTimeMS);
                const elapsed = Date.now() - start;

                server.loggelf({
                    short_message: `[MESSAGES] Search listing`,
                    _mail_action: 'messages_search',
                    _user: user.toString(),
                    _sess: values.sess,
                    _ip: values.ip,
                    _query_time: elapsed
                });
            } catch (err) {
                if (!collapseThreads && !explicitMailboxScope && err.code === 50 && err.codeName === 'MaxTimeMSExpired') {
                    try {
                        opts.findOptions.maxTimeMS = consts.DB_MAX_TIME_MESSAGES;
                        delete opts.query.mailbox; // query all mailboxes

                        if (pageNext) opts.next = pageNext;
                        if (pagePrevious) opts.previous = pagePrevious;

                        const start = Date.now();
                        listingWrapper = await getSearchListing(consts.DB_MAX_TIME_MESSAGES);
                        const elapsed = Date.now() - start;

                        server.loggelf({
                            short_message: `[MESSAGES] Search listing retry`,
                            _mail_action: 'messages_search',
                            _is_retry: true,
                            _user: user.toString(),
                            _sess: values.sess,
                            _ip: values.ip,
                            _query_time: elapsed
                        });
                    } catch (error) {
                        return reply.code(500).send({
                            error: 'MongoDB Error: ' + error.message,
                            code: 'InternalDatabaseError'
                        });
                    }
                } else {
                    return reply.code(500).send({
                        error: 'MongoDB Error: ' + err.message,
                        code: 'InternalDatabaseError'
                    });
                }
            }

            let total;
            if (collapseThreads) {
                total = listingWrapper.total;
            } else if (includeTotal) {
                const totalResult = await totalPromise;
                if (totalResult.error) {
                    throw totalResult.error;
                }
                total = totalResult.total;
            }

            if (threadCounters || includeHasDrafts || collapseThreads) {
                listingWrapper.listing.results = await addThreadCountersToMessageList(user, listingWrapper.listing.results, {
                    includeThreadMessageCount: threadCounters,
                    includeThreadUnseen: collapseThreads,
                    includeThreadFlagged: collapseThreads,
                    includeHasDrafts,
                    matchDraftReferences: !collapseThreads
                });
            }

            await applyBimiToListing(listingWrapper.listing.results);
            await attachLabelNames(db.database, user, listingWrapper.listing.results);

            let response = {
                success: true,
                query,
                ...(includeTotal ? { total } : {}),
                page: listingWrapper.page,
                previousCursor: listingWrapper.previousCursor,
                nextCursor: listingWrapper.nextCursor,
                results: (listingWrapper.listing.results || []).map(entry => formatMessageListing(entry, includeHeaders))
            };

            return reply.send(response);
        }
    });

    server.route({
        method: 'POST',
        url: '/users/:user/search',
        schema: {
            summary: 'Search and update messages',
            description: 'Applies an action to all matching messages. The request returns immediately, the changes are made in a background task.',
            tags: ['Messages']
        },
        config: {
            name: 'searchApplyMessages',
            allowUnknown: true,
            validationObjs: {
                requestBody: {
                    ...searchSchema,
                    ...{
                        // actions to take on matching messages; when delete is
                        // true then no other action field can be set
                        action: {
                            type: 'object',
                            additionalProperties: false,
                            wdRequired: true,
                            description: 'Define actions to take with matching messages',
                            properties: {
                                moveTo: objectIdSchema('ID of the target Mailbox if you want to move messages'),
                                seen: { $ref: 'wd:boolean', description: 'State of the \\Seen flag' },
                                flagged: { $ref: 'wd:boolean', description: 'State of the \\Flagged flag' },
                                delete: { $ref: 'wd:boolean', default: false, description: 'If true then delete all found messages' },
                                labels: labelsSchema('Custom labels to set on matched messages. Replaces all existing custom labels.'),
                                addLabels: labelsSchema('Custom labels to add to matched messages without affecting existing labels.'),
                                removeLabels: labelsSchema('Custom labels to remove from matched messages without affecting other labels.')
                            },
                            allOf: [
                                // Joi .oxor('labels', 'addLabels').oxor('labels', 'removeLabels')
                                { not: { required: ['labels', 'addLabels'] } },
                                { not: { required: ['labels', 'removeLabels'] } },
                                {
                                    // the Joi custom validator rejected ANY other key
                                    // (known or unknown) next to delete: true
                                    if: { properties: { delete: { const: true } }, required: ['delete'] },
                                    then: { maxProperties: 1 }
                                }
                            ]
                        }
                    }
                },
                queryParams: {},
                pathParams: {
                    user: userId
                },
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'SearchApplyMessagesResponse',
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                scheduled: { type: 'string', description: 'ID of the scheduled operation' },
                                existing: { type: 'boolean', description: 'Indicates if the scheduled operation already exists' }
                            },
                            required: ['success', 'scheduled', 'existing']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(values.action && values.action.delete ? roles.can(req.role).deleteOwn('messages') : roles.can(req.role).updateOwn('messages'));
            } else {
                req.validate(values.action && values.action.delete ? roles.can(req.role).deleteAny('messages') : roles.can(req.role).updateAny('messages'));
            }

            let user = new ObjectId(values.user);

            let r;
            try {
                r = await taskHandler.ensure(
                    'search-apply',
                    {
                        user,
                        // always force new task
                        time: Date.now()
                    },
                    values
                );
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }

            return reply.send({
                success: true,
                existing: r.existing,
                scheduled: r.task
            });
        }
    });

    server.route({
        method: 'GET',
        url: '/users/:user/mailboxes/:mailbox/messages/:message',
        schema: {
            summary: 'Get message details',
            description: 'Returns the parsed contents of a message: headers, text and HTML content, attachments and flags.',
            tags: ['Messages']
        },
        config: {
            name: 'getMessage',
            validationObjs: {
                queryParams: {
                    replaceCidLinks: { $ref: 'wd:boolean', default: false, description: 'If true then replaces cid links' },
                    markAsSeen: { $ref: 'wd:boolean', default: false, description: 'If true then marks message as seen' },
                    sess: sessSchema,
                    ip: sessIPSchema
                },
                pathParams: {
                    user: userId,
                    mailbox: mailboxId,
                    message: messageId
                },
                requestBody: {},
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'GetMessageResponse',
                            additionalProperties: true,
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                id: { type: 'number', description: 'Message ID' },
                                mailbox: { type: 'string', description: 'ID of the Mailbox' },
                                user: { type: 'string', description: 'ID of the User' },
                                envelope: MsgEnvelope,
                                thread: { type: 'string', description: 'ID of the Thread' },
                                from: { ...AddressResponse, description: 'Address from the From: header' },
                                replyTo: { type: 'array', items: AddressResponse, description: 'Addresses for the Reply-To: header' },
                                to: { type: 'array', items: AddressResponse, description: 'Addresses for the To: header' },
                                cc: { type: 'array', items: AddressResponse, description: 'Addresses for the Cc: header' },
                                bcc: { type: 'array', items: AddressResponse, description: 'Addresses for the Bcc: header' },
                                subject: { type: 'string', description: 'Message subject' },
                                messageId: { type: 'string', description: 'Message-ID header' },
                                date: { description: 'Date string from header' },
                                idate: { description: 'Date string of receive time' },
                                list: {
                                    type: 'object',
                                    title: 'List',
                                    additionalProperties: true,
                                    description: 'If set then this message is from a mailing list',
                                    properties: {
                                        id: {
                                            type: 'object',
                                            additionalProperties: true,
                                            description: 'Parsed List-ID entry',
                                            properties: {
                                                name: { type: 'string', description: 'List-ID display name' },
                                                address: { type: 'string', description: 'List-ID value' }
                                            }
                                        },
                                        unsubscribe: {
                                            type: 'array',
                                            description: 'Parsed List-Unsubscribe entries',
                                            items: {
                                                type: 'object',
                                                additionalProperties: true,
                                                properties: {
                                                    name: { type: 'string', description: 'List-Unsubscribe display name' },
                                                    address: { type: 'string', description: 'List-Unsubscribe value' }
                                                }
                                            }
                                        }
                                    }
                                },
                                size: { type: 'number', description: 'Message size' },
                                expires: { description: 'Datestring, if set then indicates the time after this message is automatically deleted' },
                                seen: { type: 'boolean', description: 'Does this message have a Seen flag' },
                                deleted: { type: 'boolean', description: 'Does this message have a Deleted flag' },
                                flagged: { type: 'boolean', description: 'Does this message have a Flagged flag' },
                                draft: { type: 'boolean', description: 'Does this message have a Draft flag' },
                                html: {
                                    type: 'array',
                                    items: { type: 'string' },
                                    description:
                                        'An array of HTML string. Every array element is from a separate mime node, usually you would just join these to a single string'
                                },
                                text: { type: 'string', description: 'Plaintext content of the message' },
                                attachments: { type: 'array', items: attachmentListItemResponse, description: 'Attachments for the message' },
                                verificationResults: MsgVerificationResults,
                                bimi: bimiResponse,
                                contentType: contentTypeResponse,
                                metaData: { description: 'Custom metadata object set for this message' },
                                labels: { type: 'array', items: { type: 'string' }, description: 'Custom labels set on this message' },
                                references: { type: 'array', items: { type: 'string' }, description: 'References' },
                                files: {
                                    type: 'array',
                                    description:
                                        'List of files added to this message as attachments. Applies to Drafts, normal messages do not have this property. Needed to prevent uploading the same attachment every time a draft is updated',
                                    items: {
                                        type: 'object',
                                        title: 'StoredFile',
                                        additionalProperties: true,
                                        properties: {
                                            id: { type: 'string', description: 'Storage file ID' },
                                            filename: { type: 'string', description: 'Filename of the stored file' },
                                            contentType: { type: 'string', description: 'MIME type of the stored file' },
                                            size: { type: 'number', description: 'Stored file size in bytes' },
                                            cid: { type: 'string', description: 'Content-ID of the stored file' }
                                        }
                                    }
                                },
                                outbound: {
                                    type: 'array',
                                    description: 'Outbound queue entries',
                                    items: {
                                        type: 'object',
                                        title: 'OutboundQueue',
                                        additionalProperties: true,
                                        properties: {
                                            queueId: { type: 'string', description: 'Outbound queue ID' },
                                            entries: {
                                                type: 'array',
                                                description: 'Queue entries for the outbound message',
                                                items: {
                                                    type: 'object',
                                                    title: 'OutboundQueueEntry',
                                                    additionalProperties: true,
                                                    properties: {
                                                        seq: { description: 'Queue entry sequence' },
                                                        recipient: { type: 'string', description: 'Recipient address' },
                                                        sendingZone: { type: 'string', description: 'Sending zone identifier' },
                                                        queued: { description: 'Queue entry time' }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                },
                                forwardTargets: {
                                    type: 'array',
                                    description: 'Forward targets',
                                    items: {
                                        type: 'object',
                                        title: 'ForwardTarget',
                                        additionalProperties: true,
                                        properties: {
                                            type: { type: 'string', description: 'Forward target type' },
                                            value: { type: 'string', description: 'Forward target value' }
                                        }
                                    }
                                },
                                reference: { type: 'object', additionalProperties: true, description: 'Referenced message info' },
                                answered: { type: 'boolean', description: 'Answered flag value' },
                                forwarded: { type: 'boolean', description: '$Forwarded flag value' },
                                encrypted: { type: 'boolean', description: 'True if message is encrypted' }
                            },
                            required: ['success']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).readOwn('messages'));
            } else {
                req.validate(roles.can(req.role).readAny('messages'));
            }

            // Marking a message as seen writes to the message, the journal and the notification
            // stream, so it needs a write grant of its own. Reading the flag off the request
            // alone would let a credential that holds nothing but a read grant change message
            // state through a GET.
            if (values.markAsSeen) {
                if (req.user && req.user === values.user) {
                    req.validate(roles.can(req.role).updateOwn('messages'));
                } else {
                    req.validate(roles.can(req.role).updateAny('messages'));
                }
            }

            let user = new ObjectId(values.user);
            let mailbox = new ObjectId(values.mailbox);
            let message = values.message;
            let replaceCidLinks = values.replaceCidLinks;

            let messageData;
            try {
                messageData = await db.database.collection('messages').findOne(
                    {
                        mailbox,
                        uid: message
                    },
                    {
                        projection: {
                            _id: true,
                            user: true,
                            thread: true,
                            hdate: true,
                            idate: true,
                            'mimeTree.parsedHeader': true,
                            'mimeTree.attachmentMap': true,
                            subject: true,
                            msgid: true,
                            exp: true,
                            rdate: true,
                            ha: true,
                            size: true,
                            unseen: true,
                            undeleted: true,
                            flagged: true,
                            draft: true,
                            flags: true,
                            labels: true,
                            attachments: true,
                            html: true,
                            text: true,
                            textFooter: true,
                            forwardTargets: true,
                            meta: true,
                            verificationResults: true,
                            outbound: true
                        }
                    }
                );
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }
            if (!messageData || messageData.user.toString() !== user.toString()) {
                return reply.code(404).send({
                    error: 'This message does not exist',
                    code: 'MessageNotFound'
                });
            }

            await attachLabelNames(db.database, user, [messageData]);

            let parsedHeader = (messageData.mimeTree && messageData.mimeTree.parsedHeader) || {};

            let envelope = {
                from: (messageData.meta && messageData.meta.from) || '',
                rcpt: []
                    .concat((messageData.meta && messageData.meta.to) || [])
                    .map(rcpt => rcpt && rcpt.trim())
                    .filter(rcpt => rcpt)
                    .map(rcpt => ({
                        value: rcpt,
                        formatted: tools.normalizeAddress(rcpt, false, { removeLabel: true, removeDots: true })
                    }))
            };

            let from = parsedHeader.from ||
                parsedHeader.sender || [
                    {
                        name: '',
                        address: (messageData.meta && messageData.meta.from) || ''
                    }
                ];
            tools.decodeAddresses(from);

            let replyTo = parsedHeader['reply-to'];
            if (replyTo) {
                tools.decodeAddresses(replyTo);
            }

            let to = parsedHeader.to;
            if (to) {
                tools.decodeAddresses(to);
            }

            let cc = parsedHeader.cc;
            if (cc) {
                tools.decodeAddresses(cc);
            }

            let bcc = parsedHeader.bcc;
            if (bcc) {
                tools.decodeAddresses(bcc);
            }

            let list;
            if (parsedHeader['list-id'] || parsedHeader['list-unsubscribe']) {
                let listId = parseListId(parsedHeader['list-id']) || undefined;

                let listUnsubscribe = parsedHeader['list-unsubscribe'];
                if (listUnsubscribe) {
                    listUnsubscribe = parseListUnsubscribe(listUnsubscribe);
                }

                list = {
                    id: listId,
                    unsubscribe: listUnsubscribe
                };
            }

            let expires;
            if (messageData.exp) {
                expires = new Date(messageData.rdate).toISOString();
            }

            messageData.text = (messageData.text || '') + (messageData.textFooter || '');

            if (replaceCidLinks) {
                // replace attachment links with the expanded getMessageAttachment
                // route URL (restify-era code called server.router.render('attachment', ...)
                // which returned null because the route is named getMessageAttachment,
                // so the links were replaced with the string "null")
                messageData.html = (messageData.html || []).map(html =>
                    html.replace(/attachment:([a-f0-9]+)\/(ATT\d+)/g, (str, mid, aid) => attachmentUrl(user, mailbox, message, aid))
                );

                messageData.text = messageData.text.replace(/attachment:([a-f0-9]+)\/(ATT\d+)/g, (str, mid, aid) => attachmentUrl(user, mailbox, message, aid));
            }

            if (values.markAsSeen && messageData.unseen) {
                // we need to mark this message as seen
                await messageHandler.updateAsync(user, mailbox, message, { seen: true });
                messageData.unseen = false;
            }

            let response = {
                success: true,
                id: message,
                mailbox,
                thread: messageData.thread,
                user,
                envelope,
                from: from[0],
                replyTo,
                to,
                cc,
                bcc,
                subject: messageData.subject,
                messageId: messageData.msgid,
                date: messageData.hdate ? messageData.hdate.toISOString() : null,
                idate: messageData.idate ? messageData.idate.toISOString() : null,
                list,
                expires,
                size: messageData.size,
                seen: !messageData.unseen,
                deleted: !messageData.undeleted,
                flagged: messageData.flagged,
                draft: messageData.draft,
                answered: messageData.flags.includes('\\Answered') && !messageData.flags.includes('$Forwarded'),
                forwarded: messageData.flags.includes('$Forwarded'),
                labels: messageData.labelNames || [],
                html: messageData.html,
                text: messageData.text,
                forwardTargets: messageData.forwardTargets,
                attachments: (messageData.attachments || []).map(attachmentData => {
                    let hash = messageData.mimeTree && messageData.mimeTree.attachmentMap && messageData.mimeTree.attachmentMap[attachmentData.id];
                    if (!hash) {
                        return attachmentData;
                    }
                    return Object.assign({ hash: hash.toString('hex') }, attachmentData);
                }),
                references: (parsedHeader.references || '')
                    .toString()
                    .split(/\s+/)
                    .filter(ref => ref),
                metaData: tools.formatMetaData(messageData.meta.custom)
            };

            if (messageData.meta.files && messageData.meta.files.length) {
                response.files = messageData.meta.files;
            }

            if (messageData.verificationResults) {
                if (messageData.verificationResults.bimi) {
                    try {
                        let bimiData = await db.database.collection('bimi').findOne({ _id: messageData.verificationResults.bimi });
                        if (bimiData?.content && !bimiData?.error) {
                            response.bimi = {
                                certified: bimiData.type === 'authority',
                                url: bimiData.url,
                                image: `data:image/svg+xml;base64,${bimiData.content.toString('base64')}`,
                                type: bimiData.type === 'authority' ? bimiData.vmc?.type || 'VMC' : undefined
                            };
                        }
                    } catch (err) {
                        log.error('BIMI', 'message=%s error=%s', messageData._id, err.message);
                    }

                    delete messageData.verificationResults.bimi;
                }

                response.verificationResults = messageData.verificationResults;
            }

            if (messageData.meta.reference) {
                response.reference = messageData.meta.reference;
            }

            let parsedContentType = parsedHeader['content-type'];
            if (parsedContentType) {
                response.contentType = {
                    value: parsedContentType.value
                };
                if (parsedContentType.hasParams) {
                    response.contentType.params = parsedContentType.params;
                }

                if (isEncryptedContentType(parsedContentType)) {
                    response.encrypted = true;
                }
            }

            if (messageData.outbound) {
                let queued = [];
                for (let queueId of messageData.outbound) {
                    let queueEntries = await db.senderDb.collection(config.sender.collection).find({ id: queueId }).toArray();
                    if (queueEntries && queueEntries.length) {
                        queued.push({
                            queueId,
                            entries: queueEntries.map(entry => ({
                                seq: entry.seq,
                                recipient: entry.recipient,
                                sendingZone: entry.sendingZone,
                                queued: entry.queued
                            }))
                        });
                    }
                }
                if (queued.length) {
                    response.outbound = queued;
                }
            }

            return reply.send(response);
        }
    });

    server.route({
        method: 'GET',
        url: '/users/:user/mailboxes/:mailbox/messages/:message/message.eml',
        schema: {
            summary: 'Get message source',
            description: 'Returns the full RFC822 formatted source of the stored message',
            tags: ['Messages']
        },
        config: {
            name: 'getMessageSource',
            // the restify-era handler never called res.charSet()
            charset: false,
            validationObjs: {
                pathParams: {
                    user: userId,
                    mailbox: mailboxId,
                    message: messageId
                },
                queryParams: {
                    sess: sessSchema,
                    ip: sessIPSchema
                },
                requestBody: {},
                response: {
                    200: {
                        description: 'Success',
                        content: { 'message/rfc822': { schema: { type: 'string', format: 'binary', description: 'RFC822 message source' } } }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).readOwn('messages'));
            } else {
                req.validate(roles.can(req.role).readAny('messages'));
            }

            let user = new ObjectId(values.user);
            let mailbox = new ObjectId(values.mailbox);
            let message = values.message;

            let messageData;
            try {
                messageData = await db.database.collection('messages').findOne(
                    {
                        mailbox,
                        uid: message
                    },
                    {
                        projection: {
                            _id: true,
                            user: true,
                            mimeTree: true
                        }
                    }
                );
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }
            if (!messageData || messageData.user.toString() !== user.toString()) {
                return reply.code(404).send({
                    error: 'This message does not exist',
                    code: 'MessageNotFound'
                });
            }

            let response = messageHandler.indexer.rebuild(messageData.mimeTree);
            if (!response || response.type !== 'stream' || !response.value) {
                return reply.code(404).send({
                    error: 'This message does not exist',
                    code: 'MessageNotFound'
                });
            }

            reply.header('Content-Type', 'message/rfc822');
            // the rebuilt size is known exactly, so a client can tell a cut off download from a complete one
            reply.header('Content-Length', response.expectedLength);

            // fastify destroys the response when the stream fails, so the client sees a broken
            // transfer instead of a short message, and releases the stream when the client goes away
            response.value.on('error', err => {
                log.error('API', 'message=%s error=%s', messageData._id, err.message);
            });

            return reply.send(response.value);
        }
    });

    server.route({
        method: 'GET',
        url: '/users/:user/mailboxes/:mailbox/messages/:message/attachments/:attachment',
        schema: {
            summary: 'Download an attachment',
            description: 'Returns attachment file contents in binary form',
            tags: ['Messages']
        },
        config: {
            name: 'getMessageAttachment',
            // the restify-era handler never called res.charSet()
            charset: false,
            validationObjs: {
                queryParams: {
                    sendAsString: {
                        $ref: 'wd:boolean',
                        default: false,
                        description: 'If true then sends the original attachment back in string format with correct encoding.'
                    }
                },
                pathParams: {
                    user: userId,
                    mailbox: mailboxId,
                    message: messageId,
                    attachment: {
                        type: 'string',
                        pattern: '^ATT\\d+$',
                        wdUppercase: true,
                        wdRequired: true,
                        description: 'ID of the Attachment'
                    }
                },
                requestBody: {},
                response: {
                    200: {
                        description: 'Success',
                        content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary', description: 'Attachment contents' } } }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).readOwn('attachments'));
            } else {
                req.validate(roles.can(req.role).readAny('attachments'));
            }

            let user = new ObjectId(values.user);
            let mailbox = new ObjectId(values.mailbox);
            let message = values.message;
            let attachment = values.attachment;

            let messageData;
            try {
                messageData = await db.database.collection('messages').findOne(
                    {
                        mailbox,
                        uid: message,
                        user
                    },
                    {
                        projection: {
                            _id: true,
                            user: true,
                            attachments: true,
                            mimeTree: true
                        }
                    }
                );
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }
            if (!messageData || messageData.user.toString() !== user.toString()) {
                return reply.code(404).send({
                    error: 'This message does not exist',
                    code: 'MessageNotFound'
                });
            }

            let attachmentId = messageData.mimeTree.attachmentMap && messageData.mimeTree.attachmentMap[attachment];
            if (!attachmentId) {
                return reply.code(404).send({
                    error: 'This attachment does not exist',
                    code: 'AttachmentNotFound'
                });
            }

            let attachmentData;
            try {
                attachmentData = await messageHandler.attachmentStorage.get(attachmentId);
            } catch (err) {
                return reply.code(err.responseCode || 500).send({
                    error: err.message,
                    code: err.code === 'FileNotFound' ? 'AttachmentNotFound' : 'InternalError'
                });
            }

            let [attachmentCharset] = getAttachmentCharset(messageData.mimeTree, attachment);
            let [attachmentContentDisposition] = getAttachmentContentDisposition(messageData.mimeTree, attachment);
            let headers = {
                'Content-Type': attachmentData.contentType || 'application/octet-stream'
            };

            if (attachmentContentDisposition) {
                headers['Content-Disposition'] = attachmentContentDisposition;
            }

            let decode = true;

            if (attachmentData.metadata.decoded) {
                attachmentData.metadata.decoded = false;
                decode = false;
            }

            let decoder;
            if (decode && attachmentData.transferEncoding === 'base64') {
                decoder = new libbase64.Decoder();
            } else if (decode && attachmentData.transferEncoding === 'quoted-printable') {
                decoder = new libqp.Decoder();
            } else if (decode && !/ascii|utf[-_]?8/i.test(attachmentCharset) && values.sendAsString && iconv.encodingExists(attachmentCharset)) {
                // an unknown charset comes as it is
                decoder = iconv.decodeStream(attachmentCharset);
            }

            const downloadLimiter = await prepareApiDownload(user, decoder ? undefined : attachmentData.length, req.userData);

            let attachmentStream;
            try {
                attachmentStream = messageHandler.attachmentStorage.createReadStream(attachmentId, attachmentData);
            } catch (err) {
                return reply.code(500).send({
                    error: 'Failed to read attachment',
                    code: 'InternalError'
                });
            }

            const logStreamError = err => log.error('API', 'message=%s attachment=%s error=%s', messageData._id, attachment, err.message);

            let counter = storedLengthCheck(attachmentData);

            if (!decoder) {
                // the stored bytes go out as they are
                headers['Content-Length'] = attachmentData.length;
            }

            reply.code(200).headers(headers);

            // .pipe() forwards neither errors nor teardown, and fastify only
            // watches the stream it was handed. pipeline() propagates in both
            // directions: an error (including a stored payload of the wrong
            // length) destroys the stream fastify sends, so the client sees a
            // broken transfer instead of a short file, and a client that goes
            // away also destroys the attachment read stream
            let output = pipeline([attachmentStream, counter, decoder, downloadLimiter].filter(Boolean), err => {
                if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
                    logStreamError(err);
                }
            });

            return reply.send(output);
        }
    });

    server.route({
        method: 'PUT',
        url: '/users/:user/mailboxes/:mailbox/messages/:message',
        schema: {
            summary: 'Update a message',
            description: 'Updates message flags, labels and other properties, and can move messages to a different mailbox.',
            tags: ['Messages']
        },
        config: {
            name: 'updateMessagePathParams',
            validationObjs: {
                // Joi .oxor('labels', 'addLabels').oxor('labels', 'removeLabels')
                conditions: [{ not: { required: ['labels', 'addLabels'] } }, { not: { required: ['labels', 'removeLabels'] } }],
                requestBody: {
                    moveTo: objectIdSchema('ID of the target Mailbox if you want to move messages'),
                    updateThread: {
                        $ref: 'wd:boolean',
                        default: false,
                        description:
                            'If true, applies the requested updates to all messages in the selected message threads in this Mailbox. Can not be combined with metaData, expires or draft as these describe a single message'
                    },
                    updateThreadAll: {
                        $ref: 'wd:boolean',
                        default: false,
                        description:
                            'Only used when updateThread is true. If true, applies the requested updates to matching thread messages in all mailboxes. Can not be combined with moveTo'
                    },

                    seen: { $ref: 'wd:boolean', description: 'State of the \\Seen flag' },
                    deleted: { $ref: 'wd:boolean', description: 'State of the \\Deleted flag' },
                    flagged: { $ref: 'wd:boolean', description: 'State of the \\Flagged flag' },
                    markHam: {
                        $ref: 'wd:boolean',
                        default: false,
                        description: 'If true then emits the marked.ham webhook for matched messages. Setting flagged=true also emits marked.ham'
                    },
                    draft: { $ref: 'wd:boolean', description: 'State of the \\Draft flag' },
                    expires: expiresSchema('Either expiration date or false to turn off autoexpiration'),
                    metaData: { $ref: 'wd:metaData', description: 'Optional metadata, must be an object or JSON formatted string' },
                    labels: labelsSchema('Custom labels to set on the message, overrides any existing labels'),
                    addLabels: labelsSchema('Custom labels to add to the message without affecting existing labels, can not be used together with `labels`'),
                    removeLabels: labelsSchema(
                        'Custom labels to remove from the message without affecting other labels, can not be used together with `labels`'
                    ),

                    sess: sessSchema,
                    ip: sessIPSchema
                },
                queryParams: {},
                pathParams: {
                    user: userId,
                    mailbox: mailboxId,
                    message: uidRangeSchema(
                        'Message ID. Either singular or comma separated number (1,2,3) or colon separated range (3:15), or a range from UID to end (3:*)'
                    )
                },
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'UpdateMessageResponse',
                            additionalProperties: true,
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                id: {
                                    type: 'array',
                                    items: { type: 'array', items: { type: 'number' } },
                                    description:
                                        'If messages were moved then lists new ID values. Array entry is an array with first element pointing to old ID and second to new ID'
                                },
                                mailbox: { type: 'string', description: 'MoveTo mailbox address' },
                                updated: { type: 'number', description: 'If messages were not moved, then indicates the number of updated messages' }
                            },
                            required: ['success']
                        }
                    }
                }
            }
        },
        handler: putMessageHandler
    });
    server.route({
        method: 'PUT',
        url: '/users/:user/mailboxes/:mailbox/messages',
        schema: {
            summary: 'Update messages',
            description: 'Updates message flags, labels and other properties, and can move messages to a different mailbox.',
            tags: ['Messages']
        },
        config: {
            name: 'updateMessage',
            validationObjs: {
                // Joi .oxor('labels', 'addLabels').oxor('labels', 'removeLabels')
                conditions: [{ not: { required: ['labels', 'addLabels'] } }, { not: { required: ['labels', 'removeLabels'] } }],
                requestBody: {
                    message: uidRangeSchema(
                        'Message ID. Either singular or comma separated number (1,2,3) or colon separated range (3:15), or a range from UID to end (3:*)'
                    ),
                    moveTo: objectIdSchema('ID of the target Mailbox if you want to move messages'),
                    updateThread: {
                        $ref: 'wd:boolean',
                        default: false,
                        description:
                            'If true, applies the requested updates to all messages in the selected message threads in this Mailbox. Can not be combined with metaData, expires or draft as these describe a single message'
                    },
                    updateThreadAll: {
                        $ref: 'wd:boolean',
                        default: false,
                        description:
                            'Only used when updateThread is true. If true, applies the requested updates to matching thread messages in all mailboxes. Can not be combined with moveTo'
                    },

                    seen: { $ref: 'wd:boolean', description: 'State of the \\Seen flag' },
                    deleted: { $ref: 'wd:boolean', description: 'State of the \\Deleted flag' },
                    flagged: { $ref: 'wd:boolean', description: 'State of the \\Flagged flag' },
                    markHam: {
                        $ref: 'wd:boolean',
                        default: false,
                        description: 'If true then emits the marked.ham webhook for matched messages. Setting flagged=true also emits marked.ham'
                    },
                    draft: { $ref: 'wd:boolean', description: 'State of the \\Draft flag' },
                    expires: expiresSchema('Either expiration date or false to turn off autoexpiration'),
                    metaData: { $ref: 'wd:metaData', description: 'Optional metadata, must be an object or JSON formatted string' },
                    labels: labelsSchema('Custom labels to set on the message. Replaces all existing custom labels. System flags are not affected.'),
                    addLabels: labelsSchema('Custom labels to add to the message without affecting existing labels.'),
                    removeLabels: labelsSchema('Custom labels to remove from the message without affecting other labels.'),

                    sess: sessSchema,
                    ip: sessIPSchema
                },
                queryParams: {},
                pathParams: {
                    user: userId,
                    mailbox: mailboxId
                },
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'UpdateMessageResponse',
                            additionalProperties: true,
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                id: {
                                    type: 'array',
                                    items: { type: 'array', items: { type: 'number' } },
                                    description:
                                        'If messages were moved then lists new ID values. Array entry is an array with first element pointing to old ID and second to new ID'
                                },
                                mailbox: { type: 'string', description: 'MoveTo mailbox address' },
                                updated: { type: 'number', description: 'If messages were not moved, then indicates the number of updated messages' }
                            },
                            required: ['success']
                        }
                    }
                }
            }
        },
        handler: putMessageHandler
    });

    server.route({
        method: 'DELETE',
        url: '/users/:user/mailboxes/:mailbox/messages/:message',
        schema: {
            summary: 'Delete a message',
            description:
                'Deletes a message. Except for drafts, the message is moved to the archive, where it can be restored until the archive retention time passes.',
            tags: ['Messages']
        },
        config: {
            name: 'deleteMessage',
            validationObjs: {
                requestBody: {},
                queryParams: {
                    updateThread: {
                        $ref: 'wd:boolean',
                        default: false,
                        description: 'If true, deletes all messages in the selected message thread in this Mailbox'
                    },
                    sess: sessSchema,
                    ip: sessIPSchema
                },
                pathParams: {
                    user: userId,
                    mailbox: mailboxId,
                    message: messageId
                },
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'DeleteMessageResponse',
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                deleted: { type: 'number', description: 'Indicates the count of deleted messages' },
                                errors: { type: 'number', description: 'Indicates the count of errors during the delete' }
                            },
                            required: ['success']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).deleteOwn('messages'));
            } else {
                req.validate(roles.can(req.role).deleteAny('messages'));
            }

            let user = new ObjectId(values.user);
            let mailbox = new ObjectId(values.mailbox);
            let message = values.message;

            let mailboxData;
            try {
                mailboxData = await db.database.collection('mailboxes').findOne({
                    _id: mailbox,
                    user
                });
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }

            if (!mailboxData) {
                return reply.code(404).send({
                    error: 'This mailbox does not exist',
                    code: 'NoSuchMailbox'
                });
            }

            let messageQuery = message;

            if (values.updateThread) {
                try {
                    messageQuery = await expandMessageQueryToThreads(user, mailbox, messageQuery);
                } catch (err) {
                    return reply.code(500).send({
                        error: 'MongoDB Error: ' + err.message,
                        code: 'InternalDatabaseError'
                    });
                }

                if (!messageQuery) {
                    return reply.code(404).send({
                        error: 'Message was not found',
                        code: 'MessageNotFound'
                    });
                }
            }

            let cursor = db.database
                .collection('messages')
                .find(
                    {
                        user,
                        mailbox,
                        uid: messageQuery
                    },
                    {
                        maxTimeMS: consts.DB_MAX_TIME_MESSAGES
                    }
                )
                .sort({ uid: -1 });

            let messageData;
            let deleted = 0;
            let errors = 0;
            let lastErr = false;
            let archiveTime;
            try {
                while ((messageData = await cursor.next())) {
                    try {
                        // a draft the request points at is not archived, but a draft that only got
                        // included by the thread expansion must stay restorable
                        const archive = messageData.uid !== message || !messageData.flags.includes('\\Draft');
                        if (archive && archiveTime === undefined) {
                            archiveTime = await messageHandler.getArchiveTime(user, req.userData);
                        }
                        await messageHandler.delAsync({
                            user,
                            mailbox: mailboxData,
                            messageData,
                            archive,
                            archiveTime
                        });
                        deleted++;
                    } catch (err) {
                        // keep going, otherwise the caller is left with a partially deleted thread and no idea what happened
                        lastErr = err;
                        errors++;
                    }
                }
                await cursor.close();
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError',
                    deleted,
                    errors
                });
            }

            if (!deleted && !errors) {
                return reply.code(404).send({
                    error: 'Message was not found',
                    code: 'MessageNotFound'
                });
            }

            if (!deleted) {
                return reply.code(500).send({
                    error: lastErr.message,
                    code: lastErr.code || 'InternalDatabaseError',
                    deleted,
                    errors
                });
            }

            return reply.send({
                success: true,
                deleted,
                errors
            });
        }
    });

    server.route({
        method: 'DELETE',
        url: '/users/:user/mailboxes/:mailbox/messages',
        schema: {
            summary: 'Delete all messages in a mailbox',
            description: 'Deletes all messages in a mailbox, either right away or as a background task when async is set.',
            tags: ['Messages']
        },
        config: {
            name: 'deleteMessagesInMailbox',
            validationObjs: {
                requestBody: {},
                queryParams: {
                    async: { $ref: 'wd:boolean', default: false, description: 'Schedule deletion task' },

                    skipArchive: { $ref: 'wd:boolean', default: false, description: 'Skip archived messages' },
                    sess: sessSchema,
                    ip: sessIPSchema
                },
                pathParams: {
                    user: userId,
                    mailbox: mailboxId
                },
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'DeleteMessagesInMailboxResponse',
                            additionalProperties: true,
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                deleted: { type: 'number', description: 'Indicates the count of deleted messages (synchronous response)' },
                                errors: { type: 'number', description: 'Indicate the count of errors during the delete (synchronous response)' },
                                existing: { type: 'boolean', description: 'Indicates if a scheduled delete task already exists (async response)' },
                                scheduled: { type: 'string', description: 'ID of the scheduled delete task (async response)' }
                            },
                            required: ['success']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).deleteOwn('messages'));
            } else {
                req.validate(roles.can(req.role).deleteAny('messages'));
            }

            let user = new ObjectId(values.user);
            let mailbox = new ObjectId(values.mailbox);
            let mailboxData;

            try {
                mailboxData = await db.database.collection('mailboxes').findOne({
                    _id: mailbox,
                    user
                });
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }

            if (!mailboxData) {
                return reply.code(404).send({
                    error: 'This mailbox does not exist',
                    code: 'NoSuchMailbox'
                });
            }

            if (values.async) {
                // instead of deleting immediately, schedule deletion task
                let r;

                try {
                    r = await taskHandler.ensure('clear-folder', { user, mailbox }, { user, mailbox, skipArchive: values.skipArchive });
                } catch (err) {
                    return reply.code(500).send({
                        error: 'MongoDB Error: ' + err.message,
                        code: 'InternalDatabaseError'
                    });
                }

                return reply.send({
                    success: true,
                    existing: r.existing,
                    scheduled: r.task
                });
            }

            let cursor = await db.database
                .collection('messages')
                .find({
                    mailbox,
                    user
                })
                .sort({ uid: -1 });

            let messageData;
            let deleted = 0;
            let errors = 0;
            let archiveTime;
            try {
                while ((messageData = await cursor.next())) {
                    if (!messageData || messageData.user.toString() !== user.toString()) {
                        continue;
                    }

                    try {
                        const archive = !messageData.flags.includes('\\Draft') && !values.skipArchive;
                        if (archive && archiveTime === undefined) {
                            archiveTime = await messageHandler.getArchiveTime(user, req.userData);
                        }
                        await messageHandler.delAsync({
                            user,
                            mailbox: { user, mailbox },
                            messageData,
                            archive,
                            archiveTime
                        });
                        deleted++;
                    } catch (err) {
                        errors++;
                    }
                }
                await cursor.close();
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError',
                    deleted,
                    errors
                });
            }

            try {
                // clear counters
                await db.redis.multi().del(`total:${mailbox}`).del(`unseen:${mailbox}`).exec();
            } catch (err) {
                // ignore
            }

            return reply.send({
                success: true,
                deleted,
                errors
            });
        }
    });

    server.route({
        method: 'POST',
        url: '/users/:user/mailboxes/:mailbox/messages',
        schema: {
            summary: 'Upload a message',
            description:
                'Uploads either an RFC822 formatted message or a message structure to a mailbox. Raw message is stored unmodified, no headers are added or removed. If you want to generate the uploaded message from structured data fields, then do not use the raw property.',
            tags: ['Messages']
        },
        config: {
            name: 'uploadMessage',
            rawBodyParam: 'raw',
            // do this before validation so we would not end up with too large html values
            preValidate: preprocessAttachments,
            validationObjs: {
                pathParams: {
                    user: userId,
                    mailbox: mailboxId
                },
                requestBody: {
                    date: { wdType: 'date', wdInstanceof: 'Date', description: 'Date' },
                    unseen: { $ref: 'wd:boolean', default: false, description: 'Is the message unseen or not' },
                    flagged: { $ref: 'wd:boolean', default: false, description: 'Is the message flagged or not' },
                    draft: { $ref: 'wd:boolean', default: false, description: 'Is the message a draft or not' },
                    labels: labelsSchema('Custom labels to set on the uploaded message'),

                    raw: {
                        wdType: 'binary',
                        wdInstanceof: 'Buffer',
                        wdMaxBytes: consts.MAX_ALLOWED_MESSAGE_SIZE,
                        wdEmpty: true,
                        description:
                            'base64 encoded message source. Alternatively, you can provide this value as POST body by using message/rfc822 MIME type. If raw message is provided then it overrides any other mail configuration'
                    },

                    from: Object.assign({}, AddressOptionalName, { description: 'Address for the From: header' }),

                    replyTo: Object.assign({}, AddressOptionalName, { description: 'Address for the Reply-To: header' }),

                    to: {
                        type: 'array',
                        items: {
                            type: 'object',
                            title: 'AddressOptionalName',
                            additionalProperties: false,
                            properties: {
                                name: { type: 'string', maxLength: 255, minLength: 1, wdEmpty: true, description: 'Name of the sender' },
                                // email().failover(''): any invalid or missing
                                // value silently becomes an empty string
                                address: { type: 'string', wdValidator: 'emailFailoverEmpty', default: '', description: 'Address of the sender' }
                            }
                        },
                        description: 'Addresses for the To: header'
                    },

                    cc: Object.assign({}, AddressOptionalNameArray, { description: 'Addresses for the Cc: header' }),

                    bcc: Object.assign({}, AddressOptionalNameArray, { description: 'Addresses for the Bcc: header' }),

                    headers: {
                        type: 'array',
                        items: Header,
                        description: 'Custom headers for the message. If reference message is set then In-Reply-To and References headers are set automatically'
                    },

                    subject: {
                        type: 'string',
                        maxLength: 2 * 1024,
                        minLength: 1,
                        wdEmpty: true,
                        description: 'Message subject. If not then resolved from Reference message'
                    },
                    text: {
                        type: 'string',
                        maxLength: 1024 * 1024,
                        minLength: 1,
                        wdEmpty: true,
                        description: 'Plaintext message'
                    },
                    html: {
                        type: 'string',
                        maxLength: 1024 * 1024,
                        minLength: 1,
                        wdEmpty: true,
                        description: 'HTML formatted message'
                    },

                    files: {
                        type: 'array',
                        items: objectIdSchema(),
                        description:
                            'Attachments as storage file IDs. NB! When retrieving message info then an array of objects is returned. When uploading a message then an array of IDs is used.'
                    },

                    attachments: { type: 'array', items: Attachment, description: 'Attachments for the message' },

                    metaData: { $ref: 'wd:metaData', description: 'Optional metadata, must be an object or JSON formatted string' },

                    reference: Object.assign({}, ReferenceWithAttachments, {
                        description:
                            'Optional referenced email. If uploaded message is a reply draft and relevant fields are not provided then these are resolved from the message to be replied to'
                    }),

                    replacePrevious: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                            mailbox: objectIdSchema('ID of the Mailbox of the message to replace. Defaults to the target Mailbox'),
                            id: { type: 'number', wdType: 'number', wdRequired: true, description: 'Message ID of the message to replace' }
                        },
                        required: ['id'],
                        description: 'If set, then deletes a previous message when storing the new one. Useful when uploading a new Draft message.'
                    },

                    bimi: Object.assign({}, Bimi, {
                        description: 'Marks BIMI verification as passed for a domain. NB! BIMI record and logo files for the domain must be valid.'
                    }),

                    sess: sessSchema,
                    ip: sessIPSchema
                },
                queryParams: {},
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'UploadMessageResponse',
                            additionalProperties: true,
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                message: {
                                    type: 'object',
                                    additionalProperties: true,
                                    description: 'Message information',
                                    properties: {
                                        id: { type: 'number', description: 'Message ID in mailbox' },
                                        mailbox: { type: 'string', description: 'Mailbox ID the message was stored into' },
                                        size: { type: 'number', description: 'Size of the RFC822 formatted email' }
                                    }
                                },
                                previousDeleted: { type: 'boolean', description: 'Set if replacing a previous message was requested' },
                                previousDeleteError: { type: 'string', description: 'Previous delete error message' }
                            },
                            required: ['success']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            if (values.metaData) {
                if (typeof values.metaData === 'object') {
                    try {
                        values.metaData = JSON.stringify(values.metaData);
                    } catch (err) {
                        return reply.code(400).send({
                            error: 'metaData value must be serializable to JSON',
                            code: 'InputValidationError'
                        });
                    }
                } else {
                    try {
                        let value = JSON.parse(values.metaData);
                        if (!value || typeof value !== 'object') {
                            throw new Error('Not an object');
                        }
                    } catch (err) {
                        return reply.code(400).send({
                            error: 'metaData value must be valid JSON object string',
                            code: 'InputValidationError'
                        });
                    }
                }
            }

            // permissions check, replacing a message also deletes the previous one
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).createOwn('messages'));
                if (values.replacePrevious) {
                    req.validate(roles.can(req.role).deleteOwn('messages'));
                }
            } else {
                req.validate(roles.can(req.role).createAny('messages'));
                if (values.replacePrevious) {
                    req.validate(roles.can(req.role).deleteAny('messages'));
                }
            }

            let user = new ObjectId(values.user);
            let mailbox = new ObjectId(values.mailbox);
            let raw = values.raw;
            let date = values.date || new Date();
            let files = [];

            let replacePrevious = values.replacePrevious;

            let mailboxData;
            try {
                mailboxData = await db.database.collection('mailboxes').findOne({
                    _id: mailbox,
                    user
                });
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }

            if (!mailboxData) {
                return reply.code(404).send({
                    error: 'This mailbox does not exist',
                    code: 'NoSuchMailbox'
                });
            }

            let userData;
            try {
                userData = await db.users.collection('users').findOne({
                    _id: user
                });
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }

            if (!userData) {
                return reply.code(404).send({
                    error: 'This user does not exist',
                    code: 'UserNotFound'
                });
            }

            if (userData.quota && userData.storageUsed > userData.quota) {
                return reply.code(400).send({
                    error: 'User is over quota',
                    code: 'OverQuotaError'
                });
            }

            if (userData.disabled || userData.suspended) {
                return reply.code(403).send({
                    error: 'User account is disabled',
                    code: 'UserDisabled'
                });
            }

            let extraHeaders = [];
            let extraAttachments = [];
            let referencedMessage = await getReferencedMessage(userData, values);

            if (referencedMessage) {
                if (['reply', 'replyAll'].includes(values.reference.action) && referencedMessage.inReplyTo) {
                    extraHeaders.push({ key: 'In-Reply-To', value: referencedMessage.inReplyTo });
                }
                if (referencedMessage.references) {
                    extraHeaders.push({ key: 'References', value: referencedMessage.references });
                }
                extraAttachments = referencedMessage.attachments || [];
                values.draft = true; // only draft messages can reference to another message
            }

            if (values.files && values.files.length) {
                for (let file of values.files) {
                    try {
                        let fileData = await storageHandler.get(userData._id, new ObjectId(file));
                        if (fileData) {
                            extraAttachments.push(fileData);
                            let fileEntry = {
                                id: fileData.id,
                                filename: fileData.filename,
                                contentType: fileData.contentType,
                                size: fileData.size,
                                cid: fileData.cid
                            };
                            files.push(fileEntry);
                        }
                    } catch (err) {
                        log.error('API', 'STORAGEFAIL user=%s file=%s error=%s', userData._id, file, err.message);
                    }
                }
            }

            let data = {
                from: values.from || { name: userData.name, address: userData.address },
                date,
                replyTo: values.replyTo,
                to: values.to ? values.to.filter(toObj => toObj.address !== '') : undefined,
                cc: values.cc,
                bcc: values.bcc,
                subject: values.subject || referencedMessage.subject,
                text: values.text,
                html: values.html,
                headers: extraHeaders.concat(values.headers || []),
                attachments: extraAttachments.concat(values.attachments || []),
                disableFileAccess: true,
                disableUrlAccess: true,
                keepBcc: true,

                newline: '\r\n'
            };

            // ensure plaintext content if html is provided
            if (data.html && !data.text) {
                try {
                    // might explode on long or strange strings
                    data.text = htmlToText(data.html);
                } catch (E) {
                    // ignore
                }
            }

            // remove empty keys
            for (let key of Object.keys(data)) {
                if (!data[key]) {
                    delete data[key];
                }
            }

            let compiler = new MailComposer(data);
            let compiled = compiler.compile();
            let envelope = compiled.getEnvelope();

            let envelopeFrom = envelope.from;

            if (values.draft) {
                // override From addresses for drafts
                envelope.from = data.from.address = await validateFromAddress(userData, envelopeFrom);
            }

            if (!data.to && !envelope.to.length && referencedMessage && ['reply', 'replyAll'].includes(values.reference.action)) {
                envelope.to = envelope.to.concat(parseAddresses(referencedMessage.replyTo || [])).concat(parseAddresses(referencedMessage.replyCc || []));
                data.to = [].concat(referencedMessage.replyTo || []);
                data.cc = [].concat(referencedMessage.replyCc || []);
            }

            if (!req.params.raw) {
                raw = await getCompiledMessage(data, {
                    isDraft: !!values.draft
                });
            }

            if (!raw || !raw.length) {
                return reply.code(400).send({
                    error: 'Empty message provided',
                    code: 'EmptyMessage'
                });
            }

            if ((userData.encryptMessages || mailboxData.encryptMessages) && !values.draft) {
                // encrypt message if global encryption ON or encrypted target mailbox
                try {
                    let encryptResult = await messageHandler.encryptMessageAsync(tools.getUserEncryptionKey(userData), raw);
                    if (encryptResult) {
                        raw = encryptResult.raw;
                    } else {
                        log.error(
                            'ENCRYPT',
                            'Encryption returned false, message stored unencrypted (source=%s user=%s ip=%s)',
                            'api_messages',
                            user,
                            values.ip || req.remoteAddress
                        );
                        server.loggelf({
                            short_message: '[ENCRYPTSKIP] Encryption returned false, message stored unencrypted',
                            _mail_action: 'encrypt_skip',
                            _user: user,
                            _ip: values.ip || req.remoteAddress,
                            _source: 'api_messages'
                        });
                    }
                } catch (err) {
                    log.error(
                        'ENCRYPT',
                        'Encryption failed, message stored unencrypted (source=%s user=%s ip=%s code=%s): %s',
                        'api_messages',
                        user,
                        values.ip || req.remoteAddress,
                        err.code || 'EncryptionError',
                        err.message
                    );
                    server.loggelf({
                        short_message: '[ENCRYPTFAIL] Encryption failed, message stored unencrypted',
                        _mail_action: 'encrypt_fail',
                        _user: user,
                        _error: err.message,
                        _code: err.code || 'EncryptionError',
                        _ip: values.ip || req.remoteAddress,
                        _source: 'api_messages'
                    });
                }
            }

            let verificationResults = false;
            if (values.bimi) {
                try {
                    let bimiRecord = await bimiHandler.fetchByDomain(values.bimi.domain, values.bimi.selector);
                    if (bimiRecord) {
                        verificationResults = {
                            bimi: bimiRecord._id
                        };
                    }
                } catch (err) {
                    log.error('API', 'BIMIFAIL domain=%s selector=%s error=%s', values.bimi.domain, values.bimi.selector || '', err.message);
                }
            }

            let status, messageData;
            try {
                const labelResult = await ensureLabels(db.database, user, values.labels || [], { users: db.users, redis: db.redis });
                const resp = await messageHandler.addAsync({
                    user,
                    mailbox: mailboxData,
                    meta: {
                        source: 'API',
                        from: '',
                        origin: values.ip || '127.0.0.1',
                        transtype: 'UPLOAD',
                        time: date,
                        custom: values.metaData || '',
                        reference: referencedMessage
                            ? {
                                  action: values.reference.action,
                                  mailbox: values.reference.mailbox,
                                  id: values.reference.id
                              }
                            : false,
                        envelope,
                        files
                    },
                    session: values.sess,
                    date,
                    verificationResults,
                    flags: []
                        .concat('unseen' in values ? (values.unseen ? [] : '\\Seen') : [])
                        .concat('flagged' in values ? (values.flagged ? '\\Flagged' : []) : [])
                        .concat('draft' in values ? (values.draft ? '\\Draft' : []) : []),
                    labels: labelResult.labels.map(label => label._id),
                    raw,
                    referencedMessage: referencedMessage || false
                });
                status = resp.status;
                messageData = resp.data;
            } catch (err) {
                return reply.code(err.responseCode || 500).send({
                    error: err.message,
                    code: err.responseCode ? err.code : err.imapResponse || 'InternalDatabaseError'
                });
            }

            let response = {
                success: status,
                message: messageData
                    ? {
                          id: messageData.uid,
                          mailbox: messageData.mailbox,
                          size: messageData.size
                      }
                    : false
            };

            if (replacePrevious) {
                // delete previous version of the message
                let previousMessageMailbox = replacePrevious.mailbox ? new ObjectId(replacePrevious.mailbox) : mailboxData._id;
                let previousMessage = replacePrevious.id;

                let previousMessageData;
                try {
                    previousMessageData = await db.database.collection('messages').findOne({
                        mailbox: previousMessageMailbox,
                        uid: previousMessage
                    });

                    if (!previousMessageData || previousMessageData.user.toString() !== user.toString()) {
                        throw new Error('Message was not found');
                    }

                    response.previousDeleted = await messageHandler.delAsync({
                        user,
                        mailbox: {
                            user,
                            mailbox: previousMessageMailbox
                        },
                        messageData: previousMessageData,
                        archive: !previousMessageData.flags.includes('\\Draft')
                    });
                } catch (err) {
                    response.previousDeleteError = 'Failed to delete previous message. ' + err.message;

                    log.error(
                        'API',
                        'action=add-message message=%s previous=%s error=%s',
                        messageData._id,
                        previousMessage,
                        'Failed to delete previous message. ' + err.message
                    );
                }
            }

            return reply.send(response);
        }
    });

    server.route({
        method: 'POST',
        url: '/users/:user/mailboxes/:mailbox/messages/:message/forward',
        schema: {
            summary: 'Forward a stored message',
            description:
                'Re-forwards a message to an original forward target, or forwards it to some other address. This is useful when forwarding was turned on but the message was not delivered, so you can try again. Forwarding does not modify the original message.',
            tags: ['Messages']
        },
        config: {
            name: 'forwardStoredMessage',
            validationObjs: {
                pathParams: {
                    user: userId,
                    mailbox: mailboxId,
                    message: messageId
                },
                queryParams: {},
                requestBody: {
                    target: { type: 'number', minimum: 1, maximum: 1000, wdType: 'number', description: 'Number of original forwarding target' },
                    addresses: {
                        type: 'array',
                        items: { type: 'string', wdValidator: 'email' },
                        description: 'An array of additional forward targets'
                    },
                    sess: sessSchema,
                    ip: sessIPSchema
                },
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'ForwardStoredMessageResponse',
                            additionalProperties: true,
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                queueId: { type: 'string', description: 'Message ID in outbound queue' },
                                forwarded: {
                                    type: 'array',
                                    description: 'Information about forwarding targets',
                                    items: {
                                        type: 'object',
                                        title: 'Forwarded',
                                        additionalProperties: true,
                                        properties: {
                                            seq: { type: 'string', description: 'Sequence ID' },
                                            type: { type: 'string', description: 'Target type' },
                                            value: { type: 'string', description: 'Target address' }
                                        }
                                    }
                                }
                            },
                            required: ['success']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).createOwn('messages'));
            } else {
                req.validate(roles.can(req.role).createAny('messages'));
            }

            let user = new ObjectId(values.user);
            let mailbox = new ObjectId(values.mailbox);
            let message = values.message;

            let messageData;
            let userData;
            try {
                messageData = await db.database.collection('messages').findOne(
                    {
                        mailbox,
                        uid: message
                    },
                    {
                        projection: {
                            _id: true,
                            mailbox: true,
                            user: true,
                            uid: true,
                            'meta.from': true,
                            'meta.to': true,
                            mimeTree: true,
                            forwardTargets: true
                        }
                    }
                );

                userData = await db.database.collection('users').findOne(
                    {
                        _id: user
                    },
                    {
                        projection: {
                            _id: true,
                            mtaRelay: true
                        }
                    }
                );
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }
            if (!messageData || messageData.user.toString() !== user.toString()) {
                return reply.code(404).send({
                    error: 'This message does not exist',
                    code: 'MessageNotFound'
                });
            }

            let forwardTargets = [];

            [].concat(values.addresses || []).forEach(address => {
                forwardTargets.push({ type: 'mail', value: address });
            });

            if (messageData.forwardTargets) {
                if (values.target) {
                    forwardTargets = forwardTargets.concat(messageData.forwardTargets[values.target - 1] || []);
                } else if (!forwardTargets.length) {
                    forwardTargets = messageData.forwardTargets;
                }
            }

            if (!forwardTargets || !forwardTargets.length) {
                return reply.send({
                    success: true,
                    forwarded: []
                });
            }

            // forwarded copies leave this server, they must not carry a placeholder for an attachment that can not be read
            let response = messageHandler.indexer.rebuild(messageData.mimeTree, false, { strict: true });
            if (!response || response.type !== 'stream' || !response.value) {
                return reply.code(404).send({
                    error: 'This message does not exist',
                    code: 'MessageNotFound'
                });
            }

            let forwardData = {
                db,
                maildrop,
                parentId: messageData._id,
                sender: messageData.meta.from,
                recipient: messageData.meta.to,
                targets: forwardTargets,
                stream: response.value,
                userData
            };

            let queueId;
            try {
                queueId = await forward(forwardData);
            } catch (err) {
                log.error(
                    'API',
                    '%s FRWRDFAIL from=%s to=%s target=%s error=%s',
                    forwardData.parentId.toString(),
                    forwardData.sender,
                    forwardData.recipient,
                    forwardTargets.map(target => (typeof target.value === 'string' ? target.value : 'relay')).join(','),
                    err.message
                );
                // nothing was queued, do not report the targets as forwarded
                return reply.code(err.code === 'AttachmentMissing' ? 422 : 500).send({
                    error: 'Failed to forward message: ' + err.message,
                    code: err.code === 'AttachmentMissing' ? 'AttachmentMissing' : 'ForwardFailed'
                });
            }

            if (queueId) {
                log.silly(
                    'API',
                    '%s FRWRDOK id=%s from=%s to=%s target=%s',
                    forwardData.parentId.toString(),
                    queueId,
                    forwardData.sender,
                    forwardData.recipient,
                    forwardTargets.map(target => (typeof target.value === 'string' ? target.value : 'relay')).join(',')
                );
            }

            try {
                await db.database.collection('messages').updateOne(
                    {
                        _id: messageData._id,
                        mailbox: messageData.mailbox,
                        uid: messageData.uid
                    },
                    {
                        $addToSet: {
                            outbound: queueId
                        }
                    }
                );
            } catch (err) {
                // ignore
            }

            return reply.send({
                success: true,
                queueId,
                forwarded: forwardTargets.map((target, i) => ({
                    seq: leftPad((i + 1).toString(16), '0', 3),
                    type: target.type,
                    value: target.value
                }))
            });
        }
    });

    server.route({
        method: 'POST',
        url: '/users/:user/mailboxes/:mailbox/messages/:message/submit',
        schema: {
            summary: 'Submit a draft for delivery',
            description: 'Submits a draft for delivery. The draft is moved to the Sent mail folder.',
            tags: ['Messages']
        },
        config: {
            name: 'submitStoredMessage',
            validationObjs: {
                pathParams: {
                    user: userId,
                    mailbox: mailboxId,
                    message: messageId
                },
                queryParams: {},
                requestBody: {
                    deleteFiles: { $ref: 'wd:boolean', description: 'If true then deletes attachment files listed in metaData.files array' },
                    sendTime: { wdType: 'date', wdInstanceof: 'Date', description: 'Datestring for delivery if message should be sent some later time' },
                    sess: sessSchema,
                    ip: sessIPSchema
                },
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'SubmitStoredMessageResponse',
                            additionalProperties: true,
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                queueId: { type: 'string', description: 'Message ID in outbound queue' },
                                message: {
                                    type: 'object',
                                    title: 'Message',
                                    additionalProperties: true,
                                    description: 'Message information',
                                    properties: {
                                        id: { type: 'number', description: 'Message ID in mailbox' },
                                        mailbox: { type: 'string', description: 'Mailbox ID the message was stored into' },
                                        size: { type: 'number', description: 'Size of the RFC822 formatted email' }
                                    }
                                }
                            },
                            required: ['success']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).createOwn('messages'));
            } else {
                req.validate(roles.can(req.role).createAny('messages'));
            }

            let user = new ObjectId(values.user);
            let mailbox = new ObjectId(values.mailbox);
            let message = values.message;
            let deleteFiles = values.deleteFiles;
            let sendTime = values.sendTime;

            let userData;
            try {
                userData = await db.users.collection('users').findOne({
                    _id: user
                });
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }

            if (!userData) {
                return reply.code(404).send({
                    error: 'This user does not exist',
                    code: 'UserNotFound'
                });
            }

            if (userData.disabled || userData.suspended) {
                return reply.code(403).send({
                    error: 'User account is disabled',
                    code: 'UserDisabled'
                });
            }

            let messageData;
            try {
                messageData = await db.database.collection('messages').findOne({
                    mailbox,
                    uid: message,
                    user
                });
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }

            if (!messageData) {
                return reply.code(404).send({
                    error: 'This message does not exist',
                    code: 'MessageNotFound'
                });
            }

            if (!messageData.draft) {
                return reply.code(400).send({
                    error: 'This message is not a draft',
                    code: 'MessageNotDraft'
                });
            }

            let now = new Date();
            if (!sendTime || sendTime < now) {
                sendTime = now;
            }

            // Update the Draft message entry. This is later moved to Sent Mail, so every stored Date
            // representation must match the scheduled delivery time.
            // Persist the new date through the shared path, which also handles the size accounting, the
            // MODSEQ bump and the notifications. The in-memory copy is refreshed separately, as the rebuilt
            // message is composed from the header list and the size is reported back to the caller.
            let { update: messageDateUpdate } = messageHandler.getMessageDateUpdate(messageData, sendTime);
            messageData.mimeTree.header = messageDateUpdate['mimeTree.header'];
            if (typeof messageDateUpdate.size === 'number') {
                messageData.size = messageDateUpdate.size;
            }

            await messageHandler.updateAsync(user, mailbox, messageData.uid, { date: sendTime });

            let envelope = messageData.meta.envelope;
            if (!envelope) {
                // fetch envelope data from message headers
                envelope = {
                    from: parseAddresses(messageData.mimeTree.parsedHeader.from).shift() || '',
                    to: Array.from(
                        new Set(
                            []
                                .concat(parseAddresses(messageData.mimeTree.parsedHeader.to) || [])
                                .concat(parseAddresses(messageData.mimeTree.parsedHeader.cc) || [])
                                .concat(parseAddresses(messageData.mimeTree.parsedHeader.bcc) || [])
                        )
                    )
                };

                let envelopeFrom = envelope.from;
                envelope.from = await validateFromAddress(userData, envelopeFrom);
            }

            if (!envelope.to || !envelope.to.length) {
                return reply.send({
                    success: true
                });
            }

            let maxRecipients = Number(userData.recipients) || (await settingsHandler.get('const:max:recipients'));
            let maxRptsTo = getUserLimit(userData, 'maxRecipientsPerMessage', await settingsHandler.get('const:max:rcpt_to'));

            // Trying to send more than allowed recipients count per email
            if (envelope.to.length > maxRptsTo) {
                return reply.code(403).send({
                    error: 'Your email has too many recipients',
                    code: 'TooMany'
                });
            }

            let limitCheck;
            try {
                limitCheck = await messageHandler.counters.asyncTTLCounter('wdr:' + userData._id.toString(), 0, maxRecipients, false);
            } catch (err) {
                log.error('API', 'Failed to check draft submit rate limit for user=%s message=%s error=%s', userData._id, messageData._id, err.message);
                return reply.code(500).send({
                    error: 'Database error',
                    code: 'InternalDatabaseError'
                });
            }

            // Already limited. Or would hit the limit with this message.
            let { success: notLimited, value: messagesSent } = limitCheck || {};

            let ttl = limitCheck.ttl;

            let ttlHuman = false;
            if (ttl && ttl > 0) {
                if (ttl < 60) {
                    ttlHuman = ttl + ' seconds';
                } else if (ttl < 3600) {
                    ttlHuman = Math.round(ttl / 60) + ' minutes';
                } else {
                    ttlHuman = Math.round(ttl / 3600) + ' hours';
                }
            }

            if (!notLimited || messagesSent + envelope.to.length > maxRecipients) {
                reply.code(403);
                log.info('API', 'RCPTDENY denied sent=%s allowed=%s expires=%ss.', messagesSent, maxRecipients, ttl);
                return reply.send({
                    error: 'You reached a daily sending limit for your account' + (ttl && ttl >= 0 ? '. Limit expires in ' + ttlHuman : ''),
                    code: 'RateLimitedError'
                });
            }

            // the sent message leaves this server, it must not carry a placeholder for an attachment that can not be read
            let rebuilder = messageHandler.indexer.rebuild(messageData.mimeTree, false, { strict: true });
            if (!rebuilder || rebuilder.type !== 'stream' || !rebuilder.value) {
                return reply.code(404).send({
                    error: 'This message does not exist',
                    code: 'MessageNotFound'
                });
            }

            let queueId = await submitMessage(userData, envelope, sendTime, rebuilder.value, {
                origin: values.ip
            });

            let response = {
                success: true
            };

            if (queueId) {
                response.queueId = queueId;
                const moved = await messageHandler.moveAsync({
                    user,
                    source: {
                        user: messageData.user,
                        mailbox: messageData.mailbox
                    },
                    destination: {
                        user: messageData.user,
                        specialUse: '\\Sent'
                    },
                    updates: {
                        draft: false,
                        seen: true,
                        outbound: [queueId]
                    },
                    messageQuery: messageData.uid
                });

                response.message = {
                    id: moved.info && moved.info.destinationUid && moved.info.destinationUid[0],
                    mailbox: moved.info && moved.info.target,
                    size: messageData.size
                };
            }

            if (messageData.meta.reference) {
                await messageHandler.flagReferencedMessage(messageData.user, messageData.meta.reference);
            }

            if (deleteFiles && messageData.meta.files && messageData.meta.files.length) {
                for (let fileData of messageData.meta.files) {
                    try {
                        await storageHandler.delete(userData._id, new ObjectId(fileData.id));
                    } catch (err) {
                        log.error('API', 'STORAGEDELFAIL user=%s file=%s error=%s', userData._id, fileData.id, err.message);
                    }
                }
            }

            for (const to of Array.isArray(envelope.to) ? envelope.to : [envelope.to]) {
                server.loggelf({
                    short_message: `[RCPT TO: ${to}] ${values.sess}`,
                    _mail_action: 'rcpt_to',
                    _user: userData._id.toString(),
                    _queue_id: queueId,
                    _sent_mailbox: response.message && response.message.mailbox,
                    _sent_mailbox_path: response.message && response.message.mailboxPath,
                    _sent_message: response.message && response.message.id,
                    _send_time: sendTime && sendTime.toISOString && sendTime.toISOString(),
                    _from: envelope.from,
                    _to: to,
                    _root: messageData.root,
                    _message_id: messageData.msgid,
                    _subject: messageData.subject,
                    _sess: values.sess,
                    _ip: values.ip,
                    _limit_allowed: userData.recipients,
                    _limit_sent: messagesSent + envelope.to.length
                });
            }

            server.loggelf({
                short_message: '[SUBMIT] draft',
                _mail_action: 'submit_draft',
                _user: userData._id.toString(),
                _queue_id: queueId,
                _sent_mailbox: response.message && response.message.mailbox,
                _sent_mailbox_path: response.message && response.message.mailboxPath,
                _sent_message: response.message && response.message.id,
                _send_time: sendTime && sendTime.toISOString && sendTime.toISOString(),
                _from: envelope.from,
                _to: envelope.to && envelope.to.join(','),
                _root: messageData.root,
                _message_id: messageData.msgid,
                _subject: messageData.subject,
                _sess: values.sess,
                _ip: values.ip
            });

            return reply.send(response);
        }
    });

    server.route({
        method: 'PUT',
        url: '/users/:user/outbound/:queueId',
        schema: {
            summary: 'Update an outbound message',
            description:
                'Updates the delivery time of an outbound email that is still queued. Delivery times in the past are replaced with the current time. Queue entries that are already being delivered can not be updated.',
            tags: ['Messages']
        },
        config: {
            name: 'updateOutboundMessage',
            validationObjs: {
                requestBody: {
                    sendTime: { wdType: 'date', wdInstanceof: 'Date', wdRequired: true, description: 'New delivery time for the queued message' }
                },
                queryParams: {
                    sess: sessSchema,
                    ip: sessIPSchema
                },
                pathParams: {
                    user: userId,
                    queueId: queueIdSchema('Outbound queue ID of the message', { wdRequired: true })
                },
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'UpdateOutboundMessageResponse',
                            additionalProperties: true,
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                queueId: { type: 'string', description: 'Outbound queue ID' },
                                sendTime: { description: 'Delivery time that was applied. Delivery times in the past are replaced with the current time' },
                                updated: { type: 'number', description: 'Count of updated queue entries' },
                                dateUpdated: {
                                    type: 'boolean',
                                    description:
                                        'If true then the Date header of the queued message was set to the new delivery time. Only messages submitted by the user are rewritten, forwards and autoreplies keep the Date value of the original message'
                                },
                                storedUpdated: {
                                    type: 'number',
                                    description: 'Count of stored copies of the message, eg. in the Sent Mail folder, that were updated'
                                }
                            },
                            required: ['success']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).updateOwn('messages'));
            } else {
                req.validate(roles.can(req.role).updateAny('messages'));
            }

            let user = new ObjectId(values.user);
            let queueId = values.queueId;

            let sendTime = values.sendTime;
            let now = new Date();
            if (sendTime < now) {
                // do not allow to set a delivery time in the past
                sendTime = now;
            }

            let queueResponse = await maildrop.updateQueueTime(queueId, user, sendTime);

            if (!queueResponse.success) {
                // the sibling DELETE route returns these with HTTP 200 for backwards compatibility, new routes do not
                let error;
                switch (queueResponse.code) {
                    case 'NoSuchQueueEntry':
                        reply.code(404);
                        error = 'No such queue entry';
                        break;
                    case 'NotEnoughPrivileges':
                        reply.code(403);
                        error = 'Not enough privileges';
                        break;
                    case 'SendTimeTooLate':
                        reply.code(400);
                        error = `Delivery time can not be later than ${queueResponse.maxSendTime.toISOString()}`;
                        break;
                    default:
                        // some of the queue entries are already being delivered
                        reply.code(409);
                        error = 'Message is already being delivered';
                }

                return reply.send({ success: false, error, code: queueResponse.code });
            }

            let storedUpdated = 0;
            if (queueResponse.dateUpdated) {
                // the queue entry is already rescheduled, so a failure here only leaves the stored copies stale
                try {
                    storedUpdated = await updateStoredOutboundDate(user, queueId, sendTime);
                } catch (err) {
                    return reply.code(500).send({
                        error: err.message,
                        code: err.code || 'InternalDatabaseError'
                    });
                }
            }

            server.loggelf({
                short_message: '[QUEUE] update',
                _mail_action: 'update_queued',
                _user: user.toString(),
                _queue_id: queueId,
                _send_time: sendTime.toISOString(),
                _queue_entries: queueResponse.updated,
                _stored_messages: storedUpdated,
                _sess: values.sess,
                _ip: values.ip
            });

            return reply.send({ ...queueResponse, sendTime, storedUpdated });
        }
    });

    server.route({
        method: 'DELETE',
        url: '/users/:user/outbound/:queueId',
        schema: {
            summary: 'Delete an outbound message',
            description: 'You can delete outbound emails that are still in queue. Queue ID can be found from the `outbound` property of a stored email.',
            tags: ['Messages']
        },
        config: {
            name: 'deleteOutboundMessage',
            validationObjs: {
                requestBody: {},
                queryParams: {
                    sess: sessSchema,
                    ip: sessIPSchema
                },
                pathParams: {
                    user: userId,
                    queueId: queueIdSchema('Outbound queue ID of the message', { wdRequired: true })
                },
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'SuccessResponse',
                            additionalProperties: true,
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                queueId: { type: 'string', description: 'Outbound queue ID' },
                                deleted: { type: 'number', description: 'Count of deleted queue entries' },
                                code: { type: 'string', description: 'Error code if the request failed' }
                            },
                            required: ['success']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).deleteOwn('messages'));
            } else {
                req.validate(roles.can(req.role).deleteAny('messages'));
            }

            let user = new ObjectId(values.user);
            let queueId = values.queueId;

            let response = await maildrop.removeFromQueue(queueId, user);
            if (response && response.success === false) {
                if (response.code === 'NotEnoughPrivileges') {
                    // same answer as updateOutboundMessage gives for an entry of another user
                    return reply.code(403).send({
                        error: 'Not enough privileges',
                        code: response.code
                    });
                }
                return reply.code(404).send({
                    error: 'Queue entry was not found',
                    code: response.code
                });
            }

            return reply.send(response);
        }
    });

    server.route({
        method: 'GET',
        url: '/users/:user/archived/messages',
        schema: {
            summary: 'List archived messages',
            description: 'Lists archived (recently deleted) messages for the user. Drafts deleted directly are not archived.',
            tags: ['Archive']
        },
        config: {
            name: 'getArchivedMessages',
            allowUnknown: true,
            validationObjs: {
                pathParams: {
                    user: userId
                },
                queryParams: {
                    metaData: { $ref: 'wd:boolean', default: false, description: 'If true, then includes metaData in the response' },
                    limit: { $ref: 'wd:pageLimit', wdEmpty: true },
                    next: nextPageCursorSchema,
                    previous: previousPageCursorSchema,
                    // Joi.any().allow('asc', 'desc'): any value passes, non-'asc' sorts descending
                    order: { default: 'desc', wdEmpty: true, description: 'Ordering of the records by insert date' },
                    threadCounters: {
                        $ref: 'wd:boolean',
                        default: false,
                        description: 'If true, then includes threadMessageCount in the response. Counters come with some overhead'
                    },
                    includeHeaders: {
                        $ref: 'wd:boolean',
                        default: false,
                        description:
                            'If true, then includes all message headers in the response. If false, then includes only From, Sender, To, Cc, Bcc, Content-Type and References headers'
                    },
                    sess: sessSchema,
                    ip: sessIPSchema
                },
                requestBody: {},
                response: {
                    200: {
                        description: 'Success',
                        model: messageListingResponse('GetArchivedMessagesResponse', archivedMessageListingItemResponse)
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).readOwn('messages'));
            } else {
                req.validate(roles.can(req.role).readAny('messages'));
            }

            let user = new ObjectId(values.user);
            let limit = values.limit;
            let threadCounters = values.threadCounters;
            let pageNext = values.next;
            let pagePrevious = values.previous;
            let sortAscending = values.order === 'asc';

            const includeHeaders = values.includeHeaders;

            let total = await db.database.collection('archived').countDocuments({ user });
            const projection = getMessageListingProjection(values.metaData, includeHeaders);

            let opts = {
                limit,
                query: { user },
                fields: projection,
                findOptions: { maxTimeMS: consts.DB_MAX_TIME_MESSAGES },
                paginatedField: '_id',
                sortAscending
            };

            if (pageNext) {
                opts.next = pageNext;
            }
            if (pagePrevious) {
                opts.previous = pagePrevious;
            }

            let listingWrapper;
            try {
                listingWrapper = await mongopagingFindWrapper(db.database.collection('archived'), opts);
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }

            if (threadCounters) {
                listingWrapper.listing.results = await addThreadCountersToMessageList(user, listingWrapper.listing.results, {
                    collection: 'archived'
                });
            }

            await applyBimiToListing(listingWrapper.listing.results);
            await attachLabelNames(db.database, user, listingWrapper.listing.results);

            let response = {
                success: true,
                total,
                page: listingWrapper.page,
                previousCursor: listingWrapper.previousCursor,
                nextCursor: listingWrapper.nextCursor,
                results: (listingWrapper.listing.results || [])
                    .map(m => {
                        // prepare message for output
                        m.uid = m._id;
                        return m;
                    })
                    .map(entry => formatMessageListing(entry, includeHeaders))
            };

            return reply.send(response);
        }
    });

    server.route({
        method: 'POST',
        url: '/users/:user/archived/restore',
        schema: {
            summary: 'Restore archived messages by date range',
            description:
                'Initiates a restore task to move archived messages within the specified date range back to the mailboxes the messages were deleted from. If a target mailbox does not exist, then the messages are moved to INBOX.',
            tags: ['Archive']
        },
        config: {
            name: 'restoreMessages',
            validationObjs: {
                pathParams: {
                    user: userId
                },
                requestBody: {
                    start: { wdType: 'date', wdInstanceof: 'Date', wdRequired: true, description: 'Datestring' },
                    end: { wdType: 'date', wdInstanceof: 'Date', wdRequired: true, description: 'Datestring' },
                    sess: sessSchema,
                    ip: sessIPSchema
                },
                queryParams: {},
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'RestoreMessagesResponse',
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                task: { type: 'string', description: 'Task ID' }
                            },
                            required: ['success', 'task']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).updateOwn('messages'));
            } else {
                req.validate(roles.can(req.role).updateAny('messages'));
            }

            let user = new ObjectId(values.user);
            let start = values.start;
            let end = values.end;

            let userData;
            try {
                userData = await db.users.collection('users').findOne(
                    {
                        _id: user
                    },
                    {
                        projection: {
                            _id: true
                        }
                    }
                );
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }

            if (!userData) {
                return reply.code(404).send({
                    error: 'This user does not exist',
                    code: 'UserNotFound'
                });
            }

            let task;
            try {
                task = await taskHandler.add('restore', { user, start, end });
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }

            return reply.send({
                success: true,
                task
            });
        }
    });

    server.route({
        method: 'POST',
        url: '/users/:user/archived/messages/:message/restore',
        schema: {
            summary: 'Restore an archived message',
            description: 'Restores one archived message to its original mailbox, or to the specified target mailbox if provided.',
            tags: ['Archive']
        },
        config: {
            name: 'restoreMessage',
            validationObjs: {
                requestBody: {
                    mailbox: objectIdSchema('ID of the target Mailbox. If not set then original mailbox is used.'),
                    sess: sessSchema,
                    ip: sessIPSchema
                },
                queryParams: {},
                pathParams: {
                    user: userId,
                    // archived messages are identified by their archive
                    // ObjectId; the numeric uid schema used here before made
                    // every real archive id fail validation
                    message: objectIdSchema('Archived message ID', { wdRequired: true })
                },
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'RestoreMessageResponse',
                            additionalProperties: true,
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                mailbox: { type: 'string', description: 'Mailbox ID the message was moved to' },
                                id: { type: 'number', description: 'New ID for the Message' }
                            },
                            required: ['success']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).updateOwn('messages'));
            } else {
                req.validate(roles.can(req.role).updateAny('messages'));
            }

            let user = new ObjectId(values.user);
            let message = new ObjectId(values.message);
            let mailbox = values.mailbox ? new ObjectId(values.mailbox) : false;

            let messageData;
            try {
                messageData = await db.database.collection('archived').findOne({
                    // hash key: {user, _id}
                    user,
                    _id: message
                });
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }

            if (!messageData) {
                return reply.code(404).send({
                    error: 'This message does not exist',
                    code: 'MessageNotFound'
                });
            }

            messageData.mailbox = mailbox || messageData.mailbox;
            delete messageData.archived;
            delete messageData.exp;
            delete messageData.rdate;

            let response = await messageHandler.putAsync(messageData);
            if (!response) {
                return reply.code(500).send({
                    error: 'Failed to restore message',
                    code: 'InternalError'
                });
            }

            try {
                await db.users.collection('users').updateOne(
                    {
                        _id: messageData.user
                    },
                    {
                        $inc: {
                            storageUsed: messageData.size
                        }
                    }
                );
            } catch (err) {
                log.error('API', 'action=restore message=%s error=%s', messageData._id, 'Failed to update user quota. ' + err.message);
            }

            try {
                await db.database.collection('archived').deleteOne({
                    // hash key: {user, _id}
                    user,
                    _id: messageData._id
                });
            } catch (err) {
                // ignore
            }

            return reply.send({
                success: true,
                mailbox: response.mailbox,
                id: response.uid
            });
        }
    });

    async function getFilteredMessageCount(filter) {
        if (Object.keys(filter).length === 1 && filter.mailbox) {
            // Try to use cached value to get the count
            return await getMailboxCounter(db, filter.mailbox);
        }

        return await db.database.collection('messages').countDocuments(filter);
    }

    async function getReferencedMessage(userData, options) {
        if (!options.reference) {
            return false;
        }

        let query = {};
        if (typeof options.reference === 'object') {
            query.mailbox = new ObjectId(options.reference.mailbox);
            query.uid = options.reference.id;
        } else {
            return false;
        }

        query.user = userData._id;

        let userAddresses = await db.users.collection('addresses').find({ user: userData._id }).toArray();
        userAddresses = userAddresses.map(address => address.addrview);

        let messageData = await db.database.collection('messages').findOne(query, {
            projection: {
                attachments: true,
                'mimeTree.attachmentMap': true,
                'mimeTree.parsedHeader': true,
                thread: true
            }
        });

        if (!messageData) {
            return false;
        }

        let headers = (messageData && messageData.mimeTree && messageData.mimeTree.parsedHeader) || {};

        let subject = headers.subject || '';
        try {
            subject = libmime.decodeWords(subject).trim();
        } catch (E) {
            // failed to parse value
        }

        if (!/^\w+: /.test(subject)) {
            subject = ((options.reference.action === 'forward' ? 'Fwd' : 'Re') + ': ' + subject).trim();
        }

        let sender = headers['reply-to'] || headers.from || headers.sender;
        let replyTo = [];
        let replyCc = [];
        let uniqueRecipients = new Set();

        let checkAddress = (target, addr) => {
            let addrview = tools.normalizeAddress(addr.address, false, { removeLabel: true, removeDots: true });
            if (!userAddresses.includes(addrview) && !uniqueRecipients.has(addrview)) {
                uniqueRecipients.add(addrview);
                if (addr.name) {
                    try {
                        addr.name = libmime.decodeWords(addr.name).trim();
                    } catch (E) {
                        // failed to parse value
                    }
                }
                target.push(addr);
            }
        };

        [].concat(sender || {}).forEach(addr => checkAddress(replyTo, addr));

        if (options.reference.action === 'replyAll') {
            [].concat(headers.to || []).forEach(addr => {
                let walk = addr => {
                    if (addr.address) {
                        checkAddress(replyTo, addr);
                    } else if (addr.group) {
                        addr.group.forEach(walk);
                    }
                };
                walk(addr);
            });
            [].concat(headers.cc || []).forEach(addr => {
                let walk = addr => {
                    if (addr.address) {
                        checkAddress(replyCc, addr);
                    } else if (addr.group) {
                        addr.group.forEach(walk);
                    }
                };
                walk(addr);
            });
        }

        let messageId = (headers['message-id'] || '').trim();
        let references = (headers.references || '')
            .trim()
            .replace(/\s+/g, ' ')
            .split(' ')
            .filter(mid => mid);

        if (messageId && !references.includes(messageId)) {
            references.unshift(messageId);
        }

        if (references.length > 50) {
            references = references.slice(0, 50);
        }

        let attachments = false;
        if (options.reference.attachments && messageData.attachments && messageData.attachments.length) {
            // load attachments as well
            for (let attachment of messageData.attachments) {
                if (!attachment || attachment.related) {
                    // skip embedded images
                    continue;
                }
                if (Array.isArray(options.reference.attachments) && !options.reference.attachments.includes(attachment.id)) {
                    // skip attachments not listed in the API call
                    continue;
                }

                try {
                    let attachmentId = messageData.mimeTree.attachmentMap && messageData.mimeTree.attachmentMap[attachment.id];
                    let content = await fetchAttachment(attachmentId);
                    if (!attachments) {
                        attachments = [];
                    }
                    attachments.push({
                        content,
                        filename: attachment.filename,
                        contentType: attachment.contentType
                    });
                } catch (err) {
                    // ignore
                }
            }
        }

        return {
            replyTo,
            replyCc,
            subject,
            thread: messageData.thread,
            inReplyTo: messageId,
            references: references.join(' '),
            attachments
        };
    }

    async function fetchAttachment(attachmentId) {
        let attachmentData = await messageHandler.attachmentStorage.get(attachmentId);

        let decode = true;

        if (attachmentData.metadata.decoded) {
            attachmentData.metadata.decoded = false;
            decode = false;
        }

        let decoder;
        if (decode && attachmentData.transferEncoding === 'base64') {
            decoder = new libbase64.Decoder();
        } else if (decode && attachmentData.transferEncoding === 'quoted-printable') {
            decoder = new libqp.Decoder();
        }

        let chunks = [];
        let chunklen = 0;
        let collector = new Writable({
            write(chunk, encoding, done) {
                chunks.push(chunk);
                chunklen += chunk.length;
                done();
            }
        });

        // a damaged payload must not end up in a new message as a short attachment
        await pipelinePromise(
            [messageHandler.attachmentStorage.createReadStream(attachmentId, attachmentData), storedLengthCheck(attachmentData), decoder, collector].filter(
                Boolean
            )
        ).catch(err => {
            log.error('API', 'attachment=%s error=%s', attachmentId, err.message);
            throw err;
        });

        return Buffer.concat(chunks, chunklen);
    }

    async function validateFromAddress(userData, address) {
        if (!address || address === userData.address) {
            // using default address, ok
            return userData.address;
        }

        if (userData.fromWhitelist && userData.fromWhitelist.length) {
            if (
                userData.fromWhitelist.some(addr => {
                    if (addr === address) {
                        return true;
                    }

                    if (addr.charAt(0) === '*' && address.endsWith(addr.substr(1))) {
                        return true;
                    }

                    if (addr.charAt(addr.length - 1) === '*' && address.indexOf(addr.substr(0, addr.length - 1)) === 0) {
                        return true;
                    }

                    return false;
                })
            ) {
                // whitelisted address
                return address;
            }
        }

        let resolvedUser = await userHandler.asyncGet(address, false);

        if (!resolvedUser || resolvedUser._id.toString() !== userData._id.toString()) {
            return userData.address;
        }

        return address;
    }

    async function submitMessage(userData, envelope, sendTime, stream, options) {
        options = options || {};

        let settings = await settingsHandler.getMulti(['const:max:recipients']);
        let maxRecipients = Number(userData.recipients) || config.maxRecipients || settings['const:max:recipients'];

        // push message to outbound queue
        let queued = await maildrop.pushStream(
            {
                user: userData._id,
                userEmail: userData.address,
                reason: 'submit',
                from: envelope.from,
                to: envelope.to,
                sendTime,
                origin: options.origin || options.ip,
                passwordType: 'master',
                runPlugins: true,
                mtaRelay: userData.mtaRelay || false
            },
            stream
        );

        // Update counters only after message has been successfully sent and not rejected.
        // The message is already queued, so a counter failure is logged but not reported
        try {
            await messageHandler.counters.asyncTTLCounter('wdr:' + userData._id.toString(), envelope.to.length, maxRecipients, false);
        } catch (err) {
            log.error('API', 'Failed to update recipient counter user=%s error=%s', userData._id, err.message);
        }

        // Update addressregister - output can be ignored as it is not an important operation
        messageHandler
            .updateAddressRegister(
                userData._id,
                envelope.to.map(el => ({ address: el })) // envelope.to is an array of raw "to" address strings
            )
            .catch(err => log.error('API', 'Failed to update address register user=%s error=%s', userData._id, err.message));

        return queued.id;
    }
};

function leftPad(val, chr, len) {
    return chr.repeat(len - val.toString().length) + val;
}

function formatMessageListing(messageData, includeHeaders) {
    let parsedHeader = (messageData.mimeTree && messageData.mimeTree.parsedHeader) || {};

    if (includeHeaders === true) {
        includeHeaders = Object.keys(parsedHeader);
    }

    includeHeaders = []
        .concat(includeHeaders || [])
        .map(entry => {
            if (typeof entry !== 'string') {
                return false;
            }
            return entry.toLowerCase().trim();
        })
        .filter(entry => entry);

    let from = parsedHeader.from ||
        parsedHeader.sender || [
            {
                name: '',
                address: (messageData.meta && messageData.meta.from) || ''
            }
        ];

    let to = [].concat(parsedHeader.to || []);
    let cc = [].concat(parsedHeader.cc || []);
    let bcc = [].concat(parsedHeader.bcc || []);

    tools.decodeAddresses(from);
    tools.decodeAddresses(to);
    tools.decodeAddresses(cc);
    tools.decodeAddresses(bcc);

    let response = {
        id: messageData.uid,
        mailbox: messageData.mailbox,
        thread: messageData.thread,
        threadMessageCount: messageData.threadMessageCount,
        hasDrafts: messageData.hasDrafts,
        from: from && from[0],
        to,
        cc,
        bcc,
        messageId: messageData.msgid,
        subject: messageData.subject,
        date: messageData.hdate ? messageData.hdate.toISOString() : null,
        idate: messageData.idate ? messageData.idate.toISOString() : null,
        intro: messageData.intro,
        attachments: !!messageData.ha,
        attachmentsList: (messageData.attachments || []).map(attachmentData => {
            let hash = messageData.mimeTree && messageData.mimeTree.attachmentMap && messageData.mimeTree.attachmentMap[attachmentData.id];
            if (!hash) {
                return attachmentData;
            }
            return Object.assign({ hash: hash.toString('hex') }, attachmentData);
        }),
        size: messageData.size,
        seen: !messageData.unseen,
        deleted: !messageData.undeleted,
        flagged: messageData.flagged,
        draft: messageData.draft,
        answered: messageData.flags.includes('\\Answered') && !messageData.flags.includes('$Forwarded'),
        forwarded: messageData.flags.includes('$Forwarded'),
        labels: messageData.labelNames || [],
        references: (parsedHeader.references || '')
            .toString()
            .split(/\s+/)
            .filter(ref => ref),
        bimi: messageData.bimi
    };

    if (includeHeaders.length) {
        response.headers = {};
        for (let headerKey of includeHeaders) {
            if (parsedHeader[headerKey]) {
                response.headers[headerKey] = parsedHeader[headerKey];
            }
        }
    }

    if (messageData.meta && 'custom' in messageData.meta) {
        response.metaData = tools.formatMetaData(messageData.meta.custom);
    }

    let parsedContentType = parsedHeader['content-type'];
    if (parsedContentType) {
        response.contentType = {
            value: parsedContentType.value
        };
        if (parsedContentType.hasParams) {
            response.contentType.params = parsedContentType.params;
        }

        if (isEncryptedContentType(parsedContentType)) {
            response.encrypted = true;
        }
    }

    return response;
}

async function getCompiledMessage(data, options) {
    options = options || {};
    let compiler = new MailComposer(data);
    let compiled = compiler.compile();
    if (options.isDraft) {
        compiled.keepBcc = true;
    }
    return await buffer(compiled.createReadStream());
}

function parseAddresses(data) {
    let addresses = new Set();
    let walk = list => {
        if (typeof list === 'string') {
            list = [{ address: list }];
        }
        [].concat(list || []).forEach(item => {
            if (item.address) {
                addresses.add(item.address);
            }
            if (item.group) {
                walk(item.group);
            }
        });
    };
    walk([].concat(data || []));
    return Array.from(addresses);
}

function getAttachmentCharset(mimeTree, attachmentId) {
    if (mimeTree.attachmentId && mimeTree.attachmentId === attachmentId) {
        // current mimeTree (sub)object has the attachmentId field, and it is the one we search
        // get the parsedHeader -> content-type -> params -> charset

        return [mimeTree.parsedHeader['content-type']?.params?.charset || 'UTF-8', true];
    } else if (mimeTree.childNodes) {
        // current mimetree (sub)object does not have the attachmentId field and it is not equal to the one we search
        // loop childNodes
        let charset;
        for (const childNode of Object.values(mimeTree.childNodes)) {
            charset = getAttachmentCharset(childNode, attachmentId);
            if (charset[1] === true) {
                // actually found the charset, early return
                return charset;
            }
        }
    }

    return ['UTF-8', false];
}

function getAttachmentContentDisposition(mimeTree, attachmentId) {
    if (mimeTree.attachmentId && mimeTree.attachmentId === attachmentId) {
        // current mimeTree (sub)object has the attachmentId field, and it is the one we search
        // return the original unfolded Content-Disposition header value if it exists

        for (let header of [].concat(mimeTree.header || [])) {
            if (/^content-disposition\s*:/i.test(header)) {
                return [unfoldHeader(header.replace(/^content-disposition\s*:/i, '')).trim(), true];
            }
        }

        return [false, true];
    } else if (mimeTree.childNodes) {
        // current mimetree (sub)object does not have the attachmentId field and it is not equal to the one we search
        // loop childNodes
        let contentDisposition;
        for (const childNode of Object.values(mimeTree.childNodes)) {
            contentDisposition = getAttachmentContentDisposition(childNode, attachmentId);
            if (contentDisposition[1] === true) {
                // actually found the content disposition, early return
                return contentDisposition;
            }
        }
    }

    return [false, false];
}
