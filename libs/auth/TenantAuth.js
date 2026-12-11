/*
NodeODM App and REST API to access ODM.
Copyright (C) 2018 Node-OpenDroneMap Contributors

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
const TokenAuthBase = require('./TokenAuthBase');
const Tenants = require('../Tenants');
const logger = require('../logger');

// Resolves ?token= to a tenant (see libs/Tenants.js) and sets on the request:
//   req.tenant  {Object|null} the tenant the token belongs to (null: admin-only token)
//   req.isAdmin {Boolean}     may see and act on every tenant's tasks
// Optionally restricts callers to authorizedIps.
module.exports = class TenantAuth extends TokenAuthBase {
    constructor(authorizedIps = []) {
        super();
        this.authorizedIps = authorizedIps || [];
    }

    initialize(cb) {
        const mode = Tenants.isOpenMode()
            ? "none (no TOKEN and no clients)"
            : `client tokens (clients: ${Tenants.ids().join(", ")})`;
        logger.info(`Authentication using ${mode}` + (this.authorizedIps.length ? ` + IP allowlist` : ""));
        cb();
    }

    validateToken(token, cb) {
        const principal = Tenants.resolve(token);
        if (principal) cb(null, true, principal);
        else cb(new Error("token does not match."), false);
    }

    getMiddleware() {
        return (req, res, next) => {
            this.validateToken(req.query.token, (err, valid, principal) => {
                if (!valid) {
                    return res.json({ error: "Invalid authentication token: " + err.message });
                }
                if (this.authorizedIps.length) {
                    const ip = req.connection.remoteAddress;
                    if (this.authorizedIps.indexOf(ip) === -1) {
                        return res.json({ error: `Invalid authentication IP: ${ip} is not one of authorized IPs.` });
                    }
                }
                req.tenant = principal.tenant;
                req.isAdmin = principal.isAdmin;
                next();
            });
        };
    }
};
