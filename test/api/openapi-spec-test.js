/*eslint no-unused-expressions: 0, prefer-arrow-callback: 0 */
/* globals before: false, after: false */

'use strict';

// The OpenAPI document generated from the route definitions: it must be
// complete enough to publish, and it must not leak internal schema keywords.

const fs = require('fs');
const Path = require('path');
const Ajv = require('ajv');
const chai = require('chai');
const fastify = require('fastify');
const { buildApp } = require('./_inprocess');
const { attachNativeRoutes } = require('../../lib/fastify/routes');
const packageData = require('../../package.json');

const expect = chai.expect;

describe('API OpenAPI specification', function () {
    this.timeout(30000); // eslint-disable-line no-invalid-this

    let app;
    let spec;
    let operations;

    before(async () => {
        ({ app } = await buildApp());
        spec = app.swagger();
        operations = [];
        for (const [path, methods] of Object.entries(spec.paths)) {
            for (const [method, operation] of Object.entries(methods)) {
                operations.push({ key: `${method.toUpperCase()} ${path}`, operation });
            }
        }
    });

    after(async () => {
        if (app) {
            await app.close();
        }
    });

    it('documents the current application version', () => {
        expect(spec.info.version).to.equal(packageData.version);
    });

    it('documents every operation with a summary, a description and a declared tag', () => {
        const declared = new Set(spec.tags.map(tag => tag.name));
        const problems = [];
        for (const { key, operation } of operations) {
            if (!operation.summary) {
                problems.push(`${key}: no summary`);
            }
            if (!operation.description) {
                problems.push(`${key}: no description`);
            }
            for (const tag of operation.tags || []) {
                if (!declared.has(tag)) {
                    problems.push(`${key}: undeclared tag ${tag}`);
                }
            }
        }
        expect(problems).to.deep.equal([]);
        expect(spec.tags.filter(tag => !tag.description).map(tag => tag.name)).to.deep.equal([]);
    });

    it('gives every response a description and the non-JSON responses their content type', () => {
        const generic = [];
        for (const { key, operation } of operations) {
            for (const [status, response] of Object.entries(operation.responses)) {
                if (response.description === 'Default Response') {
                    generic.push(`${key} ${status}`);
                }
            }
        }
        expect(generic).to.deep.equal([]);

        const source = spec.paths['/users/{user}/mailboxes/{mailbox}/messages/{message}/message.eml'].get.responses[200];
        expect(source.content).to.have.property('message/rfc822');
        expect(spec.paths['/users/{user}/updates'].get.responses[200].content).to.have.property('text/event-stream');
    });

    it('does not publish internal wd* keywords', () => {
        const leaked = [];
        const walk = (node, path) => {
            if (!node || typeof node !== 'object') {
                return;
            }
            for (const [key, value] of Object.entries(node)) {
                if (/^wd[A-Z]/.test(key) || key === 'x-response-description') {
                    leaked.push(`${path}/${key}`);
                }
                walk(value, `${path}/${key}`);
            }
        };
        walk(spec, '');
        expect(leaked).to.deep.equal([]);
    });

    it('documents that MCP token creation requires a role or permissions', () => {
        const { schema } = spec.paths['/users/{user}/mcp-tokens'].post.requestBody.content['application/json'];
        const validate = new Ajv({ validateFormats: false }).compile(schema);
        const description = 'MCP token';
        const role = 'mcp:read';
        const permissions = { messages: { 'read:own': ['*'] } };

        expect(validate({ description })).to.equal(false);
        expect(validate({ description, role })).to.equal(true);
        expect(validate({ description, permissions })).to.equal(true);
        expect(validate({ description, role, permissions })).to.equal(true);
    });

    it('refuses a request body on a DELETE route, OpenAPI would drop it from the docs', async () => {
        const bare = fastify();
        attachNativeRoutes(bare, {});
        const register = () =>
            bare.route({
                method: 'DELETE',
                url: '/example',
                config: { name: 'deleteExample', validationObjs: { requestBody: { sess: { $ref: 'wd:sess' } }, queryParams: {}, pathParams: {} } },
                handler: async () => ({ success: true })
            });
        expect(register).to.throw('DELETE /example: declare requestBody fields as queryParams');
        await bare.close();
    });

    it('matches the committed docs/api/openapidocs.json', () => {
        // run `npm run generate-api-docs` after changing a route definition
        const committed = JSON.parse(fs.readFileSync(Path.join(__dirname, '..', '..', 'docs', 'api', 'openapidocs.json'), 'utf8'));
        expect(JSON.parse(JSON.stringify(spec))).to.deep.equal(committed);
    });
});
