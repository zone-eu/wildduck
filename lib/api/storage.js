'use strict';

const log = require('npmlog');
const { objectIdSchema } = require('../schemas/json-schemas');
const ObjectId = require('mongodb').ObjectId;
const tools = require('../tools');
const roles = require('../roles');
const consts = require('../consts');
const { createApiDownloadLimiter } = require('../api-download');
const { pipeline } = require('stream');
const { mongopagingFindWrapper } = require('../mongopaging-find-wrapper');

const fileIdParam = objectIdSchema('ID of the File', { wdRequired: true });

const optionalShortString = description => ({
    type: 'string',
    maxLength: 255,
    minLength: 1,
    wdEmpty: true,
    description
});

module.exports = (db, server, storageHandler) => {
    const prepareApiDownload = createApiDownloadLimiter(db);
    server.route({
        method: 'POST',
        url: '/users/:user/storage',
        schema: {
            summary: 'Upload a file',
            description: 'Uploads a file to the storage, to be linked from a draft as an attachment.',
            tags: ['Storage']
        },
        config: {
            name: 'uploadFile',
            rawBodyParam: 'content',
            validationObjs: {
                requestBody: {
                    filename: optionalShortString('Name of the file'),
                    contentType: optionalShortString('MIME type of the file. Is detected from the file name by default'),
                    encoding: {
                        type: 'string',
                        enum: ['base64'],
                        wdEmpty: true,
                        description: 'Encoding of the file content. Useful if you want to upload the file in base64 encoded format. Valid option "base64"'
                    },

                    content: {
                        wdType: 'binary',
                        wdInstanceof: 'Buffer',
                        wdMaxBytes: consts.MAX_ALLOWED_MESSAGE_SIZE,
                        wdEmpty: true,
                        wdRequired: true,
                        description: 'File content in binary'
                    },
                    cid: optionalShortString('content ID'),

                    sess: { $ref: 'wd:sess' },
                    ip: { $ref: 'wd:ip' }
                },
                queryParams: {},
                pathParams: {
                    user: { $ref: 'wd:userId' }
                },
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'UploadFileResponse',
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                id: { type: 'string', description: 'File ID' }
                            },
                            required: ['success', 'id']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).createOwn('storage'));
            } else {
                req.validate(roles.can(req.role).createAny('storage'));
            }

            let user = new ObjectId(values.user);

            let userData;
            try {
                userData = await db.users.collection('users').findOne(
                    {
                        _id: user
                    },
                    {
                        projection: {
                            address: true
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

            let id = await storageHandler.add(user, values);

            return reply.send({
                success: !!id,
                id
            });
        }
    });

    server.route({
        method: 'GET',
        url: '/users/:user/storage',
        schema: {
            summary: 'List stored files',
            description: 'Lists the files the user has uploaded to the storage.',
            tags: ['Storage']
        },
        config: {
            name: 'getFiles',
            allowUnknown: true,
            validationObjs: {
                requestBody: {},
                queryParams: {
                    query: {
                        type: 'string',
                        maxLength: 255,
                        minLength: 1,
                        wdTrim: true,
                        wdEmpty: true,
                        description: 'partial match of a filename'
                    },
                    limit: { $ref: 'wd:pageLimit' },
                    next: { $ref: 'wd:cursor', description: 'Cursor value for next page, retrieved from nextCursor response value' },
                    previous: { $ref: 'wd:cursor', description: 'Cursor value for previous page, retrieved from previousCursor response value' },
                    sess: { $ref: 'wd:sess' },
                    ip: { $ref: 'wd:ip' }
                },
                pathParams: {
                    user: { $ref: 'wd:userId' }
                },
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'GetFilesResponse',
                            properties: {
                                success: { $ref: 'wd:successRes' },
                                query: { type: 'string', description: 'Additional query string' },
                                total: { $ref: 'wd:totalRes' },
                                page: { $ref: 'wd:pageRes' },
                                previousCursor: { $ref: 'wd:previousCursorRes' },
                                nextCursor: { $ref: 'wd:nextCursorRes' },
                                results: {
                                    type: 'array',
                                    description: 'File listing',
                                    items: {
                                        type: 'object',
                                        title: 'GetFilesResult',
                                        properties: {
                                            id: { type: 'string', description: 'File ID' },
                                            filename: { type: 'string', description: 'Filename' },
                                            contentType: { type: 'string', description: 'Content-Type of the file' },
                                            cid: { type: 'string', description: 'Content ID' },
                                            size: { type: 'number', description: 'File size' },
                                            created: { type: 'string', format: 'date-time', description: 'Created datestring' },
                                            md5: { type: 'string', description: 'md5 hash' }
                                        },
                                        required: ['id', 'size', 'created']
                                    }
                                }
                            },
                            required: ['success', 'total', 'page', 'previousCursor', 'nextCursor', 'results']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).readOwn('storage'));
            } else {
                req.validate(roles.can(req.role).readAny('storage'));
            }

            let user = new ObjectId(values.user);

            let userData;
            try {
                userData = await db.users.collection('users').findOne(
                    {
                        _id: user
                    },
                    {
                        projection: {
                            address: true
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

            let query = values.query;
            let limit = values.limit;
            let pageNext = values.next;
            let pagePrevious = values.previous;

            // temporary uploads (JMAP, metadata.expires) are not storage files
            let filter = (query && {
                'metadata.user': user,
                'metadata.expires': { $exists: false },
                filename: {
                    $regex: tools.escapeRegexStr(query),
                    $options: ''
                }
            }) || {
                'metadata.user': user,
                'metadata.expires': { $exists: false }
            };

            let total = await db.gridfs.collection('storage.files').countDocuments(filter);

            let opts = {
                limit,
                query: filter,
                paginatedField: 'filename',
                sortAscending: true
            };

            if (pageNext) {
                opts.next = pageNext;
            }
            if (pagePrevious) {
                opts.previous = pagePrevious;
            }

            let listingWrapper;
            try {
                listingWrapper = await mongopagingFindWrapper(db.gridfs.collection('storage.files'), opts);
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }

            let response = {
                success: true,
                query,
                total,
                page: listingWrapper.page,
                previousCursor: listingWrapper.previousCursor,
                nextCursor: listingWrapper.nextCursor,
                results: (listingWrapper.listing.results || []).map(fileData => ({
                    id: fileData._id.toString(),
                    filename: fileData.filename || undefined,
                    contentType: fileData.metadata?.contentType || fileData.contentType || undefined,
                    cid: fileData.metadata?.cid,
                    size: fileData.length,
                    created: fileData.uploadDate.toISOString(),
                    md5: fileData.md5
                }))
            };

            return reply.send(response);
        }
    });

    server.route({
        method: 'DELETE',
        url: '/users/:user/storage/:file',
        schema: {
            summary: 'Delete a file',
            description: 'Deletes a file from the storage.',
            tags: ['Storage']
        },
        config: {
            name: 'deleteFile',
            validationObjs: {
                requestBody: {},
                queryParams: {
                    sess: { $ref: 'wd:sess' },
                    ip: { $ref: 'wd:ip' }
                },
                pathParams: {
                    user: { $ref: 'wd:userId' },
                    file: fileIdParam
                },
                response: {
                    200: {
                        description: 'Success',
                        model: {
                            type: 'object',
                            title: 'SuccessResponse',
                            properties: { success: { $ref: 'wd:successRes' } },
                            required: ['success']
                        }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            let user = new ObjectId(values.user);

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).deleteOwn('storage'));
            } else {
                req.validate(roles.can(req.role).deleteAny('storage'));
            }

            let file = new ObjectId(values.file);
            try {
                await storageHandler.delete(user, file);
            } catch (err) {
                log.error('API', 'STORAGEDELFAIL user=%s file=%s error=%s', user, file, err.message);
                throw err;
            }

            return reply.send({
                success: true
            });
        }
    });

    server.route({
        method: 'GET',
        url: '/users/:user/storage/:file',
        schema: {
            summary: 'Download a file',
            description: 'Returns stored file contents in binary form',
            tags: ['Storage']
        },
        config: {
            name: 'getFile',
            // the restify-era handler never called res.charSet()
            charset: false,
            validationObjs: {
                requestBody: {},
                queryParams: {},
                pathParams: {
                    user: { $ref: 'wd:userId' },
                    file: fileIdParam
                },
                response: {
                    200: {
                        description: 'Success',
                        content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary', description: 'File contents' } } }
                    }
                }
            }
        },
        async handler(req, reply) {
            const values = req.params;

            // permissions check
            if (req.user && req.user === values.user) {
                req.validate(roles.can(req.role).readOwn('storage'));
            } else {
                req.validate(roles.can(req.role).readAny('storage'));
            }

            let user = new ObjectId(values.user);
            let file = new ObjectId(values.file);

            let fileData;
            try {
                fileData = await db.gridfs.collection('storage.files').findOne({
                    _id: file,
                    'metadata.user': user,
                    'metadata.expires': { $exists: false }
                });
            } catch (err) {
                return reply.code(500).send({
                    error: 'MongoDB Error: ' + err.message,
                    code: 'InternalDatabaseError'
                });
            }

            if (!fileData) {
                return reply.code(404).send({
                    error: 'This file does not exist',
                    code: 'FileNotFound'
                });
            }

            const downloadLimiter = await prepareApiDownload(user, fileData.length);

            reply.header('Content-Type', fileData.metadata?.contentType || fileData.contentType || 'application/octet-stream');

            let stream = storageHandler.gridstore.openDownloadStream(file);
            // the driver only closes its cursor on abort(), also when the client goes away mid-download
            reply.raw.once('close', () => {
                if (!stream.readableEnded) {
                    stream.abort().catch(() => false);
                }
            });

            stream.once('error', err => {
                log.error('API', 'STORAGEFAIL user=%s file=%s error=%s', user, file, err.message);
            });

            const output = pipeline(stream, downloadLimiter, err => {
                if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
                    log.error('API', 'STORAGEFAIL user=%s file=%s error=%s', user, file, err.message);
                }
                if (!stream.readableEnded) {
                    stream.abort().catch(() => false);
                }
            });
            return reply.send(output);
        }
    });
};
