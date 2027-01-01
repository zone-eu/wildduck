'use strict';

const config = require('@zone-eu/wild-config');
const restify = require('restify');
const log = require('npmlog');
const logger = require('restify-logger');
const corsMiddleware = require('restify-cors-middleware2');
const UserHandler = require('./lib/user-handler');
const MailboxHandler = require('./lib/mailbox-handler');
const MessageHandler = require('./lib/message-handler');
const StorageHandler = require('./lib/storage-handler');
const AuditHandler = require('./lib/audit-handler');
const ImapNotifier = require('./lib/imap-notifier');
const db = require('./lib/db');
const certs = require('./lib/certs');
const tools = require('./lib/tools');
const consts = require('./lib/consts');
const crypto = require('crypto');
const Gelf = require('gelf');
const os = require('os');
const util = require('util');
const ObjectId = require('mongodb').ObjectId;
const tls = require('tls');
const Lock = require('ioredfour');
const Path = require('path');
const errors = require('restify-errors');
const { normalizeLoggelfMessage } = require('./lib/loggelf-message');
const ApnClient = require('./lib/apn-client');
const metrics = require('./lib/metrics');
const acmeRoutes = require('./lib/api/acme');
const usersRoutes = require('./lib/api/users');
const addressesRoutes = require('./lib/api/addresses');
const mailboxesRoutes = require('./lib/api/mailboxes');
const messagesRoutes = require('./lib/api/messages');
const storageRoutes = require('./lib/api/storage');
const filtersRoutes = require('./lib/api/filters');
const domainaccessRoutes = require('./lib/api/domainaccess');
const aspsRoutes = require('./lib/api/asps');
const totpRoutes = require('./lib/api/2fa/totp');
const custom2faRoutes = require('./lib/api/2fa/custom');
const webauthnRoutes = require('./lib/api/2fa/webauthn');
const updatesRoutes = require('./lib/api/updates');
const authRoutes = require('./lib/api/auth');
const autoreplyRoutes = require('./lib/api/autoreply');
const submitRoutes = require('./lib/api/submit');
const auditRoutes = require('./lib/api/audit');
const domainaliasRoutes = require('./lib/api/domainaliases');
const dkimRoutes = require('./lib/api/dkim');
const certsRoutes = require('./lib/api/certs');
const webhooksRoutes = require('./lib/api/webhooks');
const pushsubscriptionsRoutes = require('./lib/api/pushsubscriptions');
const settingsRoutes = require('./lib/api/settings');
const healthRoutes = require('./lib/api/health');
const mcpTokensRoutes = require('./lib/api/mcp-tokens');
const { SettingsHandler } = require('./lib/settings-handler');
const McpTokenHandler = require('./lib/mcp-token-handler');
const roles = require('./lib/roles');

// The only routes an MCP credential may reach, by route name and method. Read routes map to
// the resource whose field allowlist shapes the response. The sole non-read route revokes the
// credential that authenticated that same request.
const MCP_ROUTES = new Map([
    ['getuser', { method: 'GET', resource: 'users' }],
    ['getuseraddresses', { method: 'GET', resource: 'addresses' }],
    ['getmailboxes', { method: 'GET', resource: 'mailboxes' }],
    ['getmailbox', { method: 'GET', resource: 'mailboxes' }],
    ['getmessages', { method: 'GET', resource: 'messages' }],
    ['getmessage', { method: 'GET', resource: 'messages' }],
    ['searchmessages', { method: 'GET', resource: 'messages' }],
    ['invalidateaccesstoken', { method: 'DELETE' }]
]);

/**
 * Applies an access level's field allowlist to whatever a route is about to answer.
 *
 * config/roles.json is meant to be the single declaration of what an agent may see, so the
 * allowlist is enforced here, at the exit of the API, rather than in the MCP service that
 * usually calls it. A response filtered by the client would still have travelled: the
 * credential itself has to be bounded, whatever presents it. Most routes filter their own
 * output already, but the message and mailbox routes do not, and adding a filter call to each
 * of them would leave the next one to remember.
 *
 * The wrapper goes on `res.send` rather than on `res.json`, because restify's `json()` is a
 * content type plus a call to `send()`: wrapping the one they share leaves no second way out.
 * Only a successful JSON body is rewritten. An error body carries no resource fields and would
 * be emptied by the filter, and a stream or a buffer is not a resource at all.
 *
 * @param {Object} req Request being served.
 * @param {Object} res Response to wrap.
 * @param {String} resource Resource name as used in config/roles.json.
 * @returns {Boolean} False when the level has no read grant for the resource, so the caller can
 *   refuse the request rather than answer it unfiltered.
 */
