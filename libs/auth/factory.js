
// Token -> tenant resolution lives in libs/Tenants.js; TenantAuth covers the
// former NoTokenRequired / SimpleToken / TokenIp modes (single-tenant mode)
// as well as per-tenant tokens (multi-tenant mode).
const TenantAuth = require("./TenantAuth");

module.exports = {
    fromConfig: function (config) {
        return new TenantAuth(config.authorizedIps);
    },
};
