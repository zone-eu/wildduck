'use strict';

const config = require('@zone-eu/wild-config');
const log = require('npmlog');
const path = require('path');
const PluginHandler = require('@zone-eu/wild-plugins');
const db = require('./db');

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

    module.exports.handler = new PluginHandler({
        logger: log,
        pluginsPath: pluginConfig?.pluginsPath || config.plugins?.pluginsPath,
        corePluginsPath: pluginConfig?.corePluginsPath || config.plugins?.corePluginsPath || path.join(__dirname, '..', 'plugins'),
        plugins: pluginConfig?.conf || config.plugins?.conf,
        context,
        log: overrides?.log || config.log,
        db
    });
};