function filterResponseFields(req, res, resource) {
    let permission = roles.can(req.role).readOwn(resource);
    if (!permission.granted) {
        // A route whose resource the level cannot read has no allowlist to apply, so there is
        // nothing to filter with. Reported rather than skipped: a silent pass here would make
        // the next entry added to MCP_ROUTES answer unfiltered.
        return false;
    }

    // The allowlist is applied to whatever the route is about to answer, by resource. Which
    // bodies carry resource fields, and how they are reduced, lives in roles.filterResponseBody
    // so it is unit tested; only the restify-specific choice of which argument is the body stays
    // here. restify's send is send([code], [body], [headers]), so the body is the first argument
    // unless that is the numeric status code, and a positional headers object is never touched.
    let send = res.send.bind(res);
    res.send = (...args) => {
        let index = typeof args[0] === 'number' ? 1 : 0;
        args[index] = roles.filterResponseBody(permission, args[index]);
        return send(...args);
    };

    return true;
}

const { RestifyApiGenerate } = require('restifyapigenerate');
const Joi = require('joi');
const restifyApiGenerateConfig = require('./config/apigeneration.json');
const restifyApiGenerate = new RestifyApiGenerate(Joi, __dirname);

let userHandler;
let mailboxHandler;
let messageHandler;
let storageHandler;
let auditHandler;
let settingsHandler;
let mcpTokenHandler;
let notifier;
let apnClient;
let loggelf;

const serverOptions = {
    name: 'WildDuck API',
    strictRouting: true,
    maxParamLength: 196,
    formatters: {
        'application/json; q=0.4': (req, res, body) => {
            let data = body ? JSON.stringify(body, false, 2) + '\n' : 'null';
            let size = Buffer.byteLength(data);
            res.setHeader('Content-Length', size);
            if (!body) {
                return data;
            }

            let path = (req.route && req.route.path) || (req.url || '').replace(/(accessToken=)[^&]+/, '$1xxxxxx');

            let message = {
                short_message: 'HTTP [' + req.method + ' ' + path + '] ' + (body.success ? 'OK' : 'FAILED'),

                _req_remoteAddress: req.headers['x-forwarded-for'] || req.connection.remoteAddress,

                _ip: ((req.params && req.params.ip) || '').toString().substr(0, 40) || '',
                _sess: ((req.params && req.params.sess) || '').toString().substr(0, 40) || '',

                _http_route: path,
                _http_method: req.method,
                _user: req.user,
                _role: req.role,

                _api_response: body.success ? 'success' : 'fail',

                _error: body.error,
                _code: body.code,

                _size: size
            };

            Object.keys(req.params || {}).forEach(key => {
                let value = req.params[key];

                if (!value && value !== 0) {
                    // if falsy don't continue, allow 0 integer as value
                    return;
                }

                // cast value to string if not string
                value = typeof req.params[key] === 'string' ? req.params[key] : util.inspect(req.params[key], false, 3).toString().trim();

                if (['password', 'existingPassword'].includes(key)) {
                    value = '***';
                } else if (value.length > 128) {
                    value = value.substr(0, 128) + '…';
                }

                if (key.length > 30) {
                    key = key.substr(0, 30) + '…';
                }

                if (key === 'sendTime') {
                    try {
                        value = new Date(value).toISOString();
                    } catch {
                        // ignore
                    }
                }

                message['_req_' + key] = value;
            });

            Object.keys(body).forEach(key => {
                let value = body[key];
                if (!body || !['id'].includes(key)) {
                    return;
                }
                value = typeof value === 'string' ? value : util.inspect(value, false, 3).toString().trim();

                if (value.length > 128) {
                    value = value.substr(0, 128) + '…';
                }

                if (key.length > 30) {
                    key = key.substr(0, 30) + '…';
                }

                message['_res_' + key] = value;
            });

            loggelf(message);

            return data;
        }
    }
};

