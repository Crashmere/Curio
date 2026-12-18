# Operations

Curio's application target is `nas`, at `/curio/` with loopback listener `127.0.0.1:18088`. `vps` provides primary public HTTPS 8443 and `ali` provides compatibility HTTPS 443; both gateways reach the same NAS instance. NAS LAN access uses its existing local-CA HTTPS entrance. ServerPortal device authentication protects business pages, APIs and media.

The runtime identity is `curio`; restricted local releases use `curio-deploy`. Source repository: `Crashmere/Curio` (public). Keep real addresses, credentials, originals, catalogs and backups outside Git. Shared current-state owns actual activation.

## Runtime and Data

| Path | Responsibility |
| --- | --- |
| `/opt/curio/bin/curio` | Locally built Go program with embedded frontend and image worker |
| `/opt/curio/bin/deploy-{ssh,release}.sh` | Root-maintained restricted publication entry points |
| `/opt/curio/config/` | Curio systemd unit, Nginx location, Portal declaration and source receipt |
| `/opt/curio/data/curio.sqlite` | Catalog, tags, collections, collection-index groups and order, optionally named media groups within collections, games, screenshot metadata, memberships, source observations, upload hints, selected video cover metadata, jobs and deletion intent |
| `/opt/curio/data/assets/` | Immutable SHA-256 blobs: uploaded media or verified equivalent normalized video containers |
| `/opt/curio/data/derived/` | Rebuildable still thumbnails, transparent image previews, safe SVG raster previews, selected video cover images, candidate-frame atlases and verified lossless native MP4 layout repairs |
| `/run/curio/playback/` | Bounded tmpfs scratch and CUDA kernel cache; no stored whole-video playback copies or recovery coverage |
| `/opt/curio/data/incoming/` | Durable acknowledged incomplete originals |
| `/opt/curio/data/work/` | Persistent media processing workspace |
| `/opt/curio/releases/` | Programs, hashes, publication results and rollback records |
| `/opt/curio/docs/` | Controlled documentation copies and provenance |

Go and Node are build dependencies on the maintenance computer only. The web build generates gzip JavaScript/CSS variants with Node's built-in compression and embeds them alongside identity files; production needs no compression build tool or shared Nginx change. Production reuses NAS's official Ubuntu libvips, ExifTool, FFmpeg and FFprobe tools. The service writes business state only to its private `data` directory and online playback scratch to its private runtime directory. The `nas` unit selects `--workers 8 --gpu-slots 4`: eight processing jobs, four total GPU operations and four total CPU operations. Each operation budget reserves one slot from background work for playback, so background CPU and GPU work each use at most three slots. These limits match Aura but remain independent per application, not a host-wide semaphore. Bounded native thread pools and `TasksMax=1024` limit processing. Without unit overrides, Curio retains two jobs and one GPU slot; CPU operations are capped at the smaller of four and the job count. `/api/info` and startup logs report effective `workers`, `gpuSlots` and `cpuOperations`.

`CURIO_IMAGE_PYTHON=/opt/aura/bin/image-gpu/bin/python` selects Aura's existing root-owned, read-only, hash-pinned NVIDIA image environment. Curio embeds its own worker; it does not import Aura's catalog or original store. This runtime is a dependency of both applications and must remain available while either unit selects it. Follow Aura's `deploy/install-image-gpu.sh` and pinned `deploy/image-gpu-requirements.txt` to reconstruct it on a compatible Linux CPython 3.14 host, using the python-environment and software-installation skills. Never install its packages globally. A changed lock requires a new runtime directory and independent validation before updating both applications' selections.

Video work prefers FFmpeg CUDA/NVENC, with documented codec and CPU fallbacks. `CURIO_GPU=cpu` disables GPU work; changing the environment or worker limits requires only Curio's unit reload/restart. Verify representative GPU operations as `curio`, not only as root. The shared [NAS media policy](https://github.com/Crashmere/agent-config/blob/main/skills/server-operations/references/nas-host.md#media-processing-policy) owns driver/kernel alignment and host GPU limits.

