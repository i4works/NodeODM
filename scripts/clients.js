#!/usr/bin/env node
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

// Manage API clients of a running engine. Each client has its own token and
// S3 storage; the engine reloads data/clients.json within a few seconds.
//
//   docker exec -it <container> add-client.sh            (interactive)
//   docker exec     <container> list-clients.sh [--json]
//   docker exec -it <container> remove-client.sh <id>
//   docker exec -it <container> rotate-client-token.sh <id>
//
// add-client.sh also accepts the answers as flags (for scripting):
//   --name --id --endpoint --bucket --region --access-key --secret-key
//   --force-path-style --acl --upload-everything --ignore-ssl --yes

// aws-sdk v2 prints an end-of-support banner on load; it only adds noise here
process.env.AWS_SDK_JS_SUPPRESS_MAINTENANCE_MODE_MESSAGE = "1";

const readline = require('readline');
const ClientStore = require('../libs/ClientStore');
const s3Client = require('../libs/s3Client');

const FLAG_NAMES = ["name", "id", "endpoint", "bucket", "region", "access-key", "secret-key",
    "force-path-style", "acl", "upload-everything", "ignore-ssl", "yes", "json"];

function die(msg) {
    process.stderr.write(`error: ${msg}\n`);
    process.exit(1);
}

function parseArgs(argv) {
    const flags = {};
    const positional = [];
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!a.startsWith("--")) { positional.push(a); continue; }
        let [k, v] = a.slice(2).split(/=(.*)/s, 2);
        if (!FLAG_NAMES.includes(k)) die(`unknown option --${k}`);
        if (v === undefined) {
            const nextIsValue = argv[i + 1] !== undefined && !argv[i + 1].startsWith("--");
            const boolFlag = ["force-path-style", "upload-everything", "ignore-ssl", "yes", "json"].includes(k);
            v = (!boolFlag && nextIsValue) ? argv[++i] : "true";
        }
        flags[k] = v;
    }
    return { flags, positional };
}

// ---------------------------------------------------------------- prompts

class Prompter {
    constructor() {
        this.interactive = process.stdin.isTTY;
        this.rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: this.interactive });
        this.muted = false;
        const write = this.rl._writeToOutput.bind(this.rl);
        this.rl._writeToOutput = (s) => {
            if (!this.muted) write(s);
            else if (s.includes("\n") || s.includes("\r")) write("\n");
        };
    }

    close() { this.rl.close(); }

    ask(question, { def = "", secret = false } = {}) {
        if (!this.interactive) {
            // Non-interactive (no -it): take the default, or fail clearly
            if (def !== "") return Promise.resolve(def);
            die(`missing value for "${question}" (run with docker exec -it, or pass it as a flag)`);
        }
        const suffix = def ? ` [${def}]` : "";
        return new Promise(resolve => {
            this.rl.question(`${question}${suffix}: `, answer => {
                this.muted = false;
                answer = answer.trim();
                resolve(answer === "" ? def : answer);
            });
            this.muted = secret;
        });
    }

    async askUntil(question, validate, opts) {
        for (;;) {
            const v = await this.ask(question, opts);
            const err = validate(v);
            if (!err) return v;
            process.stdout.write(`  ${err}\n`);
        }
    }

    async yesNo(question, def = false) {
        const v = (await this.ask(`${question} (y/n)`, { def: def ? "y" : "n" })).toLowerCase();
        return v === "y" || v === "yes";
    }
}

const truthy = v => ["true", "1", "yes", "y"].includes(String(v).toLowerCase());

// ---------------------------------------------------------------- commands