let certOptions = {};
certs.loadTLSOptions(certOptions, 'api');

if (config.api.secure && certOptions.key) {
    let httpsServerOptions = {};

    httpsServerOptions.key = certOptions.key;
    httpsServerOptions.cert = tools.buildCertChain(certOptions.cert, certOptions.ca);

    let defaultSecureContext = tls.createSecureContext(httpsServerOptions);

    httpsServerOptions.SNICallback = (servername, cb) => {
        const opts = {
            servername,
            meta: {}
        };

        certs
            .getContextForServername(
                opts.servername,
                httpsServerOptions,
                {
                    source: 'API',
                    ...opts.meta
                },
                {
                    loggelf: message => loggelf(message)
                }
            )
            .then(context => {
                cb(null, context || defaultSecureContext);
            })
            .catch(err => cb(err));
    };

    serverOptions.httpsServerOptions = httpsServerOptions;
}

const server = restify.createServer(serverOptions);

const cors = corsMiddleware({
    origins: [].concat(config.api.cors.origins || ['*']),
    allowHeaders: ['X-Access-Token', 'Authorization'],
    allowCredentialsAllOrigins: true
});

// Route lookup failures bypass the normal access logger. Record the TCP peer without query strings or request bodies.
server.pre((req, res, next) => {
    const { remoteAddress, remotePort } = req.socket;
    res.once('finish', () => {
        if (res.statusCode === 400 || res.statusCode === 404) {
            const path = req.url.startsWith('/') ? req.url.split('?', 1)[0].slice(0, 512) : '-';
            log.warn(
                'API',
                'HTTP %s remote=%s:%s host=%s method=%s path=%s',
                res.statusCode,
                remoteAddress,
                remotePort,
                JSON.stringify((req.headers.host || '').slice(0, 255)),
                req.method,
                JSON.stringify(path)
            );
        }
    });
    return next();
});

server.pre(cors.preflight);
server.use(cors.actual);

// disable compression for EventSource response
// this needs to be called before gzipResponse
server.use(async (req, res) => {
    if (res && req.route.path === '/users/:user/updates') {
        req.headers['accept-encoding'] = '';
    }
});

server.use(
    restify.plugins.queryParser({
        allowDots: true,
        mapParams: true
    })
);
server.use(
    restify.plugins.bodyParser({
        maxBodySize: 0,
        mapParams: true,
        mapFiles: true,
        overrideParams: false
    })
);

// public files
server.get(
    { name: 'public_get', path: '/public/*', excludeRoute: true },
    restify.plugins.serveStatic({
        directory: Path.join(__dirname, 'public'),
        default: 'index.html'
    })
);

// Disable GZIP as it does not work with stream.pipe(res)
//server.use(restify.plugins.gzipResponse());

if (metrics.enabled) {
    server.use(async (req, res) => {
        let start = process.hrtime();
        if (res && typeof res.once === 'function') {
            res.once('finish', () => {
                let route = (req.route && req.route.path) || 'unknown';
                let diff = process.hrtime(start);
                metrics.recordApiRequest(req.method, route, res.statusCode, diff[0] + diff[1] / 1e9);
            });
        }
    });
}