### Playback and Runtime Cache

Imports create video metadata and a still thumbnail. Browser-compatible originals with ordinary layouts play directly; other videos use a multi-variant adaptive HLS master playlist (`master.m3u8`) of four-second H.264/AAC segments bounded by source bitrate and variant dimensions (legacy `timeline=s2` two-second playlists remain supported). Segments are generated on demand with single-segment asynchronous lookahead prefetch. Seek-local decoding preserves original frame rates and display orientation, with HDR-to-SDR normalization for the compatibility stream. AAC priming removal requires FFmpeg's `noise` bitstream filter with `drop` expressions; this preserves the movie-relative HLS clock. Detected transparent videos require native original support instead of an opaque fallback. Whole-video transcoding derivatives are not generated on import or a playback cache miss.

Eligible MP4 uploads normalize their container before thumbnail processing and readiness. Eligibility requires at least eight top-level `mdat` boxes or `moov` after the first `mdat`, self-contained SDR H.264 without alpha, one video track and at most one AAC-LC track, the existing native movie-origin/video-lead admission, audio origin within 1 ms of it and supported metadata. There is no fixed file-size or duration gate for normalization; movie metadata remains bounded to 16 MiB and each track to 1,048,576 samples/chunks. Normal layouts, other containers, HDR, unsupported codecs and physical-offset auxiliary metadata remain unchanged. FFmpeg stream-copy reads all samples without applying input edit lists and produces finely interleaved sample data; Curio reconstructs the file with original movie metadata and only new chunk mapping/offsets. This retains encoded samples outside playback windows as well as the original edit-list playback boundaries. Large media-data boxes use extended 64-bit lengths, and chunk offsets use `co64`. Sample sizes/order and per-track encoded payloads are verified. Complete source/output hashes, flushed files and durable publication precede replacement. This preserves timing, edit lists, duration, color, orientation and creation metadata that a plain FFmpeg remux can rewrite.

Normalization adds the empty `asset_storage` table on first runtime open; it does not rewrite existing asset rows or automatically convert the catalog. The user-authorized video policy permits deleting the obsolete source only after a verified canonical blob is published under its own SHA-256 and the mapping is committed. Stable asset IDs, original ingest sizes, metadata, memberships and selected covers remain unchanged. Source and canonical fingerprints both support duplicate uploads; media and downloads use current storage bytes and size. The original container bytes cannot be recovered after cleanup. Never overwrite a hash path with different bytes, and never apply this policy to images, unrelated videos, Aura or backups.

One file repair runs at a time within the background CPU budget, with a ten-minute deadline and workspace for intermediate/final outputs plus a reserve. Upload normalization failures keep the source and a retryable media error. `publishing` mappings make interruption after blob publication recoverable; startup requeues them, and processing verifies the target before promotion. Committed mappings keep `cleanup_pending` until obsolete source/intermediate cleanup completes. Cleanup retries do not invalidate ready storage; shared physical objects are not deleted. Legacy playback discovery retains the separate `catalog_settings` repair queue and versioned derivative URL without deleting old sources. Promote an existing derivative through the same normalization command, not by manually unlinking its original.

Read-only inspection and selected conversion use the same module as uploads:

```sh
bin/curio normalize-videos --data /path/to/data
bin/curio normalize-videos --data /path/to/isolated-data --apply --ids <comma-separated-audited-asset-ids>
```

The audit reads top-level/sample metadata and probes only layout candidates; it reports categories and stable IDs without filenames or whole-video decoding. `--apply` requires explicit IDs and rechecks admission and checksums. On `nas`, explain source deletion, select the audited scope, hold shared maintenance and Curio deployment locks and stop only Curio before a real batch. Rehearse publication, fingerprint deduplication, missing-object repair, interrupted cleanup and shared-object purge with synthetic data. Protect only `curio.sqlite` when selected existing catalog values or repair intents will be overwritten/deleted; never temporarily copy media trees. Independently compare unaffected catalog rows and verify selected canonical hashes, source removal and runtime health before accepting protection.

