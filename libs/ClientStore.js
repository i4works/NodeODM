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

// Persistent registry of API clients (tenants), shared by the server
// (reads, see libs/Tenants.js) and scripts/clients.js (writes).
//
// Must not require ../config or ./logger: the CLI runs it standalone.
//
// File format (mode 0600, it holds S3 secrets):
// {
//   "version": 1,
//   "clients": {
//     "<id>": {                       // short identifier stored on tasks, e.g. "acme"
//       "name": "<display name>",      // e.g. "Acme Corp"
//       "token": "<API token>",        // plain text so list-clients.sh can show it;
//                                      // the file already holds S3 secrets, hence 0600
//       "createdAt": "<ISO date>",
//       "s3": { endpoint, bucket, region, accessKey, secretKey, forcePathStyle,
//               signatureVersion, acl, uploadEverything, ignoreSSL }
//     }
//   }
// }

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const RESERVED_IDS = ["default"]; // the .env TOKEN client
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const LOCK_STALE_MS = 30 * 1000;

function defaultPath() {
    return process.env.CLIENTS_FILE || path.join(__dirname, '..', 'data', 'clients.json');
}

function hashToken(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function newToken() {
    return crypto.randomBytes(32).toString('hex');
}

function validateId(id) {
    if (!ID_RE.test(id || "")) return "use 1-64 lowercase letters, digits, - or _ (starting with a letter or digit)";
    if (RESERVED_IDS.includes(id)) return `"${id}" is reserved`;
    return null;
}

function empty() {
    return { version: 1, clients: {} };
}

// Returns the parsed store; a missing file is an empty store.
function read(file = defaultPath()) {
    let data;
    try {
        data = fs.readFileSync(file, 'utf8');
    } catch (e) {
        if (e.code === 'ENOENT') return empty();
        throw e;
    }
    const json = JSON.parse(data);
    if (!json || typeof json.clients !== 'object' || Array.isArray(json.clients)) {
        throw new Error(`${file}: missing "clients" object`);
    }
    return json;
}

// Atomic replace: write a temp file next to it, then rename.
function write(store, file = defaultPath()) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
}

// Runs fn(store) under an exclusive lock and saves what it returns (if not undefined).
function update(fn, file = defaultPath()) {
    const lock = `${file}.lock`;
    fs.mkdirSync(path.dirname(file), { recursive: true });

    let fd;
    for (let attempt = 0; ; attempt++) {
        try {
            fd = fs.openSync(lock, 'wx');
            break;
        } catch (e) {
            if (e.code !== 'EEXIST') throw e;
            try {
                if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
                    fs.unlinkSync(lock); // left behind by a crashed run
                    continue;
                }
            } catch (_) { /* lock vanished meanwhile: retry */ }
            if (attempt > 50) throw new Error(`${lock} is held by another process`);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
        }
    }

    try {
        const store = read(file);
        const result = fn(store);
        if (result !== undefined) write(result, file);
        return result;
    } finally {
        fs.closeSync(fd);
        try { fs.unlinkSync(lock); } catch (_) { /* already gone */ }
    }
}

// Suggests an id from a display name: "Acme Corp." -> "acme-corp"
function slugify(name) {
    return String(name || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

module.exports = { defaultPath, slugify, hashToken, newToken, validateId, read, write, update, RESERVED_IDS };