server.use(async (req, res) => {
    if (!res) {
        return;
    }

    if (['public_get', 'public_post', 'acmeToken'].includes(req.route.name)) {
        // skip token check for public pages
        return;
    }

    // Where a credential arrived, resolved before the carriers are cleared below. The merge
    // itself is unchanged, and deliberately loose, because that is what every other credential
    // kind has always been read with.
    let bearerToken = McpTokenHandler.getBearerToken(req.headers.authorization);
    let misplacedMcpToken = McpTokenHandler.isToken(req.query.accessToken) || McpTokenHandler.isToken(req.headers['x-access-token']);

    let accessToken =
        req.query.accessToken ||
        req.headers['x-access-token'] ||
        (req.headers.authorization ? req.headers.authorization.replace(/^Bearer\s+/i, '').trim() : false) ||
        false;

    if (req.query.accessToken) {
        // delete or it will conflict with Joi schemes
        delete req.query.accessToken;
    }

    if (req.params.accessToken) {
        // delete or it will conflict with Joi schemes
        delete req.params.accessToken;
    }

    if (req.headers['x-access-token']) {
        req.headers['x-access-token'] = '';
    }

    if (req.headers.authorization) {
        req.headers.authorization = '';
    }

    let tokenRequired = false;

    let fail = () => {
        let error = new errors.ForbiddenError(
            {
                code: 'InvalidToken'
            },
            'Invalid accessToken value'
        );
        throw error;
    };

    req.validate = permission => {
        if (!permission.granted) {
            let err = new Error('Not enough privileges');
            err.responseCode = 403;
            err.code = 'MissingPrivileges';
            throw err;
        }
    };

    // An MCP token is a bearer credential and nothing else. A wdmcp_ value in a query string or
    // an X-Access-Token header has already been written somewhere a credential does not belong,
    // since a URL reaches proxy logs, browser history and referrer headers, so the request is
    // refused even when the same token is also presented correctly. Serving it would teach a
    // client that the unsafe carrier works. Refused ahead of every other credential, including
    // the master token, so no combination of carriers can serve a request that also carried a
    // wdmcp_ value where one does not belong.
    if (misplacedMcpToken) {
        return fail();
    }

    // hard coded master token
    if (config.api.accessToken) {
        tokenRequired = true;
        if (config.api.accessToken === accessToken) {
            req.role = 'root';
            req.user = 'root';
            return;
        }
    }

    // Dedicated MCP tokens resolve to the access level stored on the token record, so what an
    // agent may do is decided by config/roles.json like every other role. These are only ever
    // presented by the MCP service over the private network; they are not API access tokens
    // and carry none of their privileges.
    //
    // The bearer value has to be the one the merge selected as well, so that a token presented
    // alongside an ordinary access token cannot shadow it: precedence between carriers is the
    // same for every credential kind, and this branch does not get its own.
    if (accessToken === bearerToken && McpTokenHandler.isToken(bearerToken)) {
        tokenRequired = true;

        // A role alone is too coarse to describe what an agent may reach. `read:own` on
        // messages and users also covers the raw RFC822 source, the archive, the address
        // register, the journal stream and PUT /users/:user/logout, which is a state change
        // guarded by readOwn('users'). So the credential is additionally pinned to the exact
        // routes the MCP tools dispatch to, plus self-revocation: adding a route under an
        // existing grant cannot widen what an agent token reaches, and the read-only promise
        // belongs to the credential rather than to the client that happens to be using it.
        let mcpRoute = MCP_ROUTES.get(((req.route && req.route.name) || '').toLowerCase());
        if (!mcpRoute || req.method !== mcpRoute.method) {
            return fail();
        }

        let authenticated;
        try {
            // No address is passed, so no failure is counted here. The failure budget belongs
            // to the MCP listener, which is the surface a guess can actually be aimed at; this
            // caller has already authenticated there, and `req.params.ip` is supplied by the
            // caller, so keying a limiter on it would let one dodge or poison another's budget.
            // Every MCP token holder reaches this listener from the same socket, so a budget
            // here would also let one of them spend everyone else's.
            authenticated = await mcpTokenHandler.authenticate(bearerToken);
        } catch (err) {
            return fail();
        }

        req.role = authenticated.role;
        req.user = authenticated.user._id.toString();

        if (req.params && req.params.user === 'me') {
            req.params.user = req.user;
        }

        if (mcpRoute.resource) {
            if (!filterResponseFields(req, res, mcpRoute.resource)) {
                return fail();
            }
        } else {
            req.accessToken = {
                revoke: () => mcpTokenHandler.revokeCurrent(bearerToken)
            };
        }

        return;
    }

    if (config.api.accessControl.enabled || accessToken) {
        tokenRequired = true;
        if (accessToken && accessToken.length === 40 && /^[a-fA-F0-9]{40}$/.test(accessToken)) {
            let tokenData;
            let tokenHash = crypto.createHash('sha256').update(accessToken).digest('hex');

            try {
                let key = 'tn:token:' + tokenHash;
                tokenData = await db.redis.hgetall(key);
            } catch (err) {
                err.responseCode = 500;
                err.code = 'InternalDatabaseError';
                throw err;
            }

            if (tokenData && tokenData.user && tokenData.role && config.api.roles[tokenData.role]) {
                let signData;
                if ('authVersion' in tokenData) {
                    // cast value to number
                    tokenData.authVersion = Number(tokenData.authVersion) || 0;
                    signData = {
                        token: accessToken,
                        user: tokenData.user,
                        authVersion: tokenData.authVersion,
                        role: tokenData.role
                    };
                    if ('mfaRequired' in tokenData || 'mfaVerified' in tokenData || 'passwordChangeRequired' in tokenData) {
                        signData.mfaRequired = tokenData.mfaRequired;
                        signData.mfaVerified = tokenData.mfaVerified;
                        signData.passwordChangeRequired = tokenData.passwordChangeRequired;
                    }
                } else {
                    signData = {
                        token: accessToken,
                        user: tokenData.user,
                        role: tokenData.role
                    };
                }

                let signature = crypto.createHmac('sha256', config.api.accessControl.secret).update(JSON.stringify(signData)).digest('hex');

                if (signature !== tokenData.s) {
                    // rogue token or invalidated secret
                    /*
                        // do not delete just in case there is something wrong with the check
                        try {
                            await db.redis
                                .multi()
                                .del('tn:token:' + tokenHash)
                                .exec();
                        } catch (err) {
                            // ignore
                        }
                        */
                } else if (tokenData.ttl && !isNaN(tokenData.ttl) && Number(tokenData.ttl) > 0) {
                    let tokenTTL = Number(tokenData.ttl);
                    let tokenLifetime = config.api.accessControl.tokenLifetime || consts.ACCESS_TOKEN_MAX_LIFETIME;

                    // check if token is not too old
                    if ((Date.now() - Number(tokenData.created)) / 1000 < tokenLifetime) {
                        let assuranceRecorded = 'mfaRequired' in tokenData && 'mfaVerified' in tokenData && 'passwordChangeRequired' in tokenData;
                        let mfaRequired = assuranceRecorded && tokenData.mfaRequired === 'true';
                        let mfaVerified = assuranceRecorded && tokenData.mfaVerified === 'true';
                        // set when a later 2FA completion verified this token through the side key
                        let mfaProofVerified = false;
                        if (mfaRequired && !mfaVerified) {
                            try {
                                let proof = await db.redis.get('tn:token:mfa:' + tokenHash);
                                mfaProofVerified = proof === userHandler.getAuthTokenMfaProof(tokenHash, tokenData.user, tokenData.authVersion);
                            } catch (err) {
                                // treat as unverified
                            }
                            mfaVerified = mfaProofVerified;
                        }

                        // token is still usable, increase session length
                        try {
                            let refresh = db.redis.multi().expire('tn:token:' + tokenHash, tokenTTL);
                            if (mfaProofVerified) {
                                refresh.expire('tn:token:mfa:' + tokenHash, tokenTTL);
                            }
                            await refresh.exec();
                        } catch (err) {
                            // ignore
                        }
                        req.role = tokenData.role;
                        req.user = tokenData.user;

                        // make a reference to original method, otherwise might be overridden
                        let setAuthToken = userHandler.setAuthToken.bind(userHandler);

                        req.accessToken = {
                            hash: tokenHash,
                            user: tokenData.user,
                            authVersion: tokenData.authVersion,
                            assuranceRecorded,
                            mfaRequired,
                            mfaVerified,
                            passwordChangeRequired: assuranceRecorded && tokenData.passwordChangeRequired === 'true',
                            // if called then refreshes token data for current hash
                            update: async () =>
                                setAuthToken(tokenData.user, accessToken, {
                                    mfaRequired,
                                    mfaVerified,
                                    passwordChangeRequired: false
                                })
                        };
                    } else {
                        // expired token, clear it
                        try {
                            await db.redis
                                .multi()
                                .del('tn:token:' + tokenHash)
                                .exec();
                        } catch (err) {
                            // ignore
                        }
                    }
                } else {
                    req.role = tokenData.role;
                    req.user = tokenData.user;
                }

                if (req.params && req.params.user === 'me' && /^[0-9a-f]{24}$/i.test(req.user)) {
                    req.params.user = req.user;
                }

                if (!req.role) {
                    return fail();
                }

                if (/^[0-9a-f]{24}$/i.test(req.user)) {
                    let tokenAuthVersion = Number(tokenData.authVersion) || 0;
                    let userData = await db.users.collection('users').findOne(
                        {
                            _id: new ObjectId(req.user)
                        },
                        { projection: { authVersion: true } }
                    );
                    let userAuthVersion = Number(userData && userData.authVersion) || 0;
                    if (!userData || tokenAuthVersion < userAuthVersion) {
                        // unknown user or expired session
                        try {
                            /*
                                // do not delete just in case there is something wrong with the check
                                await db.redis
                                    .multi()
                                    .del('tn:token:' + tokenHash)
                                    .exec();
                                */
                        } catch (err) {
                            // ignore
                        }
                        return fail();
                    }
                }

                // pass
                return;
            }
        }
    }

    if (tokenRequired) {
        // no valid token found
        return fail();
    }

    // allow all
    req.role = 'root';
    req.user = 'root';
});