Full integrity checks hash each current object against its storage SHA-256, not the stable upload ID. Recovery must include the whole catalog with `asset_storage` and current blobs. A program predating canonical storage cannot read normalized assets and is not a compatible rollback once promotion occurs; restoring original container bytes requires a separately confirmed recovery point that actually contains them.

The source unit sets `CURIO_PLAYBACK_CACHE=/run/curio/playback`, `RuntimeDirectory=curio` and mode `0700`. NAS `/run` is tmpfs. Cached segments and generation reservations share a 256 MiB limit. At most two segment generators, two exact-frame extractors and one candidate-atlas generator run, with eight ordinary and 32 frame/publication jobs admitted. Each segment is bounded to 8 MiB and 75 seconds; unused entries expire after twenty minutes. Shutdown cancels/drains work and removes session scratch. Isolated development without the variable uses its data root's `work/playback` directory.

`CUDA_CACHE_PATH=/run/curio/playback` and `CUDA_CACHE_MAXSIZE=33554432` add a separate 32 MiB compiled-kernel cache under Curio's own runtime identity. This avoids repeatedly compiling kernels in short FFmpeg processes; it does not share writable cache files with Aura. Systemd removes the runtime directory on stop. Follow the shared [CUDA cache diagnosis](https://github.com/Crashmere/agent-config/blob/main/skills/server-operations/references/common-issues.md#ffmpeg-recompiles-cuda-kernels-for-every-short-job) for repeated fixed GPU startup latency. GPU discovery uses server lifetime rather than a canceled viewer/import context.

FFmpeg uses two decoder/encoder threads and one filter worker, except HDR segments use four bounded filter workers for CPU tone mapping. Long SDR candidate-atlas jobs can combine up to three seek-local inputs in one process with a shared CUDA device, at most six decoder threads and an aggregate source-pixel bound of one 4K frame; CPU/HDR and short-video extraction retain their existing paths. Each successfully generated cold atlas logs its hash, elapsed milliseconds, candidate count, actual engine and decode-pass count. Atlas-only jobs allow a three-second orphan grace; permanent deletion and shutdown cancel immediately and drain selected work before unlinking. Existing video `derived/<prefix>/<hash>/preview.mp4` files may be reclaimed only through a selected derivative cleanup after the new path is accepted; preserve originals, image previews, thumbnails, upload state and existing backups. Older programs may regenerate full MP4s, so prefer an on-demand-compatible rollback after cleanup.

Video covers add the `asset_covers` catalog table on first open. Authorize this additive migration before its first release on `nas`; it preserves existing catalog rows and originals, so it does not select a temporary deletion/overwrite database backup. Selected frame metadata stays in the existing whole-database recovery scope. Rebuildable JPEG/alpha-preserving PNG covers and PNG atlases remain under each original's existing derived directory. Older programs ignore the table and show default thumbnails, but deleting an asset still cascades its cover row and removes its derivative directory.

Selected collection and media-group covers reuse `catalog_settings`: `collection_cover:<collection-id>` and `group_cover:<group-id>` store the selected member's SHA-256 ID. There is no new schema migration, startup backfill, derivative copy or data root on `nas`. References remain in the whole-catalog recovery scope and resolve to each video's current cover revision. Membership and container deletion prune invalid references in the same transaction; trash and visibility changes retain the choice and temporarily use a scoped fallback. Older programs ignore these settings and show automatic covers; readers validate membership, so stale references left by an older program do not select unrelated media.

