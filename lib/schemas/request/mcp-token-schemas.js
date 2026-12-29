'use strict';

const tokenPermissions = {
    type: 'object',
    description: 'Requested own-account MCP grants and field allowlists. When a role is provided, only grants allowed by both are issued.',
    additionalProperties: {
        type: 'object',
        additionalProperties: {
            type: 'array',
            items: { type: 'string', minLength: 1, maxLength: 256 }
        }
    }
};

module.exports = {
    permissions: tokenPermissions,
    mcpSend: { type: 'boolean', description: 'Request MCP sending capability. The token also needs the matching message grants.' }
};