logger.token('user-ip', req => ((req.params && req.params.ip) || '').toString().substr(0, 40) || '-');
logger.token('user-sess', req => (req.params && req.params.sess) || '-');

logger.token('user', req => (req.user && req.user.toString()) || '-');
logger.token('url', req => {
    if (/\baccessToken=/.test(req.url)) {
        return req.url.replace(/\baccessToken=[^&]+/g, 'accessToken=' + 'x'.repeat(6));
    }
    return req.url;
});

server.use(
    logger(':remote-addr :user [:user-ip/:user-sess] :method :url :status :time-spent :append', {
        stream: {
            write: message => {
                message = (message || '').toString();
                if (message) {
                    log.http('API', message.replace('\n', '').trim());
                }
            }
        }
    })
);

module.exports = done => {
    if (!config.api.enabled) {
        metrics.setServiceUp('api', false);
        return setImmediate(() => done(null, false));
    }

    let started = false;

    const component = config.log.gelf.component || 'wildduck';
    const hostname = config.log.gelf.hostname || os.hostname();
    const gelf =
        config.log.gelf && config.log.gelf.enabled
            ? new Gelf(config.log.gelf.options)
            : {
                  // placeholder
                  emit: (key, message) => log.info('Gelf', JSON.stringify(message))
              };

    loggelf = (message, requiredKeys = []) => {
        if (typeof message === 'string') {
            message = {
                short_message: message
            };
        }
        message = message || {};
        normalizeLoggelfMessage(message);

        if (!message.short_message || message.short_message.indexOf(component.toUpperCase()) !== 0) {
            message.short_message = component.toUpperCase() + ' ' + (message.short_message || '');
        }

        message.facility = component; // facility is deprecated but set by the driver if not provided
        message.host = hostname;
        message.timestamp = Date.now() / 1000;
        message._component = component;
        Object.keys(message).forEach(key => {
            if (!message[key] && !requiredKeys.includes(key)) {
                // remove the key if it empty/falsy/undefined/null and it is not required to stay
                delete message[key];
            }
        });
        gelf.emit('gelf.log', message);
    };

    settingsHandler = new SettingsHandler({ db: db.database });

    notifier = new ImapNotifier({
        database: db.database,
        redis: db.redis,
        settingsHandler
    });

    apnClient = ApnClient.get({ config: config.imap && config.imap.aps, database: db.database, loggelf: message => loggelf(message) });

    messageHandler = new MessageHandler({
        database: db.database,
        users: db.users,
        redis: db.redis,
        gridfs: db.gridfs,
        attachments: config.attachments,
        settingsHandler,
        apn: apnClient,
        loggelf: message => loggelf(message)
    });

    storageHandler = new StorageHandler({
        database: db.database,
        users: db.users,
        gridfs: db.gridfs,
        loggelf: message => loggelf(message)
    });

    userHandler = new UserHandler({
        database: db.database,
        users: db.users,
        redis: db.redis,
        messageHandler,
        loggelf: message => loggelf(message)
    });

    // Built after userHandler so a failed MCP authentication here reaches the same authlog it
    // would through the MCP listener. Without the binding this path failed silently, and the
    // user saw a different history depending on which listener the token hit.
    //
    // Successes are left to the MCP listener, which is the hop that sees the client. This one
    // re-checks the same credential on each request that listener makes on a caller's behalf,
    // so recording them here would name the internal address and add two awaited round trips
    // to every one of those requests.
    mcpTokenHandler = new McpTokenHandler({
        users: db.users,
        redis: db.redis,
        counters: userHandler.counters,
        logAuthEvent: userHandler.logAuthEvent.bind(userHandler),
        logSuccessfulAuth: false
    });

    mailboxHandler = new MailboxHandler({
        database: db.database,
        users: db.users,
        redis: db.redis,
        notifier,
        settingsHandler,
        loggelf: message => loggelf(message)
    });

    auditHandler = new AuditHandler({
        database: db.database,
        users: db.users,
        gridfs: db.gridfs,
        bucket: 'audit',
        loggelf: message => loggelf(message)
    });

    server.loggelf = (message, requiredKeys = []) => loggelf(message, requiredKeys);

    server.lock = new Lock({
        redis: db.redis,
        namespace: 'mail'
    });

    acmeRoutes(db, server, { disableRedirect: true });
    usersRoutes(db, server, userHandler, settingsHandler);
    addressesRoutes(db, server, userHandler, settingsHandler);
    mailboxesRoutes(db, server, mailboxHandler);
    messagesRoutes(db, server, messageHandler, userHandler, storageHandler, settingsHandler);
    storageRoutes(db, server, storageHandler);
    filtersRoutes(db, server, userHandler, settingsHandler);
    domainaccessRoutes(db, server);
    aspsRoutes(db, server, userHandler);
    totpRoutes(db, server, userHandler, mcpTokenHandler);
    custom2faRoutes(db, server, userHandler);
    webauthnRoutes(db, server, userHandler, mcpTokenHandler);
    updatesRoutes(db, server, notifier);
    authRoutes(db, server, userHandler, mcpTokenHandler);
    autoreplyRoutes(db, server);
    submitRoutes(db, server, messageHandler, userHandler, settingsHandler);
    auditRoutes(db, server, auditHandler);
    domainaliasRoutes(db, server);
    dkimRoutes(db, server);
    certsRoutes(db, server);
    webhooksRoutes(db, server);
    pushsubscriptionsRoutes(db, server, apnClient);
    settingsRoutes(db, server, settingsHandler);
    healthRoutes(db, server, loggelf);
    mcpTokensRoutes(server, mcpTokenHandler);

    if (process.env.NODE_ENV === 'test') {
        server.get(
            { name: 'api-methods', path: '/api-methods' },
            tools.responseWrapper(async (req, res) => {
                res.charSet('utf-8');

                return res.json(server.router.getRoutes());
            })
        );
    }

    if (process.env.GENERATE_API_DOCS === 'true') {
        server.pre(restifyApiGenerate.restifyApiGenerate(server, restifyApiGenerateConfig));
    }

    if (process.env.REGENERATE_API_DOCS === 'true') {
        // allow 2.5 seconds for services to start and the api doc to be generated, after that exit process
        (async function () {
            const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
            await sleep(2500);
            process.exit(0);
        })();
    }

    server.on('error', err => {
        if (!started) {
            started = true;
            return done(err);
        }
        log.error('API', err);
    });

    server.on('restifyError', (req, res, err, callback) => {
        if (!started) {
            started = true;
            return done(err);
        }
        return callback();
    });

    server.listen(config.api.port, config.api.host, () => {
        if (started) {
            return server.close();
        }
        started = true;
        metrics.setServiceUp('api', true);
        log.info('API', 'Server listening on %s:%s', config.api.host || '0.0.0.0', config.api.port);
        done(null, server);
    });
};
