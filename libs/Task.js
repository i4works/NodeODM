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

const config = require('../config');
const async = require('async');
const os = require('os');
const assert = require('assert');
const logger = require('./logger');
const fs = require('fs');
const path = require('path');
const rmdir = require('rimraf');
const odmRunner = require('./odmRunner');
const odmInfo = require('./odmInfo');
const processRunner = require('./processRunner');
const Directories = require('./Directories');
const kill = require('tree-kill');
const request = require('request');
const utils = require('./utils');
const archiver = require('archiver');

const stream = require("stream");
const { parser } = require("stream-json");
const { ignore } = require("stream-json/filters/Ignore");
const { streamArray } = require("stream-json/streamers/StreamArray");
const readline = require("readline");
const utm = require("utm");

const statusCodes = require('./statusCodes');
const AbstractTask = require('./AbstractTask');

module.exports = class Task extends AbstractTask {
    constructor(
        uuid,
        projectId,
        imageLinks = [],
        name,
        options = [],
        webhook = null,
        skipPostProcessing = true,
        outputs = [],
        output,
        dateCreated = new Date().getTime(),
        imagesCountEstimate = -1
    ) {
        super();

        assert(uuid !== undefined, "uuid must be set");
        assert(projectId !== undefined, "projectId must be set");

        this.uuid = uuid;
        this.projectId = projectId;
        this.imageLinks = imageLinks;
        this.name = name !== "" ? name : "Task of " + new Date().toISOString();
        this.dateCreated = isNaN(parseInt(dateCreated))
            ? new Date().getTime()
            : parseInt(dateCreated);
        this.dateStarted = 0;
        this.processingTime = -1;
        this.setStatus(statusCodes.RUNNING);
        this.options = options;
        this.gcpFiles = [];
        this.geoFiles = [];
        this.alignFiles = [];
        this.imageGroupsFiles = [];
        this.output = output || [];
        this.runningProcesses = [];
        this.activeDownloads = new Set(); // S3 image downloads in flight (handles with abort())
        this.webhook = webhook;
        this.skipPostProcessing = skipPostProcessing;
        this.outputs = utils.parseUnsafePathsList(outputs);
        this.progress = 0;

        this.imagesCountEstimate = imagesCountEstimate;
        this.initialized = false;
        this.onInitialize = []; // Events to trigger on initialization
    }

    initialize(done, additionalSteps = []) {
        async.series(additionalSteps.concat(this.setPostProcessingOptsSteps(), [
            // Read images info
            cb => {
                fs.readdir(this.getImagesFolderPath(), (err, files) => {
                    if (err) cb(err);
                    else {
                        this.images = files;
                        logger.debug(`Found ${this.images.length} images for ${this.uuid}`);
                        cb(null);
                    }
                });
            },

            // Find GCP (if any)
            cb => {
                fs.readdir(this.getGcpFolderPath(), (err, files) => {
                    if (err) cb(err);
                    else {
                        files.forEach(file => {
                            if (/^geo\.txt$/gi.test(file)) {
                                this.geoFiles.push(file);
                            } else if (/^image_groups\.txt$/gi.test(file)) {
                                this.imageGroupsFiles.push(file);
                            } else if (/\.txt$/gi.test(file)) {
                                this.gcpFiles.push(file);
                            } else if (/^align\.(tif|laz|las)$/gi.test(file)) {
                                this.alignFiles.push(file);
                            }
                            logger.debug(file);
                        });
                        logger.debug(`Found ${this.gcpFiles.length} GCP files (${this.gcpFiles.join(" ")}) for ${this.uuid}`);
                        logger.debug(`Found ${this.geoFiles.length} GEO files (${this.geoFiles.join(" ")}) for ${this.uuid}`);
                        logger.debug(`Found ${this.imageGroupsFiles.length} image groups files (${this.imageGroupsFiles.join(" ")}) for ${this.uuid}`);
                        logger.debug(`Found ${this.alignFiles.length} alignment files (${this.alignFiles.join(" ")}) for ${this.uuid}`);

                        cb(null);
                    }
                });
            }
        ]), err => {
            // Status might have changed due to user action
            // in which case we leave it unchanged
            if (this.getStatus() === statusCodes.RUNNING) {
                if (err) this.setStatus(statusCodes.FAILED, { errorMessage: err.message });
                else this.setStatus(statusCodes.QUEUED);
            }
            this.initialized = true;
            this.onInitialize.forEach(evt => evt(this));
            this.onInitialize = [];
            done(err, this);
        });
    }

    setPostProcessingOptsSteps() {

        const autoSet = (opt) => {
            return cb => {
                // If we need to post process results
                // if opt is supported
                // we automatically add the opt to the task options by default
                if (this.skipPostProcessing) cb();
                else {
                    odmInfo.supportsOption(opt, (err, supported) => {
                        if (err) {
                            console.warn(`Cannot check for supported option ${opt}: ${err}`);
                        } else if (supported) {
                            if (!this.options.find(o => o.name === opt)) {
                                this.options.push({ name: opt, value: true });
                            }
                        }
                        cb();
                    });
                }
            }
        };

        return [
            autoSet("pc-ept"),
            autoSet("cog"),
            autoSet("gltf")
        ];
    }

    static CreateFromSerialized(taskJson, done) {
        const task = new Task(
            taskJson.uuid,
            taskJson.projectId,
            taskJson.imageLinks,
            taskJson.name,
            taskJson.options,
            taskJson.webhook,
            taskJson.skipPostProcessing,
            taskJson.outputs,
            taskJson.output,
            taskJson.dateCreated
        );

        task.initialize((err, task) => {
            if (err) done(err);
            else {
                // Override default values with those
                // provided in the taskJson
                for (let k in taskJson) {
                    task[k] = taskJson[k];
                }

                // Tasks that were running should be put back to QUEUED state
                if (task.status.code === statusCodes.RUNNING) {
                    task.status.code = statusCodes.QUEUED;
                }
                done(null, task);
            }
        });
    }

    // Get path where images are stored for this task
    // (relative to nodejs process CWD)
    getImagesFolderPath() {
        return path.join(this.getProjectFolderPath(), "images");
    }

    // Get path where GCP file(s) are stored
    // (relative to nodejs process CWD)
    getGcpFolderPath() {
        return path.join(this.getProjectFolderPath(), "gcp");
    }

    // Get path of project (where all images and assets folder are contained)
    // (relative to nodejs process CWD)
    getProjectFolderPath() {
        return path.join(Directories.data, this.uuid);
    }

    // Get the path of the archive where all assets
    // outputted by this task are stored.
    getAssetsArchivePath(filename) {
        if (filename == "all.zip") {
            // OK, do nothing
        } else if (filename == "mesh.zip") {
            // Also OK, do nothing
        } else {
            return false; // Invalid
        }

        return path.join(this.getProjectFolderPath(), filename);
    }

    // Deletes files and folders related to this task
    cleanup(cb) {
        if (this.initialized) rmdir(this.getProjectFolderPath(), cb);
        else this.onInitialize.push(() => {
            rmdir(this.getProjectFolderPath(), cb);
        });
    }

    setStatus(code, extra) {
        this.status = {
            code: code,
        };
        for (let k in extra) {
            this.status[k] = extra[k];
        }
    }

    updateProgress(globalProgress) {
        globalProgress = Math.min(100, Math.max(0, globalProgress));

        // Progress updates are asynchronous (via UDP)
        // so things could be out of order. We ignore all progress
        // updates that are lower than what we might have previously received.
        if (globalProgress >= this.progress) {
            this.progress = globalProgress;
        }

        const endWithOption = this.options.filter(e => e.name === 'end-with');
        if (!(endWithOption && endWithOption.value === 'opensfm')) this.callWebhooks(); // no need to send progress for initial progressing
    }

    updateProcessingTime(resetTime) {
        this.processingTime = (resetTime || this.dateStarted === 0) ?
            -1 :
            new Date().getTime() - this.dateStarted;
    }

    startTrackingProcessingTime() {
        this.updateProcessingTime();
        if (!this._updateProcessingTimeInterval) {
            this._updateProcessingTimeInterval = setInterval(() => {
                this.updateProcessingTime();
            }, 1000);
        }
    }

    stopTrackingProcessingTime(resetTime) {
        this.updateProcessingTime(resetTime);
        if (this._updateProcessingTimeInterval) {
            clearInterval(this._updateProcessingTimeInterval);
            this._updateProcessingTimeInterval = null;
        }
    }

    getStatus() {
        return this.status.code;
    }

    isCanceled() {
        return this.status.code === statusCodes.CANCELED;
    }

    isRunning() {
        return this.status.code === statusCodes.RUNNING;
    }

    // Cancels the current task (unless it's already canceled)
    cancel(cb) {
        if (this.status.code !== statusCodes.CANCELED) {
            let wasRunning = this.status.code === statusCodes.RUNNING;
            this.setStatus(statusCodes.CANCELED);

            if (wasRunning) {
                this.runningProcesses.forEach((proc) => {
                    // TODO: this does NOT guarantee that
                    // the process will immediately terminate.
                    // For eaxmple in the case of the ODM process, the process will continue running for a while
                    // This might need to be fixed on ODM's end.

                    // During testing, proc is undefined
                    if (proc) kill(proc.pid);
                });
                this.runningProcesses = [];
            }

            // Stop S3 image downloads: otherwise their retries can outlive the
            // task and write into data/<uuid> of a new task with the same UUID
            if (this.activeDownloads) {
                this.activeDownloads.forEach(dl => dl.abort());
                this.activeDownloads.clear();
            }

            this.stopTrackingProcessingTime(true);
            cb(null);
        } else {
            cb(new Error("Task already cancelled"));
        }
    }

    // Starts processing the task with OpenDroneMap
    // This will spawn a new process.
    start(done) {
        // Identifies this run. A cancel + restart starts a new run while
        // callbacks of the old one (e.g. S3 downloads) may still be pending.
        const runId = this.runId = (this.runId || 0) + 1;
        const isStaleRun = () => this.runId !== runId;

        // True when this run should stop: it was superseded, the task was
        // canceled, or its folder was removed (task removed via /task/remove).
        const isAbandoned = () => isStaleRun() ||
            this.isCanceled() ||
            !fs.existsSync(this.getProjectFolderPath());

        const finished = (error) => {
            if (isStaleRun()) {
                // A newer run owns this task (and its running queue slot)
                logger.warn(`Ignoring completion of a superseded run of ${this.uuid}`);
                return;
            }

            if (this.isCanceled() || !fs.existsSync(this.getProjectFolderPath())) {
                // Canceled/removed while working: nothing to write or upload
                logger.info(`Task ${this.uuid} was canceled or removed, skipping task output`);
                done(error);
                return;
            }

            const taskOutputFile = path.join(
                this.getProjectFolderPath(),
                "task_output.txt"
            );

            try {
                fs.writeFileSync(taskOutputFile, this.output.join("\n"));
            } catch (e) {
                logger.warn(`Cannot write task output for ${this.uuid}: ${e.message}`);
                this.stopTrackingProcessingTime();
                done(error || e);
                return;
            }

            this.storage().uploadSingle(
                `project/${this.projectId}/process/${this.uuid}/task_output.txt`,
                taskOutputFile,
                (uploadError) => {
                    if (uploadError) console.log(uploadError);
                    else console.log('task_output file sent...');

                    this.updateProgress(100);
                    this.stopTrackingProcessingTime();
                    done(error);
                },
                () => { }
            )
        };

        const postProcess = () => {
            const nexusPath = (name) => path.join(this.getProjectFolderPath(), 'nexus', name);
            const hasData = (p) => {
                try { return fs.statSync(p).size > 0; } catch (e) { return false; }
            };

            // Runs a Nexus post-processing step whose failure doesn't fail the
            // task. Skipped when its input wasn't produced. A canceled/removed task
            // still stops here.
            const optionalNexusStep = (type, inputFile) => (done) => {
                if (inputFile && !hasData(inputFile)) {
                    this.output.push(`Skipping ${type}: ${path.basename(inputFile)} was not produced`);
                    return done();
                }
                this.runPostProcess(type)((err) => {
                    if (err && isAbandoned()) return done(err);
                    if (err) this.output.push(`Warning: ${type} failed (${err.message}), continuing without Nexus`);
                    done();
                });
            };

            // Runs a tool, remembered so cancel() can kill it; err unless it exits 0.
            const runTool = (runner, opts, cb) => {
                this.runningProcesses.push(runner(opts, (err, code) => {
                    if (err) return cb(err);
                    if (code !== 0) return cb(new Error(`Process exited with code ${code}`));
                    cb();
                }, (output) => this.output.push(output)));
            };

            // nxsbuild packs the texture under each node into one image of at
            // most ~16K and, when it doesn't fit, exits 0 without writing
            // anything. A survey textured at full photo resolution doesn't fit,
            // so build from downscaled copies of the atlases (UVs are
            // normalized; mesh.zip keeps the originals), then retry with
            // smaller nodes (-f, faces per node; its default is 32768).
            // Failing all attempts doesn't fail the task.
            const NEXUS_NODE_FACES = [null, 16384, 8192];
            const buildNexus = (done) => {
                // Absolute: nxsbuild runs in the nexus folder (for its temporary files)
                const nexusDir = path.resolve(nexusPath(''));
                const texturing = path.resolve(this.getProjectFolderPath(), 'odm_texturing');
                const objName = 'odm_textured_model_geo.obj';
                const mtlName = 'odm_textured_model_geo.mtl';
                const workDir = path.join(nexusDir, 'build');
                const outputFile = path.join(nexusDir, 'nexus.nxs');
                const budget = parseFloat(process.env.NEXUS_TEXTURE_BUDGET_MPX);
                const budgetMpx = budget >= 0 ? budget : 1024;
                let srcDir = texturing;

                if (!hasData(path.join(texturing, objName))) {
                    this.output.push(`Skipping Nexus: ${objName} was not produced`);
                    return done();
                }
                const cleanup = (cb) => rmdir(workDir, () => cb());
                const finish = (err) => cleanup(() => {
                    // A failed nxsbuild can leave a partial nexus.nxs: never compress/upload it
                    if (err || isAbandoned()) {
                        try { fs.unlinkSync(outputFile); } catch (e) { /* not there */ }
                    }
                    if (isAbandoned()) return done(err || new Error('Task canceled'));
                    if (err) this.output.push(`Warning: ${err.message}, continuing without Nexus`);
                    done();
                });

                const attempt = (i) => {
                    if (isAbandoned()) return finish();
                    if (i >= NEXUS_NODE_FACES.length) return finish(new Error('nxsbuild produced no output'));
                    const nodeFaces = NEXUS_NODE_FACES[i];
                    if (i > 0) this.output.push(`nxsbuild produced no output, retrying with smaller nodes (${nodeFaces} faces)`);
                    try { fs.unlinkSync(outputFile); } catch (e) { /* not there */ }
                    runTool(processRunner.runNxsBuild, {
                        inputOBJFile: path.join(srcDir, objName),
                        inputMTLFile: path.join(srcDir, mtlName),
                        outputFile,
                        nodeFaces,
                        cwd: nexusDir
                    }, (err) => {
                        if (isAbandoned()) return finish();
                        if (!err && hasData(outputFile)) {
                            this.updateProgress(93);
                            return finish();
                        }
                        if (err) this.output.push(`nxsbuild failed: ${err.message}`);
                        attempt(i + 1);
                    });
                };

                cleanup(() => runTool(processRunner.runNexusTextures, {
                    inputOBJFile: path.join(texturing, objName),
                    outputDir: workDir,
                    budgetMpx
                }, (err) => {
                    if (isAbandoned()) return finish();
                    if (err) this.output.push(`Could not downscale textures for Nexus (${err.message}), using the originals`);
                    else if (fs.existsSync(path.join(workDir, objName))) srcDir = workDir;
                    attempt(0);
                }));
            };

            const createZipArchive = (outputFilename, files) => {
                return (done) => {
                    this.output.push(`Compressing ${outputFilename}\n`);

                    const zipFile = path.resolve(this.getAssetsArchivePath(outputFilename));
                    const sourcePath = !config.test ?
                        this.getProjectFolderPath() :
                        path.join("tests", "processing_results");

                    const pathsToArchive = [];
                    files.forEach((f) => {
                        if (fs.existsSync(path.resolve(sourcePath, f))) {
                            pathsToArchive.push(f);
                        }
                    });

                    processRunner.sevenZip(
                        {
                            destination: zipFile,
                            pathsToArchive,
                            cwd: sourcePath,
                        },
                        (err, code, _) => {
                            if (err) {
                                logger.error(
                                    `Could not archive .zip file: ${err.message}`
                                );
                                done(err);
                            } else {
                                if (code === 0) {
                                    this.updateProgress(97);
                                    done();
                                } else
                                    done(
                                        new Error(
                                            `Could not archive .zip file, 7z exited with code ${code}`
                                        )
                                    );
                            }
                        }
                    );
                };
            };

            const createZipArchiveLegacy = (outputFilename, files) => {
                return (done) => {
                    this.output.push(`Compressing ${outputFilename}\n`);

                    let output = fs.createWriteStream(
                        this.getAssetsArchivePath(outputFilename)
                    );
                    let archive = archiver.create("zip", {
                        zlib: { level: 1 }, // Sets the compression level (1 = best speed since most assets are already compressed)
                    });

                    archive.on("finish", () => {
                        this.updateProgress(97);
                        // TODO: is this being fired twice?
                        done();
                    });

                    archive.on("error", (err) => {
                        logger.error(
                            `Could not archive .zip file: ${err.message}`
                        );
                        done(err);
                    });

                    archive.pipe(output);
                    let globs = [];

                    const sourcePath = !config.test ?
                        this.getProjectFolderPath() :
                        path.join("tests", "processing_results");

                    // Process files and directories first
                    files.forEach((file) => {
                        let filePath = path.join(sourcePath, file);

                        // Skip non-existing items
                        if (!fs.existsSync(filePath)) return;

                        let isGlob = /\*/.test(file),
                            isDirectory =
                                !isGlob && fs.lstatSync(filePath).isDirectory();

                        if (isDirectory) {
                            archive.directory(filePath, file);
                        } else if (isGlob) {
                            globs.push(filePath);
                        } else {
                            archive.file(filePath, { name: file });
                        }
                    });

                    // Check for globs
                    if (globs.length !== 0) {
                        let pending = globs.length;

                        globs.forEach((pattern) => {
                            fs.glob(pattern, (err, files) => {
                                if (err) done(err);
                                else {
                                    files.forEach((file) => {
                                        if (fs.lstatSync(file).isFile()) {
                                            archive.file(file, {
                                                name: path.basename(file),
                                            });
                                        } else {
                                            logger.debug(
                                                `Could not add ${file} from glob`
                                            );
                                        }
                                    });

                                    if (--pending === 0) {
                                        archive.finalize();
                                    }
                                }
                            });
                        });
                    } else {
                        archive.finalize();
                    }
                };
            };

            const runPostProcessingScript = () => {
                return (done) => {
                    this.runningProcesses.push(
                        processRunner.runPostProcessingScript({
                            projectFolderPath: this.getProjectFolderPath()
                        }, (err, code, _) => {
                            if (err) done(err);
                            else {
                                if (code === 0) {
                                    this.updateProgress(93);
                                    done();
                                } else done(new Error(`Postprocessing failed (${code})`));
                            }
                        },
                            (output) => {
                                this.output.push(output);
                            }))
                };
            };

            // All paths are relative to the project directory (./data/<uuid>/)
            let allPaths = ['odm_orthophoto/odm_orthophoto.tif',
                'odm_orthophoto/odm_orthophoto.tfw',
                'odm_orthophoto/odm_orthophoto.png',
                'odm_orthophoto/odm_orthophoto.wld',
                'odm_orthophoto/odm_orthophoto.mbtiles',
                'odm_orthophoto/odm_orthophoto.kmz',
                'odm_orthophoto/odm_orthophoto_extent.dxf',
                'odm_orthophoto/cutline.gpkg',
                'odm_georeferencing', 'odm_texturing',
                'odm_dem/dsm.tif', 'odm_dem/dtm.tif', 'dsm_tiles', 'dtm_tiles',
                'odm_dem/dsm.euclideand.tif', 'odm_dem/dtm.euclideand.tif',
                'orthophoto_tiles', 'entwine_pointcloud',
                '3d_tiles',
                'images.json', 'cameras.json',
                'task_output.txt', 'log.json',
                'odm_report'];

            // Did the user request different outputs than the default?
            if (this.outputs.length > 0) allPaths = this.outputs;
            else allPaths = ["odm_orthophoto/odm_orthophoto.tif", "odm_georeferencing"];

            let tasks = [];

            if (config.test) {
                if (config.testSkipOrthophotos) {
                    logger.info("Test mode will skip orthophoto generation");

                    // Exclude these folders from the all.zip archive
                    [
                        "odm_orthophoto/odm_orthophoto.tif",
                        "odm_orthophoto/odm_orthophoto.mbtiles",
                        "orthophoto_tiles",
                    ].forEach((dir) => {
                        allPaths.splice(allPaths.indexOf(dir), 1);
                    });
                }

                if (config.testSkipDems) {
                    logger.info("Test mode will skip DEMs generation");

                    // Exclude these folders from the all.zip archive
                    [
                        "odm_dem/dsm.tif",
                        "odm_dem/dtm.tif",
                        "dsm_tiles",
                        "dtm_tiles",
                    ].forEach((p) => {
                        allPaths.splice(allPaths.indexOf(p), 1);
                    });
                }

                if (config.testSeconds) {
                    logger.info(
                        `Test mode will sleep for ${config.testSeconds} seconds before finishing processing`
                    );
                    tasks.push((done) =>
                        setTimeout(done, config.testSeconds * 1000)
                    );
                }

                if (config.testFailTasks) {
                    logger.info("Test mode will fail the task");
                    tasks.push((done) => done(new Error("Test fail")));
                }
            }

            // postprocess.sh is still here for legacy/backward compatibility
            // purposes, but we might remove it in the future. The new logic
            // instructs the processing engine to do the necessary processing
            // of outputs without post processing steps (build EPT).
            // We're leaving it here only for Linux/docker setups, but will not
            // be triggered on Windows.
            if (!this.skipPostProcessing && !this.projectId) {
                if (os.platform() !== "win32") {
                    tasks.push(runPostProcessingScript());
                }
            }

            // Sahagozu specific postProcesses


            const endWithOption = this.options.filter(o => o.name === "end-with").pop();

            if (endWithOption && endWithOption.value === "opensfm") {
                const pipeline = fs.createReadStream(path.join(this.getProjectFolderPath(), 'opensfm', 'reconstruction.json')).pipe(parser());

                // filter out points array to reduce size
                const jsonStream = pipeline.pipe(ignore({ filter: /points/ })).pipe(streamArray())

                const reconstructionArray = [];
                jsonStream.on("data", ({ value }) => reconstructionArray.push(value));
                jsonStream.on("end", () => {
                    this.storage().uploadSingle(
                        `project/${this.projectId}/process/${this.uuid}/ai/reconstruction.json`,
                        reconstructionArray,
                        (err) => {
                            if (!err) this.output.push('Uploaded reconstruction.json, continuing');

                            this.stopTrackingProcessingTime();
                            this.setStatus(statusCodes.COMPLETED);
                            this.callWebhooks();
                            done();
                        }
                    )
                });
                return;
            }

            if (this.projectId && (allPaths.includes('odm_georeferencing') || allPaths.includes('odm_georeferencing/odm_georeferenced_model.laz') || allPaths.includes('entwine_pointcloud'))) {
                // write SRS/projection into ept.json
                tasks.push(this.runPostProcess('pointcloud_post'));
            }

            if (this.projectId && allPaths.includes('odm_orthophoto') || allPaths.includes('odm_orthophoto/odm_orthophoto.tif')) {
                // orthophoto output is wanted, run necessary post processing
                tasks.push(this.runPostProcess('orthophoto'));
            }

            if (this.projectId && allPaths.includes('odm_texturing') || allPaths.includes('odm_texturing/odm_textured_model.obj')) {
                // mesh output is wanted, run necessary post processing
                if (!fs.existsSync(path.join(this.getProjectFolderPath(), 'nexus'))) {
                    fs.mkdirSync(path.join(this.getProjectFolderPath(), 'nexus'));
                }

                // Nexus is optional: the mesh is also delivered as mesh.zip
                // (with mesh.glb), so a failed nxsbuild/nxscompress must not
                // fail the task. Start clean so a rerun can't upload stale files.
                tasks.push(done => {
                    [nexusPath('nexus.nxs'), nexusPath('nexus.nxz')].forEach(f => {
                        try { fs.unlinkSync(f); } catch (e) { /* not there */ }
                    });
                    done();
                });
                tasks.push(buildNexus);
                tasks.push(optionalNexusStep('mesh_post', nexusPath('nexus.nxs')));
            }


            const archiveFunc = config.has7z
                ? createZipArchive
                : createZipArchiveLegacy;
            if (!this.projectId)
                tasks.push(archiveFunc("all.zip", allPaths));

            // Upload to S3 all paths + all.zip file (if config says so)
            if (this.storage().enabled()) {
                if (!this.projectId) {
                    // regular s3 upload
                    tasks.push((done) => {
                        let s3Paths;
                        if (this.storage().uploadEverything) {
                            s3Paths = ["all.zip"].concat(allPaths);
                        } else {
                            s3Paths = ["all.zip"];
                        }

                        this.storage().uploadPaths(
                            this.getProjectFolderPath(),
                            this.storage().bucket,
                            this.uuid,
                            s3Paths,
                            (err) => {
                                if (!err) this.output.push("Done uploading to S3!");
                                done(err);
                            },
                            (output) => this.output.push(output)
                        );
                    });
                } else {
                    // sg s3 uplaod
                    if (allPaths.includes('odm_georeferencing') || allPaths.includes('odm_georeferencing/odm_georeferenced_model.laz')) {
                        tasks.push((done) => {
                            this.storage().uploadSingle(
                                `project/${this.projectId}/process/${this.uuid}/pointcloud/${this.uuid}_pointcloud.laz`,
                                path.join(this.getProjectFolderPath(), 'odm_georeferencing', 'odm_georeferenced_model.laz'),
                                (err) => {
                                    if (!err) this.output.push('Uploaded pointcloud, continuing')
                                    done(err);
                                },
                                (output) => this.output.push(output)
                            )
                        });
                        tasks.push((done) => {
                            this.storage().uploadPaths(
                                this.getProjectFolderPath(),
                                this.storage().bucket,
                                `project/${this.projectId}/process/${this.uuid}`,
                                ['entwine_pointcloud'],
                                (err) => {
                                    if (!err) this.output.push('Done uploading entwine_pointcloud, continuing');
                                    done(err);
                                },
                                (output) => this.output.push(output)
                            )
                        });
                        tasks.push(done => {
                            this.callWebhooks('pointcloud');
                            done(null);
                        });
                    }

                    if (allPaths.includes('odm_orthophoto') || allPaths.includes('odm_orthophoto/odm_orthophoto.tif')) {
                        tasks.push((done) => {
                            this.storage().uploadSingle(
                                `project/${this.projectId}/process/${this.uuid}/orthophoto/orthophoto-cog.tif`,
                                path.join(this.getProjectFolderPath(), 'odm_orthophoto', 'odm_orthophoto-cog.tif'),
                                (err) => {
                                    if (!err) this.output.push('Uploaded orthophoto, continuing');
                                    done(err);
                                },
                                (output) => this.output.push(output)
                            )
                        });

                        tasks.push(done => {
                            this.callWebhooks('orthophoto');
                            done(null);
                        });
                    }

                    if (allPaths.includes("odm_dem/dsm.tif")) {
                        tasks.push((done) => {
                            this.storage().uploadSingle(
                                `project/${this.projectId}/process/${this.uuid}/dem/dsm.tif`,
                                path.join(
                                    this.getProjectFolderPath(),
                                    "odm_dem",
                                    "dsm.tif"
                                ),
                                (err) => {
                                    if (!err)
                                        this.output.push(
                                            "Uploaded dsm, continuing"
                                        );
                                    done(err);
                                },
                                (output) => this.output.push(output)
                            );
                        });

                        tasks.push(done => {
                            this.callWebhooks('dsm');
                            done(null);
                        });
                    }

                    if (allPaths.includes("odm_dem/dtm.tif")) {
                        tasks.push((done) => {
                            this.storage().uploadSingle(
                                `project/${this.projectId}/process/${this.uuid}/dem/dtm.tif`,
                                path.join(
                                    this.getProjectFolderPath(),
                                    "odm_dem",
                                    "dtm.tif"
                                ),
                                (err) => {
                                    if (!err)
                                        this.output.push(
                                            "Uploaded dtm, continuing"
                                        );
                                    done(err);
                                },
                                (output) => this.output.push(output)
                            );
                        });

                        tasks.push(done => {
                            this.callWebhooks('dtm');
                            done(null);
                        });
                    }

                    if (allPaths.includes('odm_texturing') || allPaths.includes('odm_texturing/odm_textured_model.obj')) {
                        const meshCanditatePaths = fs.readdirSync(path.join(this.getProjectFolderPath(), 'odm_texturing'));
                        const meshPaths = meshCanditatePaths.filter(p => {
                            if (!p.includes('geo'))
                                return false;

                            if (p.substr(-4) === 'conf')
                                return false;

                            return true;
                        }).map(e => path.join(this.getProjectFolderPath(), 'odm_texturing', e));


                        // mesh.zip holds the mesh as mesh.*: stage renamed copies
                        // (hard links; the OBJ and MTL are rewritten to point at
                        // mesh.*) instead of renaming odm_texturing, which a
                        // rerun of the post-processing (Nexus, mesh.zip) needs.
                        tasks.push(done => {
                            const stageDir = path.resolve(this.getProjectFolderPath(), 'mesh_zip');
                            const meshName = (f) => path.basename(f).replace('odm_textured_model_geo', 'mesh');
                            const staged = [];
                            const finish = (err) => rmdir(stageDir, () => done(err));

                            const rewriteObj = (src, dst, cb) => {
                                const rs = fs.createReadStream(src);
                                const ws = fs.createWriteStream(dst);
                                let failed = false;
                                const fail = (err) => { if (!failed) { failed = true; rs.destroy(); ws.destroy(); cb(err); } };
                                rs.on('error', fail);
                                ws.on('error', fail);
                                const rl = readline.createInterface({ input: rs, crlfDelay: Infinity });
                                rl.on('error', fail); // newer Node re-emits input errors here
                                rl.on('line', l => ws.write(l.substr(0, 6) === 'mtllib' ? 'mtllib mesh.mtl\n' : l + '\n'));
                                rl.on('close', () => { if (!failed) ws.end(() => cb()); });
                            };

                            rmdir(stageDir, () => {
                                try {
                                    fs.mkdirSync(stageDir, { recursive: true });
                                } catch (e) {
                                    return finish(e);
                                }
                                async.eachSeries(meshPaths, (f, cb) => {
                                    const dst = path.join(stageDir, meshName(f));
                                    staged.push(dst);
                                    try {
                                        if (f.endsWith('.obj')) return rewriteObj(f, dst, cb);
                                        if (f.endsWith('.mtl')) {
                                            fs.writeFileSync(dst, fs.readFileSync(f, 'utf-8').replace(/odm_textured_model_geo/g, 'mesh'));
                                        } else {
                                            try { fs.linkSync(f, dst); } catch (e) { fs.copyFileSync(f, dst); }
                                        }
                                        cb();
                                    } catch (e) {
                                        cb(e);
                                    }
                                }, (err) => {
                                    if (err) return finish(err);
                                    archiveFunc("mesh.zip", staged)(finish);
                                });
                            });
                        });

                        tasks.push((done) => {
                            this.storage().uploadSingle(
                                `project/${this.projectId}/process/${this.uuid}/mesh/mesh.zip`,
                                this.getAssetsArchivePath('mesh.zip'),
                                (err) => {
                                    if (!err) this.output.push('Uploaded mesh.zip, continuing');
                                    done(err);
                                },
                                (output) => this.output.push(output)
                            )
                        });

                        tasks.push(done => {
                            this.callWebhooks('mesh');
                            done(null);
                        });

                        let nexusUploaded = false;
                        tasks.push((done) => {
                            if (!hasData(nexusPath('nexus.nxz'))) {
                                this.output.push('nexus.nxz was not produced, skipping the Nexus upload (mesh.zip has the mesh)');
                                return done();
                            }
                            this.storage().uploadSingle(
                                `project/${this.projectId}/process/${this.uuid}/nexus/nexus.nxz`,
                                nexusPath('nexus.nxz'),
                                (err) => {
                                    if (!err) {
                                        nexusUploaded = true;
                                        this.output.push('Uploaded nexus.nxz, continuing');
                                    }
                                    done(err);
                                },
                                (output) => this.output.push(output)
                            )
                        });

                        tasks.push(done => {
                            if (nexusUploaded) this.callWebhooks('nexus');
                            done(null);
                        });
                    }

                    tasks.push((done) => {
                        this.storage().uploadSingle(
                            `project/${this.projectId}/process/${this.uuid}/ai/tracks.csv`,
                            path.join(this.getProjectFolderPath(), 'opensfm', 'tracks.csv'),
                            (err) => {
                                if (!err) this.output.push('Uploaded tracks.csv, continuing');
                                done(err);
                            }
                        )
                    });

                    tasks.push((done) => {
                        this.storage().uploadSingle(
                            `project/${this.projectId}/process/${this.uuid}/ai/reconstruction.json`,
                            path.join(this.getProjectFolderPath(), 'opensfm', 'reconstruction.json'),
                            (err) => {
                                if (!err) this.output.push('Uploaded reconstruction.json, continuing');
                                done(err);
                            }
                        )
                    });

                    tasks.push((done) => {
                        this.storage().uploadSingle(
                            `project/${this.projectId}/process/${this.uuid}/report/report.pdf`,
                            path.join(this.getProjectFolderPath(), 'odm_report', 'report.pdf'),
                            (err) => {
                                if (!err) this.output.push('Uploaded report.pdf, continuing');
                                done(err);
                            }
                        )
                    });

                    tasks.push((done) => {
                        this.storage().uploadSingle(
                            `project/${this.projectId}/process/${this.uuid}/report/stats.json`,
                            path.join(this.getProjectFolderPath(), 'odm_report', 'stats.json'),
                            (err) => {
                                if (!err) this.output.push('Uploaded stats.json, finishing');
                                done(err);
                            }
                        )
                    });

                    tasks.push((done) => {
                        this.storage().uploadSingle(
                            `project/${this.projectId}/process/${this.uuid}/report/shots.geojson`,
                            path.join(this.getProjectFolderPath(), 'odm_report', 'shots.geojson'),
                            (err) => {
                                if (!err) this.output.push('Uploaded shots.geojson, finishing');
                                done(err);
                            }
                        )
                    });
                }
            }

            async.series(tasks, (err) => {
                // Canceled/removed during post-processing: keep CANCELED
                if (isAbandoned()) return finished(err);

                if (!err) {
                    this.setStatus(statusCodes.COMPLETED);
                    finished();
                } else {
                    this.setStatus(statusCodes.FAILED);
                    finished(err);
                }
            });
        };

        if (this.status.code === statusCodes.QUEUED) {
            this.startTrackingProcessingTime();
            this.dateStarted = new Date().getTime();
            this.setStatus(statusCodes.RUNNING);
            this.callWebhooks();

            if (this.reoptimize) {
                const tasks = [];

                tasks.push(cb => {
                    const reference_lla = JSON.parse(fs.readFileSync(path.join(this.getProjectFolderPath(), 'opensfm', 'reference_lla.json'), { encoding: 'utf8' }));
                    const { zoneNum } = utm.fromLatLon(reference_lla.latitude, reference_lla.longitude);
                    const srsString = `WGS84 UTM ${zoneNum}${reference_lla.latitude > 0 ? 'N' : 'S'}\n`;
                    const gcpString = srsString + this.gcpMarks.map(({ filename, x, y, z, u, v }) => `${x} ${y} ${z} ${u} ${v} ${filename}`).join('\n');

                    fs.writeFile(
                        path.join(this.getProjectFolderPath(), 'opensfm', 'gcp_list.txt'),
                        gcpString,
                        (err) => {
                            cb(err);
                        }
                    );
                });
                tasks.push(this.runBundleAdjustment());

                tasks.push(cb => {
                    const pipeline = fs.createReadStream(path.join(this.getProjectFolderPath(), 'opensfm', 'reconstruction.json')).pipe(parser());

                    // filter out points array to reduce size
                    const jsonStream = pipeline.pipe(ignore({ filter: /points/ })).pipe(streamArray())

                    const reconstructionArray = [];
                    jsonStream.on("data", ({ value }) => reconstructionArray.push(value));
                    jsonStream.on("end", () => {
                        this.storage().uploadSingle(
                            `project/${this.projectId}/process/${this.uuid}/ai/reconstruction.json`,
                            reconstructionArray,
                            (err) => {
                                if (!err) this.output.push('Uploaded reconstruction.json, continuing');

                                this.stopTrackingProcessingTime();
                                this.setStatus(statusCodes.COMPLETED);
                                this.callWebhooks("reoptimize");
                                cb(null);
                            }
                        )
                    });

                });

                async.series(tasks, (err) => {
                    this.reoptimize = false;
                    if (!err) {
                        this.setStatus(statusCodes.COMPLETED);
                        done();
                    } else {
                        this.setStatus(statusCodes.FAILED);
                        done(err);
                    }
                });

                return true;
            }

            let runnerOptions = this.options.reduce((result, opt) => {
                result[opt.name] = opt.value;
                return result;
            }, {});

            runnerOptions["project-path"] = fs.realpathSync(Directories.data);

            const downloadTasks = this.imageLinks.length && !this.imagesDownloaded ? this.imageLinks.map(dlLink => cb => {
                // Don't start new downloads once the task was canceled/removed
                if (isAbandoned()) return cb(new Error("Task was canceled or removed"));

                const imageName = dlLink.split('/').pop();
                const p = path.join(this.getImagesFolderPath(), imageName);
                this.output.push(`downloading ${p} ...`);
                let handle;
                handle = this.storage().downloadPath(dlLink, p, (err) => {
                    if (handle) this.activeDownloads.delete(handle);
                    if (err) cb(err);
                    else cb(null)
                }, { shouldAbort: isAbandoned });
                if (handle && !handle.isDone()) this.activeDownloads.add(handle);
            }) : [cb => cb(null)];

            async.parallelLimit(downloadTasks, 4, (err) => {
                // Canceled/removed while downloading: keep the CANCELED status
                // and don't start ODM on a folder that may no longer exist
                if (isAbandoned()) return finished(err);

                if (err) {
                    this.setStatus(statusCodes.FAILED, {
                        errorMessage: `Could not download using imageLinks : (${err.message})`,
                    });
                    finished(err);
                } else {
                    this.imagesDownloaded = true;
                    // TODO update this.images

                    if (this.outputs.length && this.outputs.includes("odm_dem/dtm.tif"))
                        runnerOptions["dtm"] = true;

                    if (this.outputs.length && this.outputs.includes("odm_dem/dsm.tif"))
                        runnerOptions["dsm"] = true;

                    if (this.gcpFiles.length > 0) {
                        runnerOptions.gcp = fs.realpathSync(path.join(this.getGcpFolderPath(), this.gcpFiles[0]));
                    }
                    if (this.geoFiles.length > 0) {
                        runnerOptions.geo = fs.realpathSync(path.join(this.getGcpFolderPath(), this.geoFiles[0]));
                    }
                    if (this.alignFiles.length > 0) {
                        runnerOptions.align = fs.realpathSync(path.join(this.getGcpFolderPath(), this.alignFiles[0]));
                    }
                    if (this.imageGroupsFiles.length > 0) {
                        runnerOptions["split-image-groups"] = fs.realpathSync(path.join(this.getGcpFolderPath(), this.imageGroupsFiles[0]));
                    }

                    this.runningProcesses.push(odmRunner.run(runnerOptions, this.uuid, (err, code, signal) => {
                        if (err) {
                            this.setStatus(statusCodes.FAILED, { errorMessage: `Could not start process (${err.message})` });
                            finished(err);
                        } else {
                            // Don't evaluate if we caused the process to exit via SIGINT?
                            if (this.status.code !== statusCodes.CANCELED) {
                                if (code === 0) {
                                    postProcess();
                                } else {
                                    let errorMessage = "";
                                    switch (code) {
                                        case 1:
                                        case 139:
                                        case 134:
                                            errorMessage = `Cannot process dataset`;
                                            break;
                                        case 137:
                                            errorMessage = `Not enough memory`;
                                            break;
                                        case 132:
                                            errorMessage = `Unsupported CPU`;
                                            break;
                                        case 3:
                                            errorMessage = `Installation issue`;
                                            break;
                                        default:
                                            errorMessage = `Processing failed (${code})`;
                                            break;
                                    }
                                    this.setStatus(statusCodes.FAILED, { errorMessage });
                                    finished();
                                }
                            } else {
                                finished();
                            }
                        }
                    },
                        (output) => {
                            // Replace console colors
                            output = output.replace(/\x1b\[[0-9;]*m/g, "");

                            // Split lines and trim
                            output
                                .trim()
                                .split("\n")
                                .forEach((line) => {
                                    this.output.push(line.trim());
                                });
                        })
                    );
                }
            });

            return true;
        } else {
            return false;
        }
    }

    runBundleAdjustment() {
        const opts = { projectFolderPath: this.getProjectFolderPath() };

        return (done) => {
            this.runningProcesses.push(
                processRunner.runBundleAdjustment(opts,
                    (err, code, _) => {
                        if (err) {
                            console.log(err);
                            done(err);
                        } else {
                            if (code === 0) {
                                this.updateProgress(25);
                                done();
                            } else
                                done(
                                    new Error(
                                        `Process exited with code ${code}`
                                    )
                                );
                        }
                    },
                    (output) => {
                        this.output.push(output);
                    }
                )
            )
        };
    }

    runPostProcess(type) {
        let opts;
        let runner;

        switch (type) {
            case 'pointcloud_post':
                opts = {
                    inputFile: path.join(this.getProjectFolderPath(), 'odm_georeferencing', 'odm_georeferenced_model.laz'),
                    outputFile: path.join(this.getProjectFolderPath(), 'entwine_pointcloud', 'ept.json')
                };
                runner = processRunner.runFindSrs;
                break;
            case 'orthophoto':
                opts = {
                    inputPath: path.join(this.getProjectFolderPath(), 'odm_orthophoto', 'odm_orthophoto.tif'),
                    outputPath: path.join(this.getProjectFolderPath(), 'odm_orthophoto', 'odm_orthophoto-cog.tif')
                };
                runner = processRunner.runGenerateCog;
                break;
            case 'mesh_post':
                opts = {
                    inputFile: path.join(this.getProjectFolderPath(), 'nexus', 'nexus.nxs'),
                    outputFile: path.join(this.getProjectFolderPath(), 'nexus', 'nexus.nxz')
                };
                runner = processRunner.runNxsCompress;
                break;
            default:
                return (done) => done();
        }

        return (done) => {
            if (typeof runner !== 'function') {
                return done();
            }
            this.runningProcesses.push(
                runner(opts,
                    (err, code, _) => {
                        if (err) {
                            console.log(err);
                            done(err);
                        }
                        else {
                            if (code === 0) {
                                this.updateProgress(93);
                                done();
                            } else
                                done(
                                    new Error(
                                        `Process exited with code ${code}`
                                    )
                                );
                        }
                    },
                    (output) => {
                        this.output.push(output);
                    }
                )
            )
        }
    }

    // Re-executes the task (by setting it's state back to QUEUED)
    // Only tasks that have been canceled, completed or have failed can be restarted.
    // if reoptimize is true, only bundle adjustment will be run
    // unless they are being initialized, in which case we switch them back to running
    restart(options, cb) {
        if (!this.initialized && this.status.code === statusCodes.CANCELED) {
            this.setStatus(statusCodes.RUNNING);
            if (options !== undefined) {
                this.options = options;
                async.series(this.setPostProcessingOptsSteps(), cb);
            } else {
                cb();
            }
        } else if ([statusCodes.CANCELED, statusCodes.FAILED, statusCodes.COMPLETED].indexOf(this.status.code) !== -1) {
            this.setStatus(statusCodes.QUEUED);
            if (!this.reoptimize) {
                this.dateCreated = new Date().getTime();
                this.dateStarted = 0;
                this.output = [];
                this.progress = 0;
                this.stopTrackingProcessingTime(true);
                if (options !== undefined) {
                    this.options = options;
                    async.series(this.setPostProcessingOptsSteps(), cb);
                } else {
                    cb();
                }
            } else cb();
        } else {
            cb(new Error("Task cannot be restarted"));
        }
    }

    // Returns the description of the task.
    getInfo() {
        return {
            uuid: this.uuid,
            name: this.name,
            projectId: this.projectId,
            dateCreated: this.dateCreated,
            processingTime: this.processingTime,
            status: this.status,
            options: this.options,
            outputs: this.outputs,
            imagesCount: this.images !== undefined ? this.images.length : this.imagesCountEstimate,
            progress: this.progress
        };
    }

    // Returns the output of the OpenDroneMap process
    // Optionally starting from a certain line number
    getOutput(startFromLine = 0) {
        return this.output.slice(startFromLine, this.output.length);
    }

    // Reads the contents of the tasks's
    // images.json and returns its JSON representation
    readImagesDatabase(callback) {
        const imagesDbPath = !config.test ?
            path.join(this.getProjectFolderPath(), 'images.json') :
            path.join('tests', 'processing_results', 'images.json');

        fs.readFile(imagesDbPath, 'utf8', (err, data) => {
            if (err) callback(err);
            else {
                try {
                    const json = JSON.parse(data);
                    callback(null, json);
                } catch (e) {
                    callback(e);
                }
            }
        });
    }

    callWebhooks(resourceType) {
        // Hooks can be passed via command line
        // or for each individual task
        // const hooks = [this.webhook, config.webhook];
        const hooks = [this.webhook];
        let json = this.getInfo();

        if (resourceType) json.resourceType = resourceType;

        hooks.forEach((hook) => {
            if (hook && hook.length > 3) {
                const notifyCallback = (attempt) => {
                    if (attempt > 5) {
                        logger.warn(
                            `Webhook invokation failed, will not retry: ${hook}`
                        );
                        return;
                    }
                    request.post(hook, { json }, (error, response) => {
                        if (error || response.statusCode != 200) {
                            logger.warn(
                                `Webhook invokation failed, will retry in a bit: ${hook}`
                            );
                            setTimeout(() => {
                                notifyCallback(attempt + 1);
                            }, attempt * 5000);
                        } else {
                            logger.debug(`Webhook invoked: ${hook}`);
                        }
                    });
                };
                notifyCallback(0);
            }
        });
    }
    // Returns the data necessary to serialize this
    // task to restore it later.
    serialize() {
        return {
            uuid: this.uuid,
            tenantId: this.tenantId,
            projectId: this.projectId,
            name: this.name,
            dateCreated: this.dateCreated,
            dateStarted: this.dateStarted,
            status: this.status,
            options: this.options,
            webhook: this.webhook,
            skipPostProcessing: !!this.skipPostProcessing,
            outputs: this.outputs || [],
            output: this.output
        };
    }
};
