'use strict';

const fastJson = require('fast-json-stringify');
const log = require('npmlog');
const { cloneValue, compileRouteValidator, docPartSchema } = require('./validation');

/**
 * Native Fastify route support for the WildDuck API.
 *
 * Route modules register plain Fastify routes and put the WildDuck specifics
 * into the route config:
 *
 *   server.route({
 *       method: 'POST',
 *       url: '/users/:user/example',
 *       schema: { summary: '...', tags: ['Example'] },
 *       config: {
 *           name: 'exampleRoute',
 *           validationObjs: { requestBody: {...}, queryParams: {...}, pathParams: {...}, response: {...} }
 *       },
 *       async handler(req, reply) { ... }
 *   });
 *
 * Recognized config keys:
 *   name           route name: OpenAPI operationId and the route registry
 *   validationObjs request/response schema declaration used for validation,
 *                  response serialization and OpenAPI docs
 *   allowUnknown   unknown keys pass validation (Joi-era allowUnknown)
 *   charset        false when JSON replies must not carry a charset parameter
 *   preValidate    request preprocessing on the merged params object before
 *                  validation
 *   rawBodyParam   maps a raw (Buffer/string) request body into a named param
 *                  before validation
 *   public         the route serves unauthenticated requests
 *
 * The onRoute hook compiles the validation for every route that declares
 * validationObjs and attaches a preValidation step that:
 *   1. merges path params, query and body into one params object (the
 *      documented WildDuck request model: body-declared fields may legally
 *      arrive via the querystring, see docs/in-depth/api-validation.md)
 *   2. validates the merged object and replies 400 InputValidationError on
 *      failure
 *   3. exposes the validated result as req.params to the handler;
 *      req.rawParams keeps the pre-validation view for key-presence checks
 */

/**
 * Merge semantics carried over from the restify era (queryParser and
 * bodyParser with mapParams: true, overrideParams: false):
 *  - path params first, then query keys, then parsed body keys
 *  - an existing TRUTHY value is never overridden, a falsy one is
 *  - an array JSON body replaces params entirely when there are no path
 *    params, and errors when there are
 *  - a scalar JSON body replaces params when truthy
 *  - Buffer and raw string bodies are not merged (handlers read req.body)
 */
function mergeParams(pathParams, query, body) {
    const params = {};
    for (const key of Object.keys(pathParams || {})) {
        params[key] = pathParams[key];
    }
    for (const key of Object.keys(query || {})) {
        if (params[key]) {
            continue;
        }
        params[key] = query[key];
    }

    if (body === undefined || body === null || Buffer.isBuffer(body) || typeof body === 'string') {
        return params;
    }

    if (Array.isArray(body)) {
        if (Object.keys(params).length > 0) {
            // a malformed request, not a server fault (restify answered 500)
            const err = new Error('Cannot map POST body of [Array array] onto req.params');
            err.responseCode = 400;
            err.code = 'InvalidContent';
            throw err;
        }
        return body;
    }

    if (typeof body === 'object') {
        for (const key of Object.keys(body)) {
            if (params[key]) {
                continue;
            }
            params[key] = body[key];
        }
        return params;
    }

    // scalar body (number/boolean from a bare JSON value): restify stomps
    return body || params;
}

// shared preValidation step for every route that declares validationObjs
async function validateRequest(req, reply) {
    const config = req.routeOptions.config;

    const params = mergeParams(req.params, req.query, req.body);

    // "me" resolves to the user the access token belongs to. This has to run on
    // the MERGED object: three routes take `user` in the query string or the
    // request body (GET/POST /webhooks, POST /audit), and the access token hook
    // runs in onRequest, where only path params exist and the body is unparsed
    if (params.user === 'me' && /^[0-9a-f]{24}$/i.test(req.user)) {
        params.user = req.user;
    }

    if (typeof config.preValidate === 'function') {
        // route-specific request preprocessing that ran before validation in
        // the restify era (submit attachments, updates Last-Event-ID header)
        config.preValidate(params, req);
    }

    if (config.rawBodyParam && !params[config.rawBodyParam] && req.body && (Buffer.isBuffer(req.body) || typeof req.body === 'string')) {
        // raw (Buffer/string) request bodies surface as a named param
        // (message uploads, storage files)
        params[config.rawBodyParam] = req.body;
    }

    // the pre-validation view stays reachable for handlers that need to tell
    // "key absent" from "key emptied"; the logging hooks read req.params
    req.rawParams = params;
    req.params = params;

    // deep copy for validation input: the convert pass mutates nested objects
    // in place, but some handlers inspect the pre-validation params (key
    // presence checks Joi allowed because it copied values)
    const result = config.validate(cloneValue(params));
    if (result.error) {
        return reply.code(400).send({
            error: result.error,
            code: 'InputValidationError',
            details: result.details
        });
    }

    req.params = result.value;
    // errors thrown past this point come from route handler code and get the
    // handler error contract (see the bootstrap error handler)
    req.wdValidated = true;
}