For playback failures on `nas`, reproduce the issue and open `视频选项` > `播放诊断`. The panel includes native source URL, pause/load/buffer state, startup intent and the latest 30 events; `复制诊断` also includes the filename and browser context. Reports stay in memory and contain no device cookie. Initial play or paused-frame loading switches after five foreground seconds without a native first frame when compatible fallback is available. Poster-only preparation, explicit suspension, gesture rejection and background time do not consume that budget. A buffered native clock that does not advance for three seconds retains its separate playback guard; pauses and seeks do not trigger it. Up to 32 failed native URLs are remembered for the current document, independently of later repaired versions. `使用兼容模式播放` starts HLS from the current position; browser gesture rejection exposes a continue action. Cover extraction uses the installed FFmpeg/GPU budgets with CPU fallback for unsupported codecs, source orientation, alpha or HDR fidelity.

Program releases do not install changed unit sources. Install the committed `deploy/curio.service` into `/opt/curio/config/curio.service`, validate it and reload systemd before the next guarded release. Restart only Curio; keep Aura and the shared image runtime running.

## Upload and Browser Contract

Chunks contain at most 128 MiB of raw bytes. Curio flushes accepted bytes before acknowledging an offset and verifies complete server-side SHA-256 before committing an original. The Nginx location allows 129 MiB, disables request buffering and uses 660-second upstream idle timeouts. The client and server's absolute body deadlines remain defined by the upload API.

