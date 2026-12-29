'use strict';

const crypto = require('crypto');
const zlib = require('zlib');
const ObjectId = require('mongodb').ObjectId;
const config = require('@zone-eu/wild-config');
const consts = require('./consts');
const { getUserLimit } = require('./user-limits');
const tools = require('./tools');
const roles = require('./roles');
const RoleHandler = require('./role-handler');
const mcpRoutes = require('./mcp-access');
const counters = require('./counters');
const { publish, MCP_TOKEN_CREATED, MCP_TOKEN_DELETED } = require('./events');

// Why persistent MCP tokens use a collection of their own rather than application passwords:
// an ASP hashes with
// bcrypt, which is deliberately slow and is paid once per IMAP session. An MCP credential is
// presented on every JSON-RPC POST, several times per agent turn, so the cost model is that of
// an access token rather than a password. Hence a SHA-256 digest of a 256-bit random secret,
// which needs no work factor because there is nothing to guess. The rest of the lifecycle
// deliberately mirrors asps: per user, hashed at rest, revocable, authVersion bound, described,
// optionally expiring, and scope checked. Interactive MCP logins use short-lived Redis sessions
// instead, matching the lifecycle of interactive API logins.
const MCP_TOKEN_PREFIX = 'wdmcp_';

// Current token format version. The validator dispatches on this digit, so a future format
// change (different secret length, different alphabet, different checksum) is additive
// instead of ambiguous. Tokens without a version were never issued outside development.
const MCP_TOKEN_VERSION = '1';

// prefix, one version digit, 32 random bytes as hex, CRC32 of version+secret as hex
const MCP_TOKEN_PATTERN = /^wdmcp_(\d)([a-f0-9]{64})([a-f0-9]{8})$/;

const MCP_TOKEN_AUDIENCE = 'mcp';

const MCP_TOKEN_ROLE = 'mcp:read';
const MCP_TOKEN_ROLES = new Set([MCP_TOKEN_ROLE, 'mcp:write_partial', 'mcp:write', 'mcp:send']);
const mcpGrantActions = new Map();
for (const { resource, action = 'readOwn', deleteAction } of mcpRoutes.values()) {
    if (!resource) {
        continue;
    }
    if (!mcpGrantActions.has(resource)) {
        mcpGrantActions.set(resource, new Set());
    }
    for (const grant of [action, deleteAction].filter(Boolean)) {
        mcpGrantActions.get(resource).add(grant.slice(0, -3) + ':own');
    }
}
const supportedGrants = Object.fromEntries(
    Array.from(mcpGrantActions, ([resource, actions]) => [resource, Object.fromEntries(Array.from(actions, action => [action, ['*']]))])
);

// A token in constant use should not cost a write per request, so `used` is only refreshed
// once the stored value is older than this. Consumers must treat it as accurate to within
// this interval, never as a live activity signal.
const LAST_USE_UPDATE_INTERVAL = 5 * 60 * 1000;

const MCP_SESSION_KEY_PREFIX = 'tn:mcp:';

function createError(message, code, responseCode) {
    let err = new Error(message);
    err.code = code;
    err.responseCode = responseCode;
    err.formattedMessage = message;
    return err;
}

async function databaseCall(operation) {
    try {
        return await operation();
    } catch (err) {
        if (!err.responseCode) {
            err.responseCode = 500;
            err.code = 'InternalDatabaseError';
            err.formattedMessage = 'Database Error';
        }
        throw err;
    }
}

/**
 * CRC32 of the version digit and the secret, as 8 lowercase hex characters. The prefix is
 * excluded because it is constant.
 *
 * @param {String} version Token format version.
 * @param {String} secret Token secret, as lowercase hex.
 * @returns {String} Checksum.
 */
function tokenChecksum(version, secret) {
    return zlib
        .crc32(version + secret)
        .toString(16)
        .padStart(8, '0');
}

/**
 * Parses a token string without touching the database.
 *
 * The checksum is not a security control: it is public and anyone can mint a well-formed
 * value that fails the hash lookup. It exists so a truncated paste fails locally, so secret
 * scanners get fewer false positives, and so malformed bearer credentials are refused before
 * spending a database round trip.
 *
 * @param {*} value Candidate token.
 * @returns {Object|Boolean} Parsed parts, or false when the value is not a usable token.
 */
