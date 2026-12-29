'use strict';

const fastify = require('fastify');
const qs = require('qs');
const log = require('npmlog');
const metrics = require('../metrics');

// shared plumbing for the two Fastify entry points (api.js and the
// standalone ACME agent in acme.js): both must present the exact same
// surface, so the pieces live here instead of being copied between the files

// shared fastify constructor options; router options and request logging
// control must not be top-level options: fastify 5 deprecates them there
// (FSTDEP022/FSTDEP023) and fastify 6 silently ignores them
const baseServerOptions = () => ({
    exposeHeadRoutes: false,
    routerOptions: {
        maxParamLength: 196,
        // restify parsed query strings with qs and allowDots
        querystringParser: str => qs.parse(str, { allowDots: true })
    },
    // servers log through Fastify's built-in pino JSON logger; request and
    // response logging is done by the hooks in this module
    logger: { level: 'warn' },
    logController: new fastify.LogController({ disableRequestLogging: true })
});

const maskUrl = url => (url || '').replace(/(accessToken=)[^&]+/g, '$1xxxxxx');

// params for the logging hooks: the merged (and once validated, the validated)
// object for API routes, the bare query string for infra routes that never run
// validation
const requestParams = request => (request.rawParams ? request.params : request.query) || {};

/**
 * HTTP status an error names, or 0 when it names none.
 *
 * `responseCode` is what handlers and the IMAP error mapping set; fastify's own
 * errors (FST_ERR_* and serialization failures) carry `statusCode` instead.
 * With clientOnly a 5xx is ignored, so a server fault raised before any handler
 * ran is reported as unhandled instead of being passed through as-is.
 */
const statusFromError = (err, { clientOnly = false } = {}) => {
    if (err.responseCode) {
        return err.responseCode;
    }
    if (!Number.isInteger(err.statusCode) || err.statusCode < 400) {
        return 0;
    }
    return clientOnly && err.statusCode >= 500 ? 0 : err.statusCode;
};

// throws when a permission check fails; exposed to handlers as req.validate
function validatePermission(permission) {
    if (!permission.granted) {
        const err = new Error('Not enough privileges');
        err.responseCode = 403;
        err.code = 'MissingPrivileges';
        throw err;
    }
}

// request state shared by the auth hook, validation, handlers and the
// logging hooks. All request-scoped values default to null/false and are
// assigned per request.
const attachRequestDecorations = app => {
    app.decorateRequest('user', null);
    app.decorateRequest('userData', null);
    app.decorateRequest('role', null);
    app.decorateRequest('accessToken', null);
    app.decorateRequest('validate', validatePermission);
    // pre-validation view of the merged params (key-presence checks)
    app.decorateRequest('rawParams', null);
    // route skips the access token check
    app.decorateRequest('wdIsPublic', false);
    // validation passed, the request reached handler code: thrown errors get
    // the handler error contract instead of the infra {code, message} shape
    app.decorateRequest('wdValidated', false);
};

// wdResponseBody carries the reply body object to the Gelf logging hook,
// wdContentType pins an exact content type applied in the onSend hook
// (fastify force-appends a charset to bare application/json)
const attachReplyDecorations = app => {
    app.decorateReply('wdResponseBody', null);
    app.decorateReply('wdContentType', null);
};

// preSerialization: runs for every object payload right before it is
// serialized, whether sent from a handler, a hook or the error handler
const attachPayloadStash = app => {
    app.addHook('preSerialization', async (request, reply, payload) => {
        if (payload && typeof payload === 'object') {
            // the Gelf logging hook reads the body object (the restify
            // implementation logged from within its JSON formatter)
            reply.wdResponseBody = payload;
            if ('error' in payload && payload.success === undefined) {
                if (reply.statusCode >= 500 && typeof payload.code !== 'string') {
                    // a server fault reported by handler code that had no
                    // code of its own, a raw database error for example
                    payload.code = 'InternalError';
                }
                // legacy inline error bodies ({error, code}, sometimes with a
                // 200 status) predate the response schemas; serialize them
                // verbatim instead of letting fast-json-stringify reject them
                // over missing required keys
                reply.serializer(body => JSON.stringify(body));
            }
        }
        return payload;
    });
};

// server header on every response plus the JSON content-type policy:
// an explicitly pinned wdContentType always wins; otherwise JSON replies
// carry charset=utf-8 unless the route opts out with config.charset = false
// (routes that never called res.charSet in the restify era)
const attachResponseHeaders = (app, serverName) => {
    app.addHook('onSend', async (request, reply, payload) => {
        reply.header('server', serverName);
        if (reply.wdContentType) {
            reply.header('content-type', reply.wdContentType);
            return payload;
        }
        const contentType = reply.getHeader('content-type');
        if (typeof contentType === 'string' && contentType.startsWith('application/json')) {
            const config = request.routeOptions && request.routeOptions.config;
            reply.header('content-type', config && config.charset === false ? 'application/json' : 'application/json; charset=utf-8');
        }
        return payload;
    });
};

// HTTP access log line (previously restify-logger)
const accessLogLine = (request, reply, includeUser, statusCode) => {
    const params = requestParams(request);
    const userIp = ((params && params.ip) || '').toString().substr(0, 40) || '-';
    const userSess = (params && params.sess) || '-';
    const user = (includeUser && request.user && request.user.toString()) || '-';
    return `${request.raw.socket.remoteAddress} ${user} [${userIp}/${userSess}] ${request.method} ${maskUrl(request.url)} ${statusCode} ${Math.round(
        reply.elapsedTime
    )}ms`;
};

