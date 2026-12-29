'use strict';

/* eslint no-unused-expressions: 0, prefer-arrow-callback: 0 */
/* globals before: false */

const { expect } = require('chai');
const { ObjectId } = require('mongodb');
const config = require('@zone-eu/wild-config');
const db = require('../lib/db');
const roles = require('../lib/roles');
const RoleHandler = require('../lib/role-handler');
const { connect, uniqueName } = require('./api/_helpers');

const VERSIONS_KEY = 'wd:role-versions';

describe('role snapshot cache', function () {
    this.timeout(30000); // eslint-disable-line no-invalid-this

    let handler;
    let name;
    let lookups;
    let collection;

    const canRead = role => roles.can(role).readAny('users').granted;

    before(async function () {
        await connect();
        await roles.initialize();
        handler = new RoleHandler({ users: db.users, database: db.database });
    });

    beforeEach(async function () {
        name = uniqueName('cached');
        await handler.create({ name, permissions: { users: { 'read:any': ['*'] } } });

        lookups = 0;
        collection = db.users.collection;
        db.users.collection = function (collectionName, ...args) {
            const result = collection.call(this, collectionName, ...args);
            if (collectionName === 'roles') {
                const findOne = result.findOne.bind(result);
                result.findOne = (...params) => {
                    lookups++;
                    return findOne(...params);
                };
            }
            return result;
        };
    });

    afterEach(async function () {
        db.users.collection = collection;
        await db.users.collection('roles').deleteOne({ _id: name });
        await db.database.collection('tasks').deleteMany({ task: 'role-delete', 'data.role': name });
        await db.redis.hdel(VERSIONS_KEY, name);
    });

    it('shares one lookup between accounts and concurrent requests with the same policy', async function () {
        // requests that race to create a missing version are not cached
        await db.redis.hset(VERSIONS_KEY, name, 'initial');
        const handles = await Promise.all([1, 2, 3].map(() => roles.forUser(name, { _id: new ObjectId() })));
        handles.push(await roles.forUser(name, { _id: new ObjectId() }));
        expect(new Set(handles).size).to.equal(1);
        expect(lookups).to.equal(1);
    });

    it('separates token roles, assigned roles and account restrictions', async function () {
        const open = await roles.forUser(name);
        const restricted = await roles.forUser(name, { permissions: { users: { read: false } } });
        expect(canRead(open)).to.be.true;
        expect(canRead(restricted)).to.be.false;

        const assigned = await roles.forUser('user', { role: name });
        const unassigned = await roles.forUser('user');
        expect(canRead(assigned)).to.be.true;
        expect(canRead(unassigned)).to.be.false;
        expect(assigned).to.not.equal(open);
    });

    it('applies grant changes and deletion on the next request', async function () {
        expect(canRead(await roles.forUser(name))).to.be.true;
        expect(canRead(await roles.forUser('user', { role: name }))).to.be.true;

        await handler.update(name, { permissions: {} });
        expect(canRead(await roles.forUser(name))).to.be.false;
        expect(canRead(await roles.forUser('user', { role: name }))).to.be.false;

        await handler.delete(name);
        const err = await roles.forUser(name).catch(err => err);
        expect(err.code).to.equal('UnknownRole');
        expect((await roles.forUser('user', { role: name })).toString()).to.equal('user');
    });

    it('bypasses the cache while a change is pending or the version check fails', async function () {
        await roles.forUser(name);
        await db.redis.hset(VERSIONS_KEY, name, 'pending');
        lookups = 0;
        await roles.forUser(name);
        await roles.forUser(name);
        expect(lookups).to.equal(2);

        const hmget = db.redis.hmget;
        db.redis.hmget = async () => {
            throw new Error('unavailable');
        };
        try {
            await roles.forUser(name);
        } finally {
            db.redis.hmget = hmget;
        }
        expect(lookups).to.equal(3);
    });

    it('does not reuse a snapshot after its version was evicted', async function () {
        await roles.forUser(name);
        await collection.call(db.users, 'roles').updateOne({ _id: name }, { $set: { permissions: {} } });
        expect(canRead(await roles.forUser(name))).to.be.true;
        await db.redis.hdel(VERSIONS_KEY, name);
        expect(canRead(await roles.forUser(name))).to.be.false;
    });

    it('does not cache failed lookups', async function () {
        const missing = uniqueName('missing');
        for (let i = 0; i < 2; i++) {
            const err = await roles.forUser(missing).catch(err => err);
            expect(err.code).to.equal('UnknownRole');
        }
        expect(lookups).to.equal(2);
        await db.redis.hdel(VERSIONS_KEY, missing);
    });

    it('publishes a version that an interrupted startup left pending', async function () {
        const [systemRole] = Object.keys(config.api.roles);
        await db.redis.hset(VERSIONS_KEY, systemRole, 'pending');
        await roles.initialize();
        expect(await db.redis.hget(VERSIONS_KEY, systemRole)).to.not.equal('pending');
    });
});