function parseToken(value) {
    if (typeof value !== 'string') {
        return false;
    }

    let match = value.match(MCP_TOKEN_PATTERN);
    if (!match) {
        return false;
    }

    let [, version, secret, checksum] = match;
    if (version !== MCP_TOKEN_VERSION || tokenChecksum(version, secret) !== checksum) {
        return false;
    }

    return { version, secret, checksum };
}

const USER_PROJECTION = {
    role: true,
    permissions: true,
    _id: true,
    username: true,
    address: true,
    authVersion: true,
    disabled: true,
    suspended: true,
    disabledScopes: true
};

class McpTokenHandler {
    constructor(options) {
        options = options || {};
        this.users = options.users;
        this.collection = this.users.collection('mcptokens');
        this.redis = options.redis;
        this.counters = options.counters || (this.redis ? counters(this.redis) : false);
        // Reuses UserHandler.logAuthEvent so MCP authentication lands in the same authlog the
        // user already reads, with the same bucketing and retention. Absent in unit tests.
        this.logAuthEvent = options.logAuthEvent || (async () => false);
        // Whether this handler is the hop that faces the client. The MCP listener is, and
        // records every successful authentication against the address it saw. The API holds a
        // second handler that re-checks the same credential on each request that listener
        // makes on a caller's behalf, and it is not: it would record the internal address, and
        // the entry costs two awaited round trips, since logAuthEvent reads the authlog
        // retention setting before upserting. A property of the handler rather than a
        // per-call flag, because which hop this is never varies between requests.
        this.logSuccessfulAuth = options.logSuccessfulAuth !== false;
        // Only the command line tool resolves users; the listener authenticates by hash
        this.userHandler = options.userHandler;
    }

    static isToken(value) {
        return !!parseToken(value);
    }

    /**
     * The credential an Authorization header carries, when it carries a bearer one.
     *
     * Shared by both listeners so they agree on what a bearer credential is. The scheme is
     * required: `Authorization: wdmcp_...` with no scheme is not one, and accepting it at one
     * hop while refusing it at the other is how the same request gets two answers.
     *
     * @param {*} authorization Authorization header value.
     * @returns {String|Boolean} Token, or false when the header carries no bearer credential.
     */
    static getBearerToken(authorization) {
        if (Array.isArray(authorization) || typeof authorization !== 'string') {
            return false;
        }
        let match = authorization.match(/^Bearer ([^\s]+)$/i);
        return match ? match[1] : false;
    }

    static hashToken(token) {
        return crypto.createHash('sha256').update(token).digest('hex');
    }

    /**
     * Mints a new token string. The secret is the only part carrying entropy; the prefix,
     * version and checksum are all recomputable by anyone.
     *
     * @returns {String} Token.
     */
    static generateToken() {
        let secret = crypto.randomBytes(32).toString('hex');
        return MCP_TOKEN_PREFIX + MCP_TOKEN_VERSION + secret + tokenChecksum(MCP_TOKEN_VERSION, secret);
    }

    static sessionKey(token) {
        return MCP_SESSION_KEY_PREFIX + McpTokenHandler.hashToken(token);
    }

    static sessionSignature(token, data) {
        return crypto
            .createHmac('sha256', config.api.accessControl.secret)
            .update(
                JSON.stringify({
                    token,
                    user: data.user,
                    authVersion: Number(data.authVersion) || 0,
                    role: data.role,
                    audience: data.audience,
                    created: Number(data.created),
                    ttl: Number(data.ttl),
                    grantSnapshot: data.grantSnapshot
                })
            )
            .digest('hex');
    }

