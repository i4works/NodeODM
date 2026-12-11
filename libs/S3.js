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
const async = require('async');
const fs = require('fs');
const glob = require('glob');
const path = require('path');
const logger = require('./logger');
const s3Client = require('./s3Client');
const si = require('systeminformation');

const PARALLEL_UPLOADS = 4; // Upload these many files at the same time
const MAX_UPLOAD_RETRIES = 6;
const MAX_DOWNLOAD_RETRIES = 10;
const MIN_PART_SIZE = 5 * 1024 * 1024;

// Pick multipart part size / concurrency that fit in available memory,
// as on low-powered machines we might not be able to upload many large chunks at once
function uploadTuning(memory) {
    let concurrency = 10; // Upload these many parts per file at the same time
    let partSize = 100 * 1024 * 1024;
    let memoryRequirement = partSize * concurrency * PARALLEL_UPLOADS; // Conservative

    // Try reducing concurrency first
    while (memoryRequirement > memory.available && concurrency > 1) {
        concurrency--;
        memoryRequirement = partSize * concurrency * PARALLEL_UPLOADS;
    }

    // Try reducing partSize afterwards
    while (memoryRequirement > memory.available && partSize > MIN_PART_SIZE) {
        partSize = Math.max(MIN_PART_SIZE, Math.floor(partSize * 0.8));
        memoryRequirement = partSize * concurrency * PARALLEL_UPLOADS;
    }

    return { concurrency, partSize };
}

// One S3 destination (endpoint + bucket + credentials + policy).
// Each tenant owns one instance; see libs/Tenants.js.
//
// @param name {String} label used in logs and errors (tenant id)
// @param opts {Object} { endpoint, bucket, region, accessKey, secretKey, forcePathStyle,
//                        signatureVersion, acl, uploadEverything, ignoreSSL }
class S3Storage {
    constructor(name, opts = {}) {
        this.name = name;
        this.endpoint = opts.endpoint || "";
        this.bucket = opts.bucket || "";
        this.region = opts.region || "";
        this.accessKey = opts.accessKey || "";
        this.secretKey = opts.secretKey || "";
        this.forcePathStyle = !!opts.forcePathStyle;
        this.signatureVersion = String(opts.signatureVersion || "4");
        this.acl = opts.acl !== undefined && opts.acl !== "" ? opts.acl : "public-read";
        this.uploadEverything = !!opts.uploadEverything;
        this.ignoreSSL = !!opts.ignoreSSL;
        this.client = null;
    }

    configured() {
        return !!(this.endpoint && this.bucket);
    }

    enabled() {
        return this.client !== null;
    }

    // Creates the client and verifies the bucket is writable.
    // The client is kept even if the check fails, so a temporarily
    // unreachable S3 can recover without a restart.
    initialize(cb) {
        if (!this.configured()) return cb();

        if (!(this.accessKey && this.secretKey)) {
            logger.info(`[${this.name}] S3 secret key and access key not set, using the IAM role`);
        }

        this.client = s3Client.build(this);

        s3Client.check(this.client, this.bucket, err => {
            if (!err) {
                logger.info(`[${this.name}] Connected to S3 (${this.endpoint}/${this.bucket})`);
                cb();
            } else {
                cb(new Error(`[${this.name}] Cannot connect to S3. Check the client's S3 settings: ${err.message}`));
            }
        });
    }

    _notConfigured(cb) {
        const err = new Error(`S3 is not configured for tenant "${this.name}"`);
        setImmediate(() => cb(err));
    }

    _withAcl(params) {
        if (this.acl && this.acl !== "none") params.ACL = this.acl;
        return params;
    }