async function cmdAdd(flags) {
    const p = new Prompter();
    try {
        const existing = ClientStore.read().clients;
        const required = what => v => (v ? null : `${what} is required`);

        const fromFlag = async (flag, ask) => (flags[flag] !== undefined ? flags[flag] : ask());

        const name = await fromFlag("name", () => p.askUntil("Client name (e.g. Acme Corp)", required("a name")));

        const checkId = id => ClientStore.validateId(id) || (existing[id] ? `client "${id}" already exists` : null);
        let id = flags.id;
        if (id !== undefined) {
            const err = checkId(id);
            if (err) die(`--id: ${err}`);
        } else {
            id = await p.askUntil("Client id (short, stored on its tasks)", checkId, { def: ClientStore.slugify(name) });
        }

        process.stdout.write("\nS3 storage for this client's inputs and results\n");
        const endpoint = await fromFlag("endpoint", () =>
            p.askUntil("  Endpoint (e.g. s3.eu-central-1.amazonaws.com or http://minio:9000)", required("the endpoint")));
        const bucket = await fromFlag("bucket", () => p.askUntil("  Bucket", required("the bucket")));
        const region = await fromFlag("region", () => p.ask("  Region (blank if the provider does not need one)"));
        const accessKey = await fromFlag("access-key", () => p.ask("  Access key (blank: use the IAM role)"));
        let secretKey = "";
        if (accessKey) {
            secretKey = await fromFlag("secret-key", () =>
                p.askUntil("  Secret key (hidden)", required("the secret key"), { secret: true }));
        }
        const forcePathStyle = flags["force-path-style"] !== undefined
            ? truthy(flags["force-path-style"])
            : await p.yesNo("  Path-style URLs (needed by MinIO and most self-hosted S3)", false);
        const acl = await fromFlag("acl", () => p.ask("  Object ACL (\"none\" to send no ACL)", { def: "public-read" }));
        const uploadEverything = flags["upload-everything"] !== undefined
            ? truthy(flags["upload-everything"])
            : await p.yesNo("  Upload every result file for tasks without a projectId (not just all.zip)", false);
        const ignoreSSL = flags["ignore-ssl"] !== undefined
            ? truthy(flags["ignore-ssl"])
            : await p.yesNo("  Ignore SSL certificate errors", false);

        const s3 = { endpoint, bucket, region, accessKey, secretKey, forcePathStyle, signatureVersion: "4", acl, uploadEverything, ignoreSSL };

        process.stdout.write(`\nTesting write access to ${endpoint}/${bucket} ... `);
        const testErr = await new Promise(resolve => {
            try {
                s3Client.check(s3Client.build(s3), bucket, resolve);
            } catch (e) {
                resolve(e);
            }
        });
        if (testErr) {
            process.stdout.write(`FAILED\n  ${testErr.message}\n`);
            const save = truthy(flags.yes) || await p.yesNo("Save this client anyway", false);
            if (!save) die("client not added");
        } else {
            process.stdout.write("ok\n");
        }

        const token = ClientStore.newToken();
        ClientStore.update(store => {
            if (store.clients[id]) die(`client "${id}" was added meanwhile`);
            store.clients[id] = { name, token, createdAt: new Date().toISOString(), s3 };
            return store;
        });

        process.stdout.write(
            `\nClient added. The engine picks it up within a few seconds.\n\n` +
            `  name    ${name}\n` +
            `  id      ${id}\n` +
            `  token   ${token}\n` +
            `  s3      ${endpoint}/${bucket}\n\n` +
            `The client authenticates with ?token=${token}\n`
        );
    } finally {
        p.close();
    }
}

function cmdList(flags) {
    const store = ClientStore.read();
    const rows = Object.entries(store.clients).map(([id, c]) => ({
        id,
        name: c.name || id,
        token: c.token || "",
        s3: c.s3 && c.s3.endpoint ? `${c.s3.endpoint}/${c.s3.bucket}` : "(no S3)",
        createdAt: c.createdAt || "",
    }));
    // The .env TOKEN client (visible here because docker exec inherits the container's env)
    if (process.env.TOKEN) {
        rows.unshift({ id: "default", name: "(.env TOKEN, operator)", token: process.env.TOKEN, s3: "(no S3)", createdAt: "" });
    }

    if (truthy(flags.json)) {
        process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
        return;
    }
    if (!rows.length) {
        process.stdout.write("No clients. Add one with add-client.sh\n");
        return;
    }
    const cols = [["ID", "id"], ["NAME", "name"], ["TOKEN", "token"], ["S3", "s3"], ["CREATED", "createdAt"]];
    const widths = cols.map(([h, k]) => Math.max(h.length, ...rows.map(r => String(r[k]).length)));
    const line = vals => vals.map((v, i) => String(v).padEnd(widths[i])).join("  ").trimEnd() + "\n";
    process.stdout.write(line(cols.map(c => c[0])));
    rows.forEach(r => process.stdout.write(line(cols.map(([, k]) => k === "createdAt" ? r[k].slice(0, 16).replace("T", " ") : r[k]))));
}

async function cmdRemove(id, flags) {
    if (!id) die("usage: remove-client.sh <id>");
    const c = ClientStore.read().clients[id];
    if (!c) die(`no client "${id}"`);
    if (!truthy(flags.yes)) {
        const p = new Prompter();
        const ok = await p.yesNo(`Remove client "${id}" (${c.name || id})? Its token stops working; its tasks stay, visible to the operator only`, false);
        p.close();
        if (!ok) die("not removed");
    }
    ClientStore.update(store => {
        delete store.clients[id];
        return store;
    });
    process.stdout.write(`Client "${id}" removed.\n`);
}

async function cmdRotate(id, flags) {
    if (!id) die("usage: rotate-client-token.sh <id>");
    const c = ClientStore.read().clients[id];
    if (!c) die(`no client "${id}"`);
    if (!truthy(flags.yes)) {
        const p = new Prompter();
        const ok = await p.yesNo(`Replace the token of "${id}" (${c.name || id})? The old token stops working`, false);
        p.close();
        if (!ok) die("token unchanged");
    }
    const token = ClientStore.newToken();
    ClientStore.update(store => {
        if (!store.clients[id]) die(`no client "${id}"`);
        store.clients[id].token = token;
        return store;
    });
    process.stdout.write(`New token for "${id}": ${token}\n`);
}

async function main() {
    const [cmd, ...rest] = process.argv.slice(2);
    const { flags, positional } = parseArgs(rest);
    switch (cmd) {
        case "add": return cmdAdd(flags);
        case "list": return cmdList(flags);
        case "remove": return cmdRemove(positional[0], flags);
        case "rotate-token": return cmdRotate(positional[0], flags);
        default:
            die("usage: clients.js add|list|remove <id>|rotate-token <id>");
    }
}

main().catch(e => die(e.message));