    /**
     * Creates an interactive MCP login session in Redis. Login sessions intentionally do not
     * become personal-token rows: they have the same sliding idle timeout and absolute lifetime
     * as API login tokens and do not consume the user's persistent MCP token allowance.
     *
     * @param {ObjectId|String} user Authenticated user.
     * @param {Object} [data] Authentication metadata.
     * @param {String} [data.sess] Session identifier for audit logging.
     * @param {String} [data.ip] Client address for audit logging.
     * @returns {Promise<String>} Plaintext MCP bearer token.
     */
    async createSession(user, data) {
        data = data || {};
        user = user instanceof ObjectId ? user : new ObjectId(user);

        let userData = await databaseCall(() =>
            this.users
                .collection('users')
                .findOne({ _id: user }, { projection: { _id: true, authVersion: true, role: true, permissions: true }, maxTimeMS: consts.DB_MAX_TIME_USERS })
        );
        if (!userData) {
            throw createError('This user does not exist', 'UserNotFound', 404);
        }
        const { role, grantSnapshot } = await this.resolveGrants(userData, { ...data, role: data.mcpRole });

        let token = McpTokenHandler.generateToken();
        let ttl = config.api.accessControl.tokenTTL || consts.ACCESS_TOKEN_DEFAULT_TTL;
        let tokenData = {
            user: user.toString(),
            ...(role !== undefined ? { role } : {}),
            grantSnapshot: JSON.stringify(grantSnapshot),
            audience: MCP_TOKEN_AUDIENCE,
            authVersion: Number(userData.authVersion) || 0,
            created: Date.now(),
            ttl
        };
        tokenData.s = McpTokenHandler.sessionSignature(token, tokenData);

        try {
            let sessionKey = McpTokenHandler.sessionKey(token);
            await this.redis.multi().hmset(sessionKey, tokenData).expire(sessionKey, ttl).exec();
        } catch (err) {
            throw createError('Database Error', 'InternalDatabaseError', 500);
        }

        if (data.sess || data.ip) {
            await this.logAuthEvent(user, {
                action: 'create mcp login token',
                result: 'success',
                protocol: MCP_TOKEN_AUDIENCE,
                sess: data.sess,
                ip: data.ip
            }).catch(() => false);
        }

        return token;
    }

    /**
     * Revokes an interactive MCP session belonging to a user authenticated with a master
     * API session. The token hash is an identifier, not a usable bearer credential.
     *
     * @param {ObjectId|String} user Authenticated user.
     * @param {String} tokenHash Hash identifying the MCP session.
     * @returns {Promise<Boolean>} True when the session was removed.
     */
    async revokeSession(user, tokenHash) {
        if (!ObjectId.isValid(user) || !/^[a-f0-9]{64}$/.test((tokenHash || '').toString())) {
            return false;
        }

        let sessionKey = MCP_SESSION_KEY_PREFIX + tokenHash;
        let tokenData;
        try {
            tokenData = await this.redis.hgetall(sessionKey);
        } catch (err) {
            throw createError('Database Error', 'InternalDatabaseError', 500);
        }

        if (!tokenData || tokenData.user !== user.toString()) {
            return false;
        }

        try {
            return !!(await this.redis.del(sessionKey));
        } catch (err) {
            throw createError('Database Error', 'InternalDatabaseError', 500);
        }
    }

    /**
     * Resolves a user by id, username or address, for the command line tool.
     *
     * Address resolution goes through UserHandler.checkAddress so an alias domain, a wildcard
     * address or a +label form resolves here exactly as it does at every other WildDuck entry
     * point, rather than only for addresses stored verbatim.
     *
     * @param {String} identifier User id, username or email address.
     * @returns {Promise<Object>} User.
     */
    async resolveUser(identifier) {
        identifier = (identifier || '').toString().trim();

        let query;
        if (tools.isId(identifier)) {
            query = { _id: new ObjectId(identifier) };
        } else if (identifier && this.userHandler) {
            query = await databaseCall(() => this.userHandler.checkAddress(identifier));
        } else if (identifier) {
            // no UserHandler available, which is the unit test shape
            query = { unameview: tools.uview(identifier) };
        }

        let user =
            query &&
            (await databaseCall(() => this.users.collection('users').findOne(query, { projection: USER_PROJECTION, maxTimeMS: consts.DB_MAX_TIME_USERS })));

        if (!user) {
            throw createError('This user does not exist', 'UserNotFound', 404);
        }

        return user;
    }

    async validateRole(role, userData, issuerRole) {
        await this.resolveGrants(userData, { role, issuerRole });
    }