    // @param srcFolder {String} folder where to find paths (on local machine)
    // @param bucket {String} S3 destination bucket (null/undefined: this storage's bucket)
    // @param dstFolder {String} prefix where to upload files on S3
    // @param paths [{String}] list of paths relative to srcFolder
    // @param cb {Function} callback
    // @param onOutput {Function} (optional) callback when output lines are available
    uploadPaths(srcFolder, bucket, dstFolder, paths, cb, onOutput) {
        if (!this.client) return this._notConfigured(cb);
        bucket = bucket || this.bucket;

        si.mem((memory) => {
            let { concurrency, partSize } = uploadTuning(memory);
            let progress = {};

            const q = async.queue((file, done) => {
                logger.debug(`[${this.name}] Uploading ${file.src} --> ${file.dest}`);
                const filename = path.basename(file.dest);
                progress[filename] = 0;

                const uploadCfg = this._withAcl({
                    Bucket: bucket,
                    Key: file.dest,
                    Body: fs.createReadStream(file.src)
                });

                this.client.upload(uploadCfg, { partSize, queueSize: concurrency }, err => {
                    if (err) {
                        logger.debug(err);
                        const msg = `Cannot upload file to S3: ${err.message} (${err.code}), retrying... ${file.retries}`;
                        if (onOutput) onOutput(msg);
                        if (file.retries < MAX_UPLOAD_RETRIES) {
                            file.retries++;
                            concurrency = Math.max(1, Math.floor(concurrency * 0.66));
                            progress[filename] = 0;

                            setTimeout(() => {
                                q.push(file, errHandler);
                                done();
                            }, (2 ** file.retries) * 1000);
                        } else {
                            done(new Error(msg));
                        }
                    } else done();
                }).on('httpUploadProgress', p => {
                    const perc = Math.round((p.loaded / p.total) * 100);
                    if (perc % 5 == 0 && progress[filename] < perc) {
                        progress[filename] = perc;
                        if (onOutput) {
                            onOutput(`Uploading ${filename}... ${progress[filename]}%`);
                            if (progress[filename] == 100) {
                                onOutput(`Finalizing ${filename} upload, this could take a bit...`);
                            }
                        }
                    }
                });
            }, PARALLEL_UPLOADS);

            let cbCalled = false;
            const errHandler = (err) => {
                if (err) {
                    q.kill();
                    if (!cbCalled) {
                        cbCalled = true;
                        cb(err);
                    }
                }
            };

            let uploadList = [];

            paths.forEach((p) => {
                const fullPath = path.join(srcFolder, p);

                // Skip non-existing items
                if (!fs.existsSync(fullPath)) return;

                if (fs.lstatSync(fullPath).isDirectory()) {
                    let globPaths = glob.sync(`${p}/**`, {
                        cwd: srcFolder,
                        nodir: true,
                        nosort: true,
                    });

                    globPaths.forEach((gp) => {
                        uploadList.push({
                            src: path.join(srcFolder, gp),
                            dest: path.join(dstFolder, gp),
                            retries: 0,
                        });
                    });
                } else {
                    uploadList.push({
                        src: fullPath,
                        dest: path.join(dstFolder, p),
                        retries: 0,
                    });
                }
            });

            q.drain = () => {
                if (!cbCalled) {
                    cbCalled = true;
                    cb();
                }
            };

            if (onOutput) onOutput(`Uploading ${uploadList.length} files to S3...`);
            if (uploadList.length === 0) q.drain();
            else q.push(uploadList, errHandler);
        });
    }

    // @param key {String} destination key in the bucket
    // @param src {String|Object} file path, or an object to upload as JSON
    // @param cb {Function} callback
    // @param onOutput {Function} (optional) callback when output lines are available
    uploadSingle(key, src, cb, onOutput) {
        if (!this.client) return this._notConfigured(cb);

        si.mem((memory) => {
            let { concurrency, partSize } = uploadTuning(memory);
            let progress = 0;
            let retries = 0;

            const upload = () => {
                const params = this._withAcl({
                    Bucket: this.bucket,
                    Key: key,
                    Body: typeof src === "string" ? fs.createReadStream(src) : JSON.stringify(src),
                });

                this.client.upload(params, { partSize, queueSize: concurrency }, (err) => {
                    if (err) {
                        logger.debug(err);
                        const msg = `Cannot upload file ${key} to S3: ${err.code}, retrying... ${retries}`;
                        if (onOutput) onOutput(msg);
                        if (retries < MAX_UPLOAD_RETRIES) {
                            retries++;
                            concurrency = Math.max(1, Math.floor(concurrency * 0.66));
                            progress = 0;
                            setTimeout(upload, 2 ** retries * 1000);
                        } else {
                            cb(new Error(msg));
                        }
                    } else cb();
                }).on("httpUploadProgress", (p) => {
                    const perc = Math.round((p.loaded / p.total) * 100);
                    if (perc % 5 == 0 && progress < perc) {
                        progress = perc;
                        if (onOutput) {
                            onOutput(`Uploading ${key}... ${progress}%`);
                            if (progress == 100) {
                                onOutput(`Finalizing ${key} upload, this could take a bit...`);
                            }
                        }
                    }
                });
            };

            upload();
        });
    }

    // @param key {String} Source key in the bucket
    // @param dest {String} Destination file path
    // @param cb {Function} Callback
    downloadPath(key, dest, cb) {
        if (!this.client) return this._notConfigured(cb);

        let retries = 0;
        let finished = false;
        const done = (err) => {
            if (finished) return;
            finished = true;
            cb(err);
        };

        const dl = () => {
            const writeStream = fs.createWriteStream(dest);
            const readStream = this.client.getObject({
                Bucket: this.bucket,
                Key: key,
            }).createReadStream();

            let failed = false;
            const onError = (err) => {
                if (failed || finished) return;
                failed = true;
                readStream.unpipe(writeStream);
                writeStream.end();
                if (retries >= MAX_DOWNLOAD_RETRIES || (err && err.code === "NoSuchKey")) {
                    done(new Error(`Cannot download ${key}: ${err.message || err}`));
                } else {
                    retries++;
                    setTimeout(dl, Math.min(30, 2 ** retries) * 500);
                }
            };

            // Errors from S3 (missing key, auth, network) are emitted on the
            // read stream; without a handler they would crash the process.
            readStream.on('error', onError);
            writeStream.on('error', onError);
            writeStream.on('finish', () => { if (!failed) done(); });
            readStream.pipe(writeStream);
        };

        dl();
    }
}

module.exports = S3Storage;