Confirmed partial discard uses the existing `uploads.state='discarding'` as durable intent and the ordinary Curio worker to resume selected cleanup. No schema migration, timer or startup backfill is required. Cataloged originals are protected; missing-original repair can discard only its partial/session while retaining metadata. A compatible rollback must understand pending discard intents, or wait until those rows have cleared before using an older program. See [API](API.md#resumable-uploads) for confirmation, response and interrupted-publication boundaries.

The shared HTTPS servers on `nas`, `ali` and `vps` keep `http2_body_preread_size 4m`; do not enlarge or replace shared server settings just to add Curio. See [Upload throughput and request limits](https://github.com/Crashmere/agent-config/blob/main/skills/server-operations/references/conventions.md#upload-throughput-and-request-limits) for full-path diagnosis. Relative URLs keep large LAN uploads on NAS instead of redirecting them through a public gateway.

Only exact anonymous GET/HEAD requests for `favicon.svg` and `apple-touch-icon.png` bypass Portal authentication. The opaque 180-by-180 PNG is generated from the retained graphics source by `scripts/icons.sh`. Business JavaScript, pages, APIs and uploaded media remain authenticated; no application `add_header` overrides shared cookie renewal. The UI blocks ordinary Tab/Shift+Tab focus traversal, except for the user-requested toggle between new-game name and Steam ID fields. It suppresses focus-only decoration while preserving text input, composition and modifier shortcuts.

Normal and hidden modes use the same data and recovery rules. New page loads default to normal; the current mode is not persisted. Hidden flags are catalog metadata, not a password or encryption boundary.

Group naming adds `collection_groups.name TEXT NOT NULL DEFAULT ''` on first open of an older catalog. This additive migration requires authorization before its first release on `nas` and isolated validation of existing groups and memberships. It does not rewrite existing metadata or originals and needs no temporary deletion/overwrite backup selection. Older programs ignore the added column and can still create unnamed groups; program rollback preserves stored names but does not display them.

Collection-index grouping adds the empty `catalog_settings(key,value)` table on first open of an older catalog. Authorize this additive migration before its first release on `nas`; it preserves existing collections, media, memberships and internal media groups, so no temporary deletion/overwrite database backup is selected. Group configuration, complete collection order and revision are stored in one JSON value under `collection_groups` and remain in the existing whole-catalog recovery scope. Older programs ignore this layout and show a flat index; subsequent reads reconcile collections they create or delete. No new runtime, file, data root or unit is required. Collapse state is browser-local, not shared recovery data.

Collection pinning adds `collections.pinned INTEGER NOT NULL DEFAULT 0` on first open of an older catalog. Authorize this additive migration before its first release on `nas` and validate preservation of existing collection fields, memberships, groups and originals on isolated data. It does not delete or overwrite existing values and needs no temporary database backup selection. Existing and new collections start unpinned. Older programs ignore the column, preserve saved pins during metadata edits and create unpinned collections; their sidebar does not filter by pin state. Pin metadata remains in the existing catalog and recovery scope, with no new runtime or data directory.

Game screenshot activation adds catalog tables and performs one transactional filename-recognition pass over existing assets and source observations. It does not rewrite original files, existing asset rows or memberships. The `catalog_features` marker prevents repeated backfills; manual screenshot corrections survive restarts and duplicate imports. Rehearse this migration on isolated data and obtain migration authorization before its first production release on `nas`. No new runtime, data root or external game service is required.

Game recordings reuse these catalog tables and the ordinary video processing/playback pipeline. The explicit game-upload target, All Materials exclusion and derived organization predicate require no new backfill, database rewrite, runtime or filesystem layout. Existing classifications and originals remain in place when deploying these rules on `nas`.

## Initial Installation

Use server-operations and explicitly read each target's `/opt/AGENTS.md`. Verify the complete application inventory and live port 18088 on `nas`, `ali` and `vps` before adding resources. Installation creates a new empty Curio catalog only; it refuses existing directories, units or identities and does not import user media.

Build from pushed committed source on the maintenance computer, transfer the verified Linux binary, `deploy/` and the existing NAS deployment public key into private NAS staging, then run as administrator:

```sh
bash deploy/install.sh ./curio-linux-amd64 ./nas-deploy-public-key.pub
```

The installer creates only Curio identities, private data, fixed scripts, systemd unit and application Nginx link. It verifies local health and gracefully reloads Nginx; it installs no build environment, backup timer or shared server replacement.

Gateway routing is shared infrastructure. Maintain `18088` in both gateways' `nas-tunnel` PermitListen and authorized-key listener restrictions. Reuse the existing shared `reverse-tunnel@.service` with separate `reverse-tunnel@curio-ali.service` and `reverse-tunnel@curio-vps.service` instances, whose root-managed `/etc/nas-tunnels/curio-{ali,vps}.conf` retain the corresponding existing identity and trusted host settings but forward only `127.0.0.1:18088` to NAS `127.0.0.1:18088`. Apply the existing fixed 30-second VPS retry policy to the Curio VPS instance. Do not restart existing application/management tunnels to add the new listener.

Install Curio's same application-owned Nginx location on `ali` and `vps`, validate syntax and reload gracefully. No new public port or TLS certificate is needed. Register `deploy/portal.json` through the restricted publication protocol, verify its loaded receipt, then synchronize Curio and changed shared documentation. Portal dynamically discovers the new declaration without restarting its processes.

## Release and Rollback

Validate only affected behavior locally with synthetic media and isolated data, commit and push `main`, then run:

```sh
make release
make deploy
```

The shared release driver exports the pushed commit, installs locked web dependencies, builds the static Linux amd64 program locally and records provenance under `.local/releases/<commit>/`. Deployment defaults to `nas` and the maintenance computer's NAS deployment key; public acceptance defaults to `vps` HTTPS 8443. A custom trusted SSH alias needs an explicit `RELEASE_KEY` and `RELEASE_PUBLIC_ORIGIN`; see [Local releases](https://github.com/Crashmere/agent-config/blob/main/skills/server-operations/references/release.md).

NAS releases hold the shared maintenance lock and Curio deployment lock, verify the uploaded binary, stop only Curio, run the candidate's read-only `check`, replace the program atomically and verify direct/proxied health. The default database protection selection is empty. Declare only an affected SQLite database when an authorized change can delete or overwrite its existing data; non-database files are never temporarily backed up. Failed protection is retained for agent review.

`make portal` publishes declaration-only changes without rebuilding or restarting. `make rollback COMMIT=<compatible-full-commit>` reuses a retained verified program through the same health and protection flow. Program, declaration and documentation provenance are separate: `current-commit`, `config/portal-source.json` and `docs/SOURCE` respectively. A program rollback does not restore data or undo permanent deletion.

## Screenshot Time Recalculation

The maintenance command previews or recalculates capture times for live, enabled game media across normal and hidden scopes. By default it selects media without an assigned game; `--assigned` selects only media already in game folders. Both selections exclude trash, permanent-cleanup candidates and manual opt-outs. It uses the same capture-time precedence as new imports: valid Steam filenames, generic compact or separated filename timestamps, the earliest embedded capture, creation or modification time, then source modification time retained in upload hints. See [capture-time inference](ARCHITECTURE.md#game-screenshots) for accepted formats and browser source-date limitations. It changes only `screenshots.captured_at`; originals, game associations, classification source, asset metadata and memberships remain unchanged.

```sh
bin/curio recalculate-screenshot-times --data /path/to/isolated-data
bin/curio recalculate-screenshot-times --data /path/to/isolated-data --apply
bin/curio recalculate-screenshot-times --data /path/to/isolated-data --assigned
bin/curio recalculate-screenshot-times --data /path/to/isolated-data --assigned --apply
bin/curio recalculate-screenshot-times --data /path/to/isolated-data --missing-only
bin/curio recalculate-screenshot-times --data /path/to/isolated-data --assigned --missing-only --apply
```

Without `--apply`, the command opens the existing catalog read-only and reports `selected`, `changed`, `known`, `unknown` and `applied` without exposing filenames or timestamps. `--missing-only` selects only empty capture times and preserves every nonempty value, including manual corrections. Combine it with `--assigned` for game folders; without `--assigned` it fills only unassigned game media. Without `--missing-only`, `--apply` replaces selected times, including manually corrected or cleared values. Reads finish before the write transaction; an extraction error aborts the batch, and concurrent changes to a row's time, game assignment or eligibility roll back the entire transaction. No automatic restart or startup recalculation exists.

On `nas`, obtain explicit recalculation authorization, preview the selection, and protect only `curio.sqlite` through the shared [temporary database protection](https://github.com/Crashmere/agent-config/blob/main/skills/server-operations/references/retention.md#temporary-upgrade-backups). Hold the shared maintenance and Curio deployment locks, stop only Curio for capture/apply/independent database comparison, then resume it and accept protection after affected-data and health checks pass. Verify exact changes to selected capture times and preservation of all other catalog rows and columns. Keep originals and non-database files in place; missing embedded/source-name timestamps remain unknown rather than adopting NAS upload dates.

## Backup, Recovery and Diagnosis

Full `nas` / `vps` backups and restoration are exclusively server-operations agent workflows. Curio's declaration covers all catalog tables, originals, stored derivatives, durable uploads and work. Include recovery-critical private configuration and identities through the shared full external package. Downloadable media runtimes and dependency caches are excluded and reconstructed from pinned sources; keep the live runtime intact. Do not add internal backup schedules or browser backup controls.

Select and verify a recovery point through the [agent backup and recovery runbook](https://github.com/Crashmere/agent-config/blob/main/skills/server-operations/references/backup-recovery.md), restore into an isolated path first and check the complete catalog and originals before confirming production replacement. Interrupted cleanup intents resume when the restored candidate runs; inspect them before accepting an older recovery point or restarting clients.

```sh
bin/curio check --data /path/to/isolated-data --full
ssh nas 'systemctl status curio'
ssh nas 'journalctl -u curio --since today'
ssh nas 'curl --fail http://127.0.0.1:18088/healthz'
```

Use the shared `view-tunnel.sh` for read-only production browsing. Upload, editing, deletion and restore checks use isolated synthetic data, never real user media. After deployment, run the shared icon check against direct HTML and the selected public entrance, and verify unauthorized business/media requests, Portal declaration activation, upload limits and representative Range behavior. Real-device Home Screen installation and Origin login remain separate user-device acceptance.