    async resolveGrants(userData, { permissions, role = permissions === undefined ? MCP_TOKEN_ROLE : undefined, mcpSend, issuerRole }) {
        if (mcpSend !== undefined && typeof mcpSend !== 'boolean') {
            throw createError('mcpSend must be a boolean', 'InputValidationError', 400);
        }
        let grants = permissions;
        if (permissions !== undefined) {
            RoleHandler.validateGrants(permissions);
            for (const [resource, actions] of Object.entries(permissions)) {
                if (!Object.keys(actions).length || Object.keys(actions).some(action => !mcpGrantActions.get(resource)?.has(action))) {
                    throw createError('Only supported MCP resource grants with own scope are allowed', 'InputValidationError', 400);
                }
            }
            grants = roles.intersectOwnGrants(supportedGrants, roles.fromGrants(role, permissions));
        }

        if (role !== undefined) {
            const unknownRole = () => createError('Unknown or ineligible MCP role', 'InputValidationError', 400);
            if (role === 'user') {
                throw unknownRole();
            }
            let template;
            try {
                template = await roles.forUser(role, permissions === undefined ? { permissions: userData.permissions } : {}, this.users);
            } catch (err) {
                if (err.code === 'UnknownRole') {
                    throw unknownRole();
                }
                throw err;
            }
            const { custom } = roles.getEffectivePermissions(template);
            if (!MCP_TOKEN_ROLES.has(role) && !custom.mcpToken) {
                throw unknownRole();
            }
            grants = roles.intersectOwnGrants(grants ?? supportedGrants, template);
            mcpSend = custom.mcpSend === true && (permissions === undefined ? mcpSend !== false : mcpSend === true);
        }

        if (!Object.keys(grants).length) {
            throw createError('The token must grant at least one supported MCP operation', 'InputValidationError', 400);
        }
        if (mcpSend && !grants.messages?.['create:own']?.length && !grants.messages?.['update:own']?.length) {
            throw createError('mcpSend requires a message creation or update grant', 'InputValidationError', 400);
        }
        const owner = await roles.forUser('user', userData, this.users);
        const canDelegate = actor =>
            roles.canGrant(actor, grants, { allowDelegationOverride: false }) && (!mcpSend || !roles.isCapabilityRestricted(actor, 'mcpSend'));
        if (!canDelegate(owner) || (issuerRole && !canDelegate(issuerRole))) {
            throw createError('MCP token exceeds the permitted grants', 'MissingPrivileges', 403);
        }

        return { role, grantSnapshot: { permissions: grants, mcpSend: !!mcpSend } };
    }

    async create(user, data) {
        user = user instanceof ObjectId ? user : new ObjectId(user);
        data = data || {};

        let description = (data.description || '').toString().trim();
        if (!description || description.length > 255) {
            throw createError('Description is required and must not exceed 255 characters', 'InputValidationError', 400);
        }

        let userData = await databaseCall(() =>
            this.users
                .collection('users')
                .findOne(
                    { _id: user },
                    { projection: { _id: true, authVersion: true, maxMcpTokens: true, role: true, permissions: true }, maxTimeMS: consts.DB_MAX_TIME_USERS }
                )
        );
        if (!userData) {
            throw createError('This user does not exist', 'UserNotFound', 404);
        }
        const { role, grantSnapshot } = await this.resolveGrants(userData, data);

        let expires = data.expires ? new Date(data.expires) : undefined;
        if (expires && (!Number.isFinite(expires.getTime()) || expires.getTime() <= Date.now())) {
            throw createError('Expiration time must be in the future', 'InputValidationError', 400);
        }

        let existingCount = await databaseCall(() => this.collection.countDocuments({ user }));
        let maxMcpTokens = getUserLimit(userData, 'maxMcpTokens', consts.MAX_MCP_TOKEN_COUNT);
        if (existingCount >= maxMcpTokens) {
            let err = createError('Maximum MCP token limit reached', 'TooMany', 403);
            err.details = { count: existingCount, allowed: maxMcpTokens };
            throw err;
        }

        let token = McpTokenHandler.generateToken();
        let entry = {
            user,
            hash: McpTokenHandler.hashToken(token),
            // Stored alongside the hash, which cannot be reversed, so a future format
            // migration can count the tokens still on the old shape.
            tokenVersion: MCP_TOKEN_VERSION,
            description,
            ...(role !== undefined ? { role } : {}),
            grantSnapshot,
            audience: MCP_TOKEN_AUDIENCE,
            authVersion: Number(userData.authVersion) || 0,
            created: new Date()
        };
        if (expires) {
            entry.expires = expires;
        }

        let result = await databaseCall(() => this.collection.insertOne(entry));

        await tools.updateUsage(this.redis, user, 'mcptokens', 1);
        await this.recordTokenEvent('create mcp token', MCP_TOKEN_CREATED, { ...entry, _id: result.insertedId }, data);

        return {
            id: result.insertedId.toString(),
            token,
            description: entry.description,
            role: entry.role,
            permissions: grantSnapshot.permissions,
            mcpSend: grantSnapshot.mcpSend,
            audience: entry.audience,
            created: entry.created,
            expires: entry.expires
        };
    }

