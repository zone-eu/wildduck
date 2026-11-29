'use strict';

const config = require('@zone-eu/wild-config');
const log = require('npmlog');
const path = require('path');
const PluginHandler = require('@zone-eu/wild-plugins');
const db = require('./db');

module.exports.checkForwardSpam = false;
module.exports.handler = {
    // dummy handler
    runHooks(...args) {
        if (args.length && typeof args[args.length - 1] === 'function') {
            args[args.length - 1]();
        }

        // assume promise
        return new Promise(resolve => setImmediate(resolve));
    }
};

module.exports.init = opts => {
    const { context, config: overrides } = typeof opts === 'string' ? { context: opts } : opts;
    const pluginConfig = overrides?.plugins;

    const handler = new PluginHandler({
        logger: log,
        pluginsPath: pluginConfig?.pluginsPath || config.plugins?.pluginsPath,
        corePluginsPath: pluginConfig?.corePluginsPath || config.plugins?.corePluginsPath || path.join(__dirname, '..', 'plugins'),
        plugins: pluginConfig?.conf || config.plugins?.conf,
        context,
        log: overrides?.log || config.log,
        db
    });

    const rspamd = handler.plugins.find(plugin => plugin.key === 'core/rspamd')?.config;
    const interfaces = [].concat(rspamd?.interfaces || []);
    module.exports.checkForwardSpam = interfaces.includes('forwarder') || interfaces.includes('*');
    module.exports.handler = handler;
};
