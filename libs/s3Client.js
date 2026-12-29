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

// Builds an AWS.S3 client from a client's S3 settings and checks it.
// Shared by libs/S3.js (server) and scripts/clients.js (CLI), so it must not
// require ../config or ./logger.

const AWS = require('aws-sdk');
const https = require('https');

// @param s3 {Object} { endpoint, region, accessKey, secretKey, forcePathStyle, signatureVersion, ignoreSSL }
function build(s3) {
    const cfg = {
        endpoint: new AWS.Endpoint(s3.endpoint),
        signatureVersion: "v" + String(s3.signatureVersion || "4"),
        s3ForcePathStyle: !!s3.forcePathStyle,
    };
    if (s3.region) cfg.region = s3.region;

    // Slow client networks: the SDK default (120s of socket inactivity) kills
    // multipart uploads that are merely slow. Allow long idle periods, fail
    // fast on connect, and let the SDK retry a failed part on its own
    // instead of our wrapper restarting the whole file from 0%.
    cfg.httpOptions = {
        timeout: 15 * 60 * 1000,
        connectTimeout: 30 * 1000,
    };
    cfg.maxRetries = 10;

    if (s3.ignoreSSL) {
        cfg.httpOptions.agent = new https.Agent({ rejectUnauthorized: false });
    }
    // Without keys the SDK falls back to the IAM role / environment credentials
    if (s3.accessKey && s3.secretKey) {
        cfg.accessKeyId = s3.accessKey;
        cfg.secretAccessKey = s3.secretKey;
    }
    return new AWS.S3(cfg);
}

// Verifies the bucket is writable (same check the server always did).
function check(client, bucket, cb) {
    client.putObject({ Bucket: bucket, Key: 'test.txt', Body: '' }, err => {
        if (err) cb(new Error(`${err.message} (${err.code})`));
        else cb();
    });
}

module.exports = { build, check };