    async list(user) {
        user = user instanceof ObjectId ? user : new ObjectId(user);
        let userData = await databaseCall(() =>
            this.users.collection('users').findOne({ _id: user }, { projection: { _id: true }, maxTimeMS: consts.DB_MAX_TIME_USERS })
        );
        if (!userData) {
            throw createError('This user does not exist', 'UserNotFound', 404);
        }

        let entries = await databaseCall(() =>
            this.collection
                .find({ user }, { projection: { hash: false }, maxTimeMS: consts.DB_MAX_TIME_USERS })
                .sort({ created: -1, _id: -1 })
                .toArray()
        );

        return entries.map(entry => ({
            id: entry._id.toString(),
            description: entry.description,
            role: entry.role,
            permissions: entry.grantSnapshot?.permissions ?? entry.permissions,
            mcpSend: entry.grantSnapshot?.mcpSend,
            audience: entry.audience,
            created: entry.created,
            expires: entry.expires,
            lastUse: entry.used
        }));
    }

    async revoke(user, token, data) {
        user = user instanceof ObjectId ? user : new ObjectId(user);
        token = token instanceof ObjectId ? token : new ObjectId(token);
        data = data || {};

        // Deleted and read in one round trip, so the audit entry can name the description the
        // operator recognises rather than an opaque record id
        let result = await databaseCall(() =>
            this.collection.findOneAndDelete({ _id: token, user }, { projection: { hash: false }, includeResultMetadata: true })
        );
        let tokenData = result && result.value;
        if (!tokenData) {
            throw createError('This MCP token does not exist', 'McpTokenNotFound', 404);
        }

        await tools.updateUsage(this.redis, tokenData.user, 'mcptokens', -1);
        await this.recordTokenEvent('delete mcp token', MCP_TOKEN_DELETED, tokenData, data);

        return true;
    }

    /**
     * Records a token appearing on or leaving an account.
     *
     * Minting a credential that reads the whole mailbox is an account event, so it lands in the
     * same authlog and webhook stream an application password does. Without it the only record
     * of an agent credential on an account is the token listing itself.
     *
     * @param {String} action Authlog action.
     * @param {String} ev Webhook event name.
     * @param {Object} entry Token record, carrying at least the id and description.
     * @param {Object} data Request metadata (sess, ip).
     */
    async recordTokenEvent(action, ev, entry, data) {
        await this.logAuthEvent(entry.user, {
            action,
            mcptoken: entry._id,
            aname: entry.description,
            ...(entry.expires ? { temporary: true } : {}),
            result: 'success',
            protocol: MCP_TOKEN_AUDIENCE,
            sess: data.sess,
            ip: data.ip
        }).catch(() => false);

        await publish(this.redis, {
            ev,
            user: entry.user,
            mcptoken: entry._id,
            description: entry.description
        });
    }

