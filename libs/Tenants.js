/*
NodeODM App and REST API to access ODM.
Copyright (C) 2016 NodeODM Contributors

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
*/
"use strict";

// Tenants ("clients"): who may use this node, and which S3 their tasks use.
// Every task belongs to exactly one tenant (task.tenantId).
//
//  * "default": the TOKEN from the environment. It has no S3 connection
//    (S3_* settings are not used) and is also the operator token: it can see,
//    cancel and remove every client's tasks.
//  * Store clients: added at runtime with scripts/clients.js (add-client.sh),
//    persisted in libs/ClientStore (data/clients.json). Each has its own
//    token and S3. They only see their own tasks. Changes are picked up
//    without a restart.
//  * Open mode: no TOKEN and no store clients means no authentication, as in
//    stock NodeODM. Adding the first client ends open mode.

const fs = require('fs');
const crypto = require('crypto');
const config = require('../config');
const logger = require('./logger');
const S3Storage = require('./S3');
const ClientStore = require('./ClientStore');

const DEFAULT_TENANT = "default";
const RELOAD_POLL_MS = 2000;

const defaultTenant = { id: DEFAULT_TENANT, storage: new S3Storage(DEFAULT_TENANT, {}) };
let clients = new Map();  // id -> { id, name, tokenHash, s3Key, storage }
let byTokenHash = new Map(); // tokenHash -> client
let storeFile = null;

function tokenEquals(a, b) {
    const da = crypto.createHash('sha256').update(String(a)).digest();
    const db = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(da, db);
}

function openMode() {
    return !config.token && clients.size === 0;
}

// (Re)loads store clients. Unchanged clients keep their S3 connection;
// new or changed ones are connected (failures are logged, not fatal).
function load(cb = () => {}) {
    let store;
    try {
        store = ClientStore.read(storeFile);
    } catch (e) {
        logger.error(`Cannot read clients file ${storeFile}: ${e.message} (keeping previous clients)`);
        return cb(e);
    }

    const next = new Map();
    const toConnect = [];
    for (const [id, c] of Object.entries(store.clients)) {
        if (ClientStore.validateId(id) || !c || !c.token) {
            logger.warn(`Ignoring invalid client entry "${id}" in ${storeFile}`);
            continue;
        }
        const s3 = c.s3 || {};
        const s3Key = JSON.stringify(s3);
        const tokenHash = ClientStore.hashToken(c.token);
        const name = c.name || id;
        const prev = clients.get(id);
        if (prev && prev.s3Key === s3Key) {
            next.set(id, Object.assign({}, prev, { tokenHash, name }));
        } else {
            const client = { id, name, tokenHash, s3Key, storage: new S3Storage(id, s3) };
            next.set(id, client);
            toConnect.push(client);
        }
    }

    const added = [...next.keys()].filter(id => !clients.has(id));
    const removed = [...clients.keys()].filter(id => !next.has(id));
    const wasOpen = openMode();

    clients = next;
    byTokenHash = new Map([...next.values()].map(c => [c.tokenHash, c]));

    if (added.length) logger.info(`Clients added: ${added.join(", ")}`);
    if (removed.length) logger.info(`Clients removed: ${removed.join(", ")}`);
    if (wasOpen && !openMode()) logger.warn("A client was added: authentication is now required (no TOKEN is set)");

    let pending = toConnect.length;
    if (!pending) return cb();
    toConnect.forEach(c => {
        if (!c.storage.configured()) {
            logger.warn(`[${c.id}] has no S3 endpoint/bucket: its tasks cannot download inputs or upload results`);
            if (--pending === 0) cb();
            return;
        }
        c.storage.initialize(err => {
            if (err) logger.error(err.message);
            if (--pending === 0) cb();
        });
    });
}

module.exports = {
    DEFAULT_TENANT,

    initialize: function (cb) {
        storeFile = config.clientsFile || ClientStore.defaultPath();

        if (config.s3Endpoint || config.s3Bucket) {
            logger.warn("S3_* settings are not used: the TOKEN client works without S3; add S3 clients with add-client.sh");
        }

        load(() => {
            if (openMode()) logger.warn("No TOKEN and no clients: authentication is disabled");
            else if (!config.token) logger.warn("No TOKEN set: nobody can monitor all clients' tasks");
            logger.info(`Clients file: ${storeFile} (${clients.size} client${clients.size === 1 ? "" : "s"})`);

            // Pick up add-client.sh / remove-client.sh changes while running.
            // Polling works on bind mounts where fs.watch may not.
            fs.watchFile(storeFile, { interval: RELOAD_POLL_MS }, (curr, prev) => {
                if (curr.mtimeMs !== prev.mtimeMs || curr.size !== prev.size) load();
            });
            cb();
        });
    },

    ids: () => [DEFAULT_TENANT, ...clients.keys()],

    get: (id) => (id === DEFAULT_TENANT ? defaultTenant : clients.get(id)),

    defaultTenantId: () => DEFAULT_TENANT,

    isOpenMode: openMode,

    // Resolves an API token to { tenant, isAdmin }, or null if invalid.
    resolve: function (token) {
        if (openMode()) return { tenant: defaultTenant, isAdmin: true };
        if (token === undefined || token === null || token === "") return null;
        token = String(token);

        if (config.token && tokenEquals(config.token, token)) {
            return { tenant: defaultTenant, isAdmin: true };
        }
        const client = byTokenHash.get(ClientStore.hashToken(token));
        return client ? { tenant: client, isAdmin: false } : null;
    },

    // Storage of a tenant; unknown tenants (e.g. removed clients) get an
    // unconfigured storage whose operations fail with an error.
    storageFor: function (id) {
        const t = module.exports.get(id);
        return t ? t.storage : new S3Storage(id || "(none)", {});
    },
};