/**
 * Drops every `required` list from a response model tree.
 *
 * A response model describes what is READ OUT of the database. fast-json-
 * stringify treats `required` as an assertion and THROWS when the payload lacks
 * one of the keys, so a single document written outside the API (a migration,
 * an external tool, a record predating a field) would turn a whole listing into
 * a 500 instead of an entry with one key missing. The Joi response models this
 * replaced were documentation only and never had that effect.
 *
 * Only the SERIALIZER sees the stripped copy: @fastify/swagger keeps reading
 * routeOptions.schema.response, so the published contract still documents which
 * fields callers can expect.
 *
 * A property that is literally named "required" holds a schema object, never an
 * array, so only array values are removed.
 */
function stripResponseRequired(node) {
    if (Array.isArray(node)) {
        return node.map(stripResponseRequired);
    }
    if (!node || typeof node !== 'object') {
        return node;
    }
    const out = {};
    for (const key of Object.keys(node)) {
        if (key === 'required' && Array.isArray(node[key])) {
            continue;
        }
        out[key] = stripResponseRequired(node[key]);
    }
    return out;
}

/**
 * Builds the response serializer for one route and status code.
 *
 * Besides `required` (stripped above), fast-json-stringify also throws when a
 * value does not fit its declared type, for example a non-numeric string for an
 * integer or an anyOf without a matching branch. One such document should not
 * turn a whole response into a 500, so the payload falls back to plain JSON,
 * which is what the Joi-era API always sent. The fallback keeps fields the model
 * does not declare, so it is logged to get the model or the data fixed.
 */
function compileResponseSerializer({ schema, method, url, httpStatus }, schemas) {
    const serialize = fastJson(stripResponseRequired(schema), { schema: schemas });
    return payload => {
        try {
            return serialize(payload);
        } catch (err) {
            log.warn('API', 'Response model mismatch for %s %s (%s), sending plain JSON: %s', method, url, httpStatus, err.message);
            return JSON.stringify(payload);
        }
    };
}

/**
 * Registers the onRoute hook that turns config.validationObjs into compiled
 * validation, response serialization schemas and OpenAPI documentation.
 * Named routes land in the given registry object ({ name -> route info },
 * served by the test-only /api-methods route).
 */
function attachNativeRoutes(app, registry) {
    // request validation runs on the MERGED params object in the preValidation
    // hook above (see docs/in-depth/api-validation.md); the per-part schemas
    // attached below are for documentation only, so Fastify's own validation
    // must not run. This lives here so that every entry point that attaches the
    // routes gets it, not just api.js
    app.setValidatorCompiler(() => () => true);

    // response serialization, with `required` neutralized (see above). This is
    // what fastify's default serializer compiler does, minus the assertion
    app.setSerializerCompiler(routeSchema => compileResponseSerializer(routeSchema, app.getSchemas()));

    app.addHook('onRoute', routeOptions => {
        const config = routeOptions.config;
        if (!config || !config.validationObjs) {
            // infra routes (metrics, docs, static files) declare no
            // validationObjs and handle their own schemas
            return;
        }

        config.validate = compileRouteValidator(config.validationObjs, { allowUnknown: config.allowUnknown });

        const schema = (routeOptions.schema = routeOptions.schema || {});
        if (config.name && !schema.operationId) {
            schema.operationId = config.name;
        }
        const response = config.validationObjs.response || {};
        const responseSchemas = {};
        for (const status of Object.keys(response)) {
            const declared = response[status];
            if (declared && declared.model) {
                // @fastify/swagger takes the response description from this
                // keyword, the model's own description documents the body
                responseSchemas[status] = declared.description ? { ...declared.model, 'x-response-description': declared.description } : declared.model;
            } else if (declared && declared.content) {
                // a non-JSON response (stream, download) documented by content
                // type; fastify only serializes object payloads, so streams,
                // Buffers and strings pass through untouched
                responseSchemas[status] = { description: declared.description, content: declared.content };
            }
        }
        if (Object.keys(responseSchemas).length) {
            schema.response = responseSchemas;
        }

        const paramsDoc = docPartSchema(config.validationObjs.pathParams);
        const queryDoc = docPartSchema(config.validationObjs.queryParams);
        const bodyDoc = docPartSchema(config.validationObjs.requestBody, config.validationObjs.bodyConditions);
        if (paramsDoc) {
            schema.params = paramsDoc;
        }
        if (queryDoc) {
            schema.querystring = queryDoc;
        }
        if (bodyDoc) {
            if (['GET', 'DELETE', 'HEAD'].includes(routeOptions.method)) {
                // OpenAPI has no request body for these methods, the fields
                // would silently vanish from the docs. Validation runs on the
                // merged params, so queryParams accepts them from a body too
                throw new Error(`${routeOptions.method} ${routeOptions.url}: declare requestBody fields as queryParams`);
            }
            schema.body = bodyDoc;
        }

        routeOptions.preValidation = [validateRequest].concat(routeOptions.preValidation || []);

        if (registry && config.name) {
            registry[config.name] = {
                name: config.name,
                method: routeOptions.method,
                path: routeOptions.url,
                spec: {
                    method: routeOptions.method,
                    path: routeOptions.url,
                    name: config.name,
                    summary: schema.summary,
                    tags: schema.tags,
                    validationObjs: config.validationObjs
                }
            };
        }
    });
}

module.exports = { attachNativeRoutes, stripResponseRequired, compileResponseSerializer };