    /**
     * The failure budget for one address.
     *
     * Called with an increment of 1 to spend a failure and with 0 to check before doing any
     * work. Only failures are counted, so a working client never approaches the limit.
     *
     * Honours the same `rl-wl` Redis set the other WildDuck limiters read, so an address an
     * operator has whitelisted is exempt here too rather than only everywhere else.
     *
     * @param {String} ip Remote address.
     * @param {Number} count 1 to spend a failure, 0 to check.
     * @returns {Promise<Boolean>} True while the address is still under the limit.
     */
    async failureBudget(ip, count) {
        if (!this.counters || !ip || !consts.MCP_AUTH_FAILURES) {
            return true;
        }

        try {
            if (this.redis && (await this.redis.sismember('rl-wl', ip))) {
                return true;
            }
            let result = await this.counters.asyncTTLCounter(`mcpauth:${ip}`, count, consts.MCP_AUTH_FAILURES, consts.MCP_AUTH_WINDOW);
            return !!result.success;
        } catch (err) {
            // A failing limiter must not become an authentication bypass, and must not lock
            // everyone out either. Authentication itself still has to succeed on its own.
            return true;
        }
    }

    /**
     * Authenticates a bearer token.
     *
     * Order matters: shape, version and checksum are all local, so a malformed credential is
     * refused without a storage round trip. Redis is checked for an interactive login session
     * before MongoDB is checked for a persistent personal token.
     *
     * A success is logged only by a handler that faces the client, see `logSuccessfulAuth`.
     * Failures are logged by every handler. Persistent-token `used` is refreshed by every
     * handler; login sessions refresh their Redis idle timeout instead.
     *
     * @param {*} token Bearer credential.
     * @param {Object} [meta] Request metadata for the auth log (ip, sess).
     * @returns {Promise<Object>} Token id, user data and the access level.
     */
    async authenticate(token, meta) {
        meta = meta || {};

        let invalid = async (reason, user) => {
            await this.failureBudget(meta.ip, 1);
            if (user) {
                await this.logAuthEvent(user, {
                    action: 'authentication',
                    result: reason,
                    protocol: 'MCP',
                    requiredScope: MCP_TOKEN_AUDIENCE,
                    ip: meta.ip,
                    sess: meta.sess
                }).catch(() => false);
            }
            return createError('Invalid MCP bearer token', 'InvalidMcpToken', 401);
        };

        if (!(await this.failureBudget(meta.ip, 0))) {
            throw createError('Too many failed MCP authentication attempts', 'RateLimitedError', 429);
        }

        if (!parseToken(token)) {
            throw await invalid('malformed');
        }

        let now = new Date();
        let tokenHash = McpTokenHandler.hashToken(token);
        let sessionKey = MCP_SESSION_KEY_PREFIX + tokenHash;
        let tokenData;
        let session = false;
        let sessionTtl = false;

        if (this.redis && typeof this.redis.hgetall === 'function') {
            try {
                tokenData = await this.redis.hgetall(sessionKey);
            } catch (err) {
                throw createError('Database Error', 'InternalDatabaseError', 500);
            }

            if (tokenData && Object.keys(tokenData).length) {
                session = true;
                if (tokenData.s !== McpTokenHandler.sessionSignature(token, tokenData)) {
                    this.redis.del(sessionKey).catch(() => false);
                    throw await invalid('unknown');
                }

                let created = Number(tokenData.created);
                let tokenLifetime = config.api.accessControl.tokenLifetime || consts.ACCESS_TOKEN_MAX_LIFETIME;
                let remainingLifetime = tokenLifetime - (now.getTime() - created) / 1000;
                // A positive Infinity lifetime still renews only for the idle TTL below.
                if (!Number.isFinite(created) || created <= 0 || !(remainingLifetime > 0)) {
                    this.redis.del(sessionKey).catch(() => false);
                    throw await invalid('expired', new ObjectId(tokenData.user));
                }

                sessionTtl = Math.max(1, Math.min(Number(tokenData.ttl) || consts.ACCESS_TOKEN_DEFAULT_TTL, Math.ceil(remainingLifetime)));
                tokenData.user = new ObjectId(tokenData.user);
                tokenData.expires = new Date(now.getTime() + sessionTtl * 1000);
            }
        }

        if (!session) {
            tokenData = await databaseCall(() => this.collection.findOne({ hash: tokenHash }, { maxTimeMS: consts.DB_MAX_TIME_USERS }));
        }

        if (!tokenData || tokenData.audience !== MCP_TOKEN_AUDIENCE) {
            throw await invalid('unknown');
        }

        if (tokenData.expires && tokenData.expires.getTime() <= now.getTime()) {
            throw await invalid('expired', tokenData.user);
        }

        let userData = await databaseCall(() =>
            this.users.collection('users').findOne({ _id: tokenData.user }, { projection: USER_PROJECTION, maxTimeMS: consts.DB_MAX_TIME_USERS })
        );

        if (!userData) {
            throw await invalid('unknown');
        }

        for (let [condition, reason] of [
            [userData.disabled, 'disabled'],
            [userData.suspended, 'suspended'],
            [(userData.disabledScopes || []).includes(MCP_TOKEN_AUDIENCE), 'scope_disabled'],
            // A password change bumps authVersion, which retires every token the user holds.
            // So does suspending the account, and unsuspending does not lower it again, so a
            // suspension permanently retires the tokens that existed before it and the user
            // has to mint new ones. That is deliberate: a suspension is an administrative
            // action against the account, and a long-lived agent credential should not
            // outlive it silently.
            [(Number(userData.authVersion) || 0) !== (Number(tokenData.authVersion) || 0), 'stale']
        ]) {
            if (condition) {
                if (session) {
                    this.redis.del(sessionKey).catch(() => false);
                }
                throw await invalid(reason, userData._id);
            }
        }

        if (!tokenData.grantSnapshot) {
            throw await invalid('stale', userData._id);
        }

        let roleSnapshot;
        try {
            const snapshot = session ? JSON.parse(tokenData.grantSnapshot) : tokenData.grantSnapshot;
            const owner = await roles.forUser('user', userData, this.users);
            const grants = roles.intersectOwnGrants(snapshot.permissions, owner);
            if (snapshot.mcpSend && !roles.isCapabilityRestricted(owner, 'mcpSend')) {
                grants.custom = { mcpSend: true };
            }
            roleSnapshot = roles.fromGrants(tokenData.role ?? MCP_TOKEN_AUDIENCE, grants);
        } catch (err) {
            if (err.responseCode >= 500) {
                // a failed lookup is not a failed authentication attempt
                throw err;
            }
            throw await invalid('unknown', userData._id);
        }

        if (session) {
            this.redis.expire(sessionKey, sessionTtl).catch(() => false);
        }

        if (this.logSuccessfulAuth) {
            await this.logAuthEvent(userData._id, {
                action: 'authentication',
                result: 'success',
                protocol: 'MCP',
                requiredScope: MCP_TOKEN_AUDIENCE,
                ip: meta.ip,
                sess: meta.sess
            }).catch(() => false);
        }

        // Deliberately not awaited: a last-use timestamp accurate to LAST_USE_UPDATE_INTERVAL
        // is not worth adding a write to the latency of every tool call. Tested here as well as
        // in the query, using the value the lookup above already returned, so a token in
        // constant use costs no write command at all rather than one that matches nothing. The
        // query keeps the condition because two hops can reach this at once.
        let staleAfter = new Date(now.getTime() - LAST_USE_UPDATE_INTERVAL);
        if (!session && (!tokenData.used || tokenData.used <= staleAfter)) {
            this.collection
                .updateOne({ _id: tokenData._id, $or: [{ used: { $exists: false } }, { used: { $lte: staleAfter } }] }, { $set: { used: now } })
                .catch(() => false);
        }

        return {
            tokenId: session ? tokenHash : tokenData._id,
            user: userData,
            role: tokenData.role,
            roleSnapshot,
            audience: tokenData.audience,
            expires: tokenData.expires,
            session
        };
    }
}

module.exports = McpTokenHandler;
module.exports.MCP_TOKEN_AUDIENCE = MCP_TOKEN_AUDIENCE;
module.exports.MCP_TOKEN_PATTERN = MCP_TOKEN_PATTERN;
module.exports.MCP_TOKEN_PREFIX = MCP_TOKEN_PREFIX;
module.exports.MCP_TOKEN_ROLE = MCP_TOKEN_ROLE;
module.exports.MCP_TOKEN_ROLES = MCP_TOKEN_ROLES;
module.exports.MCP_TOKEN_VERSION = MCP_TOKEN_VERSION;
module.exports.LAST_USE_UPDATE_INTERVAL = LAST_USE_UPDATE_INTERVAL;
module.exports.tokenChecksum = tokenChecksum;
module.exports.parseToken = parseToken;
