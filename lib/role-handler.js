'use strict';

const { randomUUID } = require('crypto');
const { isDeepStrictEqual } = require('util');
const config = require('@zone-eu/wild-config');
const AccessControl = require('accesscontrol');
const { Glob } = require('notation');
const TaskHandler = require('./task-handler');
const db = require('./db');
const consts = require('./consts');

const operations = ['create', 'read', 'update', 'delete'];
const queryOptions = { maxTimeMS: consts.DB_MAX_TIME_USERS };

function roleError(message, code = 'InputValidationError', responseCode = 400) {
    const err = new Error(message);
    err.code = code;
    err.responseCode = responseCode;
    return err;
}

function isPlainObject(value) {
    if (!value) {
        return false;
    }

    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function validateName(name) {
    if (
        typeof name !== 'string' ||
        !name.length ||
        name.length > 128 ||
        name.trim() !== name ||
        // eslint-disable-next-line no-control-regex
        /[\x00-\x1f\x7f]/.test(name)
    ) {
        throw roleError('Invalid role name');
    }

    return name;
}

function validateDescription(description) {
    if (description !== undefined && (typeof description !== 'string' || description.length > 1024)) {
        throw roleError('Invalid description');
    }
}

function validateCustom(custom) {
    if (!isPlainObject(custom) || Object.values(custom).some(value => typeof value !== 'boolean')) {
        throw roleError('Custom capabilities must be a boolean map');
    }
}

// Custom capabilities belong to API consumers and must never enter AccessControl's grant parser.
function resourceGrants(permissions) {
    return Object.fromEntries(Object.entries(permissions).filter(([resource]) => resource !== 'custom'));
}

function validateGrants(permissions) {
    if (!isPlainObject(permissions)) {
        throw roleError('Permissions must be a resource map');
    }

    for (const [resource, grants] of Object.entries(permissions)) {
        if (resource === 'custom') {
            validateCustom(grants);
            continue;
        }
        if (!isPlainObject(grants)) {
            throw roleError('Invalid grant map');
        }

        for (const [action, attributes] of Object.entries(grants)) {
            if (
                !/^(create|read|update|delete):(own|any)$/.test(action) ||
                !Array.isArray(attributes) ||
                !attributes.every(attribute => typeof attribute === 'string' && attribute.length <= 256 && Glob.isValid(attribute))
            ) {
                throw roleError('Grants require CRUD own/any operations and attribute lists');
            }
        }
    }

    try {
        // Return the validated query so callers can inspect grants without rebuilding it.
        return new AccessControl({ role: resourceGrants(permissions) }).can('role');
    } catch {
        throw roleError('Invalid permission attributes');
    }
}

function validateRestrictions(permissions) {
    if (permissions === undefined || permissions === null) {
        return;
    }

    if (!isPlainObject(permissions)) {
        throw roleError('Permissions must be a resource map');
    }

    for (const [resource, settings] of Object.entries(permissions)) {
        if (resource === 'custom') {
            validateCustom(settings);
            continue;
        }
        if (!isPlainObject(settings)) {
            throw roleError('Invalid permission settings');
        }

        for (const [operation, value] of Object.entries(settings)) {
            if (!operations.includes(operation) || typeof value !== 'boolean') {
                throw roleError('Permissions only support boolean CRUD settings');
            }
        }
    }
}

function matchesSystemRole(roleData, systemFields) {
    return !!roleData && Object.entries(systemFields).every(([field, value]) => isDeepStrictEqual(roleData[field], value));
}

class RoleHandler {
    constructor(options) {
        this.users = options.users;
        this.collection = this.users.collection('roles');
        this.taskHandler = new TaskHandler({
            database: options.database
        });
        this.definitions = options.definitions || config.api?.roles || {};
    }

    // A worker that cannot publish the final version leaves readers on uncached lookups.
    async setRoleVersion(name, version) {
        if (this.users === db.users && db.redis) {
            await db.redis.hset('wd:role-versions', name, version);
        }
    }

    async initialize() {
        if (!isPlainObject(this.definitions)) {
            throw roleError('System roles must be a role map');
        }

        const definitions = Object.entries(this.definitions);
        // Validate every definition before changing any stored role.
        for (const [name, permissions] of definitions) {
            validateName(name);
            validateGrants(permissions);
        }

        await this.collection.createIndex({ name: 1 }, { name: 'role_name', unique: true });

        for (const [name, permissions] of definitions) {
            await this.reconcileSystemRole(name, permissions);
        }

        // A source-managed role may have had its system flag cleared.
        const systemRole = { $or: [{ isSystem: true }, { systemSource: { $exists: true } }] };
        const removedRoles = { ...systemRole, _id: { $nin: definitions.map(([name]) => name) }, deleted: { $ne: true } };
        const projection = { _id: true, systemRoleRestoreId: true };
        for await (const { _id, systemRoleRestoreId = null } of this.collection.find(removedRoles, { ...queryOptions, projection })) {
            await this.tombstoneRole({ role: _id, systemRoleRestoreId: systemRoleRestoreId ?? '' }, { ...systemRole, systemRoleRestoreId });
        }
    }

    async reconcileSystemRole(name, permissions) {
        const conflict = await this.collection.findOne(
            {
                name,
                _id: { $ne: name }
            },
            queryOptions
        );
        if (conflict) {
            throw roleError(`Conflicting identity for system role ${name}`, 'RoleIdentityConflict', 500);
        }

        const existingRole = await this.collection.findOne({ _id: name }, queryOptions);

        // The string _id is the immutable role name. The marker distinguishes a bundled
        // definition from an unrelated custom role that now conflicts with the source.
        if (existingRole && existingRole.systemSource !== name) {
            throw roleError(`Conflicting identity for system role ${name}`, 'RoleIdentityConflict', 500);
        }

        const systemFields = {
            name,
            description: '',
            permissions,
            isSystem: true,
            deleted: false,
            systemSource: name
        };
        if (matchesSystemRole(existingRole, systemFields)) {
            // Finish a change whose worker stopped before publishing the final version.
            if (this.users === db.users && db.redis && (await db.redis.hget('wd:role-versions', name)) === 'pending') {
                await this.setRoleVersion(name, randomUUID());
            }
            return;
        }

        const now = new Date();

        await this.setRoleVersion(name, 'pending');
        try {
            if (existingRole) {
                // A second initializer must not advance updated after the first repaired it.
                const changedFields = Object.entries(systemFields).map(([field, value]) => ({ [field]: { $ne: value } }));

                await this.collection.updateOne(
                    {
                        _id: name,
                        systemSource: name,
                        $or: changedFields
                    },
                    {
                        $set: {
                            ...systemFields,
                            ...(existingRole.deleted && { systemRoleRestoreId: randomUUID() }),
                            updated: now
                        }
                    },
                    queryOptions
                );
            } else {
                await this.collection.insertOne({
                    _id: name,
                    ...systemFields,
                    created: now,
                    updated: now
                });
            }
        } catch (err) {
            if (err.code !== 11000) {
                throw err;
            }

            // Another worker may have won the insert. Only accept the same identity.
            const concurrentRole = await this.collection.findOne({ _id: name }, queryOptions);
            if (!matchesSystemRole(concurrentRole, systemFields)) {
                throw roleError(`Conflicting identity for system role ${name}`, 'RoleIdentityConflict', 500);
            }
        }
        await this.setRoleVersion(name, randomUUID());
    }

    async get(name) {
        const roleData = await this.collection.findOne(
            {
                _id: validateName(name),
                deleted: { $ne: true }
            },
            queryOptions
        );
        if (!roleData) {
            throw roleError('Role not found', 'RoleNotFound', 404);
        }

        return roleData;
    }

    async resolve(name, { allowDeleted = false } = {}) {
        const query = { _id: validateName(name) };
        let roleData;
        try {
            roleData = await this.collection.findOne(query, queryOptions);
        } catch (err) {
            // Authentication must tell an outage apart from an invalid role.
            err.responseCode = 500;
            err.code = 'InternalDatabaseError';
            err.formattedMessage = 'Database Error';
            throw err;
        }
        if (!roleData) {
            throw roleError('Unknown role', 'UnknownRole', 403);
        }

        if (roleData.deleted) {
            if (!allowDeleted) {
                throw roleError('Role has been deleted', 'UnknownRole', 403);
            }
        } else {
            validateGrants(roleData.permissions);
        }

        return roleData;
    }

    // The role an account holds: unassigned accounts and deleted roles get the default role.
    async resolveAssigned(name) {
        const roleData = await this.resolve(name || 'user', { allowDeleted: true });
        return roleData.deleted ? this.resolve('user') : roleData;
    }

    async validateAssignment(name) {
        const roleData = await this.collection.findOne(
            {
                _id: validateName(name),
                deleted: { $ne: true }
            },
            queryOptions
        );
        if (!roleData) {
            throw roleError('Unknown user role');
        }

        return name;
    }

    async create(data) {
        validateName(data.name);
        validateGrants(data.permissions);
        validateDescription(data.description);

        const now = new Date();
        const roleData = {
            _id: data.name,
            name: data.name,
            description: data.description || '',
            permissions: structuredClone(data.permissions),
            isSystem: false,
            deleted: false,
            created: now,
            updated: now
        };

        try {
            await this.collection.insertOne(roleData);
        } catch (err) {
            if (err.code === 11000) {
                throw roleError('Role name already exists', 'RoleExists', 409);
            }

            throw err;
        }

        return roleData;
    }

    async update(name, data) {
        const roleData = await this.get(name);
        if (roleData.isSystem === true) {
            throw roleError('System roles cannot be modified', 'SystemRoleProtected', 403);
        }

        const changes = {};
        if (data.description !== undefined) {
            validateDescription(data.description);
            changes.description = data.description;
        }

        if (data.permissions !== undefined) {
            validateGrants(data.permissions);
            changes.permissions = structuredClone(data.permissions);
        }

        if (changes.permissions) {
            await this.setRoleVersion(name, 'pending');
        }
        const result = await this.collection.findOneAndUpdate(
            {
                _id: roleData._id,
                deleted: { $ne: true },
                isSystem: { $ne: true },
                name: roleData.name
            },
            {
                $set: {
                    ...changes,
                    updated: new Date()
                }
            },
            {
                ...queryOptions,
                returnDocument: 'after'
            }
        );
        if (changes.permissions) {
            await this.setRoleVersion(name, randomUUID());
        }
        if (!result) {
            throw roleError('Role not found', 'RoleNotFound', 404);
        }

        return result;
    }

    async delete(name) {
        const roleData = await this.get(name);
        if (roleData.isSystem === true) {
            throw roleError('System roles cannot be deleted', 'SystemRoleProtected', 403);
        }

        const result = await this.tombstoneRole({ role: roleData._id }, { isSystem: { $ne: true }, name: roleData.name });
        if (!result.matchedCount) {
            throw roleError('Role not found', 'RoleNotFound', 404);
        }

        return true;
    }

    async tombstoneRole(taskData, filter) {
        // The task can retry until deletion commits. A system role's restoration ID
        // lets a pending task distinguish a restored role from one awaiting deletion.
        await this.taskHandler.ensure('role-delete', taskData, taskData);

        await this.setRoleVersion(taskData.role, 'pending');
        const result = await this.collection.updateOne(
            {
                ...filter,
                _id: taskData.role,
                deleted: { $ne: true }
            },
            {
                $set: {
                    deleted: true,
                    updated: new Date()
                }
            },
            queryOptions
        );
        await this.setRoleVersion(taskData.role, randomUUID());
        return result;
    }

    async recheckAssignment(user, role) {
        const roleData = await this.collection.findOne({ _id: role }, queryOptions);
        if (!roleData || roleData.deleted) {
            // Conditional removal preserves a concurrent reassignment to a different role.
            await this.users.collection('users').updateOne(
                {
                    _id: user,
                    role
                },
                {
                    $unset: { role: '' }
                },
                queryOptions
            );
        }
    }
}

module.exports = RoleHandler;
module.exports.validateName = validateName;
module.exports.validateGrants = validateGrants;
module.exports.validateRestrictions = validateRestrictions;
module.exports.resourceGrants = resourceGrants;