/**
 * Access log line and request metric, emitted once per reply.
 *
 * Normally that happens in onResponse. Handlers that hijack the response get
 * `server.beginRawResponse(req, reply, status, headers)`: hijacking skips the
 * reply hooks entirely for a client that disconnects mid-stream, while a
 * hijacked response that ends normally still reaches onResponse, so both
 * paths funnel through the same emit-once guard.
 */
const attachAccessLog = (app, logTag, { includeUser = false, serverName } = {}) => {
    const emit = (request, reply, statusCode) => {
        if (reply.wdLogged) {
            return;
        }
        reply.wdLogged = true;

        log.http(logTag, accessLogLine(request, reply, includeUser, statusCode));

        const route = (request.routeOptions && request.routeOptions.url) || 'unknown';
        if (metrics.enabled) {
            metrics.recordApiRequest(request.method, route, statusCode, reply.elapsedTime / 1000);
        }
    };

    app.decorateReply('wdLogged', false);

    app.addHook('onResponse', async (request, reply) => emit(request, reply, reply.statusCode));

    app.decorate('beginRawResponse', (request, reply, statusCode, headers) => {
        reply.hijack();

        // headers accumulated on the reply (CORS, handler set) must survive
        reply.raw.writeHead(statusCode, Object.assign(serverName ? { server: serverName } : {}, reply.getHeaders(), headers || {}));
        reply.raw.once('close', () => emit(request, reply, statusCode));

        return reply.raw;
    });
};

/**
 * Global error handler.
 *
 * Two response shapes:
 *  - errors thrown by a route handler, meaning the request passed validation:
 *    {error, code?, ...details} with the IMAP error code mapping. The status
 *    stays untouched unless the error carries a responseCode, because some
 *    legacy paths answer 200 with an {error} body.
 *  - everything thrown before a handler runs (access token check, body
 *    parsing, param merging) plus anything unhandled: {code, message}. Errors
 *    that carry a responseCode are expected and answered without a charset
 *    parameter, the rest are logged as unhandled and answered 500.
 */
const attachErrorHandler = (app, logTag) => {
    app.setErrorHandler((err, request, reply) => {
        if (reply.sent || reply.raw.headersSent) {
            // response already on the wire (streaming), nothing to send
            log.error(logTag, 'Error after response started: %s', err.stack || err.message);
            return;
        }

        // A handler that had set up a download (attachment, file, raw source)
        // and failed before the first byte, most often because the payload
        // stream errored at once. Restify had written its headers by then and
        // only dropped the connection; here nothing is sent yet, so answer a
        // real error instead. The download headers must go: fastify refuses
        // to serialize an object for a non-JSON content type, and a
        // Content-Disposition would present the error body as the file.
        const contentType = reply.getHeader('content-type');
        if (typeof contentType === 'string' && !/\bjson\b/i.test(contentType)) {
            for (const header of ['content-length', 'content-disposition', 'content-transfer-encoding']) {
                reply.removeHeader(header);
            }
            reply.header('content-type', 'application/json; charset=utf-8');
            if (!statusFromError(err)) {
                err.responseCode = 500;
                err.code = err.code || 'InternalError';
            }
        }

        if (request.wdValidated) {
            const data = {
                error: err.formattedMessage || err.message
            };

            switch (err.code) {
                case 'ALREADYEXISTS':
                    err.responseCode = err.responseCode || 400;
                    err.code = 'MailboxExistsError';
                    break;
                case 'NONEXISTENT':
                    err.responseCode = err.responseCode || 404;
                    err.code = 'NoSuchMailbox';
                    break;
                case 'CANNOT':
                    err.responseCode = err.responseCode || 400;
                    err.code = 'DisallowedMailboxMethod';
                    break;
            }

            // an error without a status is a fault the handler did not
            // expect (a database outage, a bug): restify answered those with
            // 200, which reported the failure as a success
            reply.status(statusFromError(err) || 500);

            // driver errors carry numeric codes, the contract has strings
            data.code = typeof err.code === 'string' ? err.code : 'InternalError';

            metrics.recordApiError(request.method, (request.routeOptions && request.routeOptions.url) || 'unknown', err.code || err.responseCode || 'error');

            if (err.details && typeof err.details === 'object') {
                for (const key of Object.keys(err.details)) {
                    if (!data[key]) {
                        data[key] = err.details[key];
                    }
                }
            }

            const params = requestParams(request);
            log.http(
                'Error',
                `${request.method} ${request.url} sess=${(params && params.sess) || '-'} user=${request.user ? request.user : '-'} error=${JSON.stringify(
                    err.stack
                )}`
            );

            reply.wdContentType = 'application/json; charset=utf-8';
            return reply.send(data);
        }

        // before a handler ran, only a 4xx is a routine client error; anything
        // else is an unhandled server fault and is logged and answered as 500
        const status = statusFromError(err, { clientOnly: true });

        if (status) {
            // expected pre-handler rejection; these responses carry no charset
            reply.wdContentType = 'application/json';
        } else {
            log.error(logTag, 'Unhandled error: %s', err.stack || err.message);
        }

        reply.status(status || 500);
        return reply.send({
            code: (status && err.code) || 'InternalError',
            message: err.message
        });
    });
};

module.exports = {
    baseServerOptions,
    maskUrl,
    requestParams,
    attachRequestDecorations,
    attachReplyDecorations,
    attachPayloadStash,
    attachResponseHeaders,
    attachAccessLog,
    attachErrorHandler
};
