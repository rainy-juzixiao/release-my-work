import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import semver from 'semver';
import type {SimpleGit} from 'simple-git';
import type {ReleaseConfig} from '#@/config/definitions.js';
import {openGit, scanReleaseHistory} from '#@/git.js';
import {getAdapter, writeProjectVersion} from '#@/project/index.js';
import {computeNextVersion, versionOptionsFromConfig} from '#@/version.js';
import {releaseBranch, releaseMarker, releaseVersion} from './metadata.js';
import {buildNotes, wrapNotes, type NotesApi} from './notes.js';
import {planReleaseFiles} from './files.js';

export interface ManagedPullRequest {
    number: number;
    state: string;
    merged: boolean;
    head: string;
    headSha: string;
    headRepository: string | null;
    base: string;
    body: string;
    labels: string[];
    url: string;
}

export interface PrContent {
    head: string;
    base: string;
    title: string;
    body: string;
    draft: boolean;
}

export interface ReleasePrApi extends NotesApi {
    list(base: string, page: number, perPage: number): Promise<ManagedPullRequest[]>;
    create(content: PrContent): Promise<{number: number; url: string}>;
    update(number: number, content: PrContent): Promise<{number: number; url: string}>;
    addLabels(number: number, labels: string[]): Promise<void>;
    isPublished(tag: string, skipGitHubRelease: boolean): Promise<boolean>;
}

export interface ReleasePrRunOptions {
    repo: string;
    repoPath: string;
    base: string;
    token?: string;
    dryRun?: boolean;
}

export interface ReleasePrResult {
    status: 'created' | 'updated' | 'blocked' | 'unchanged' | 'preview';
    message: string;
    content?: PrContent;
    versionFiles?: string[];
    version?: string;
    number?: number;
    url?: string;
}

async function managedPrs(api: ReleasePrApi, cfg: ReleaseConfig, options: ReleasePrRunOptions): Promise<ManagedPullRequest[]> {
    if (!Number.isSafeInteger(cfg.releaseSearchDepth) || cfg.releaseSearchDepth <= 0) {
        throw new Error('release-search-depth must be a positive integer');
    }
    const found: ManagedPullRequest[] = [];
    let scanned = 0;
    const perPage = Math.min(100, cfg.releaseSearchDepth);
    for (let page = 1; scanned < cfg.releaseSearchDepth; page++) {
        const prs = await api.list(options.base, page, perPage);
        for (const pr of prs.slice(0, cfg.releaseSearchDepth - scanned)) {
            scanned++;
            if (pr.base === options.base && pr.headRepository?.toLowerCase() === options.repo.toLowerCase()
                && releaseVersion(pr.head, pr.body, options.base) !== null) {
                found.push(pr);
            } else if (pr.state === 'open' && pr.head === releaseBranch(options.base)
                && pr.headRepository?.toLowerCase() === options.repo.toLowerCase()) {
                throw new Error(`Reserved release branch belongs to an unrecognized PR #${pr.number}`);
            }
        }
        if (prs.length < perPage) {
            break;
        }
    }
    return found;
}

/** Prepare an isolated version commit and update the same PR as its version changes. */
export async function runReleasePr(git: SimpleGit, api: ReleasePrApi, cfg: ReleaseConfig,
    options: ReleasePrRunOptions): Promise<ReleasePrResult> {
    if (cfg.github.fork) {
        throw new Error('github.fork is not supported yet; release PR creation requires direct access to the repository');
    }
    const baseRef = `refs/heads/${options.base}`;
    if ((await git.raw(['check-ref-format', '--normalize', baseRef])).trim() !== baseRef) {
        throw new Error('Invalid base branch');
    }
    let branch = releaseBranch(options.base);
    let existing: ManagedPullRequest | undefined;
    if (options.dryRun !== true) {
        const prs = await managedPrs(api, cfg, options);
        const releasedLabels = Object.entries(cfg.pullRequest.releaseLabel).map(([key, value]) => `${key}: ${value}`);
        for (const pr of prs.filter(candidate => candidate.merged)) {
            const pending = !cfg.skipLabeling && cfg.pullRequest.labels.some(label => pr.labels.includes(label));
            const markedDone = !cfg.skipLabeling && releasedLabels.some(label => pr.labels.includes(label));
            const tag = `${cfg.includeVInTag ? 'v' : ''}${releaseVersion(pr.head, pr.body, options.base)!}`;
            if (pending || (!markedDone && !await api.isPublished(tag, cfg.github.skipGitHubRelease))) {
                return {status: 'blocked', message: `Merged release PR #${pr.number} is still pending. Run release-publish --pr ${pr.number} first.`};
            }
        }
        const open = prs.filter(pr => pr.state === 'open');
        if (open.length > 1) {
            throw new Error('Multiple open release PRs target this branch; resolve the duplicate PRs before updating');
        }
        existing = open[0];
        if (existing !== undefined) {
            branch = existing.head;
            if (cfg.pullRequest.skipLabel !== '' && existing.labels.includes(cfg.pullRequest.skipLabel)) {
                return {status: 'blocked', message: `Release PR #${existing.number} has the configured skip label.`};
            }
        }
        await git.fetch(['--tags', 'origin', `+${baseRef}:refs/remotes/origin/${options.base}`]);
    }
    const ref = options.dryRun === true ? baseRef : `refs/remotes/origin/${options.base}`;
    const baseSha = (await git.raw(['rev-parse', `${ref}^{commit}`])).trim();
    const scan = await scanReleaseHistory({repoPath: options.repoPath, to: baseSha}, cfg.commitSearchDepth);
    const next = computeNextVersion(scan.latestTag, scan.commits, versionOptionsFromConfig(cfg));
    if (next === null) {
        return {status: 'unchanged', message: 'No version bump warranted.'};
    }
    const version = next.newVersion;
    if ((await git.tags()).all.some(tag => semver.valid(tag) !== null && semver.eq(tag, version))) {
        return {status: 'unchanged', message: `Version ${version} already has a tag.`, version};
    }
    const adapter = getAdapter(cfg.releaseType);
    const tag = `${cfg.includeVInTag ? 'v' : ''}${version}`;
    const notes = await buildNotes(next.commits, cfg, {version, tag, target: baseSha,
        previousTag: scan.latestTag, repo: options.repo, preview: options.dryRun}, api);
    const vars: Record<string, string> = {scope: '(release)', component: cfg.packageName, version,
        branch: options.base, 'branch?': options.base};
    const content: PrContent = {head: branch, base: options.base, draft: cfg.pullRequest.draft,
        title: cfg.pullRequest.titlePattern.replace(/\$\{([\w?]+)\}/g, (_, key: string) => vars[key] ?? ''),
        body: [cfg.pullRequest.header, wrapNotes(notes), cfg.pullRequest.footer,
            `After this PR is merged, the publish workflow creates tag \`${tag}\` and the GitHub Release.`, releaseMarker(version)]
            .filter(part => part !== '').join('\n\n')};
    if (options.dryRun === true) {
        return {status: 'preview', message: 'Dry run: no Git or GitHub changes.', content, version,
            versionFiles: await adapter.getVersionFiles(options.repoPath)};
    }

    const remoteRef = `refs/heads/${branch}`;
    const remoteLine = (await git.listRemote(['--heads', 'origin', remoteRef])).trim();
    const expectedSha = remoteLine === '' ? undefined : remoteLine.split(/\s+/)[0];
    if (existing !== undefined && expectedSha !== existing.headSha) {
        throw new Error('Release branch changed since the PR was read; retry before updating it');
    }
    const temp = await mkdtemp(path.join(os.tmpdir(), 'release-my-work-'));
    try {
        const work = path.join(temp, 'repo');
        await git.clone(path.resolve(options.repoPath), work, ['--shared', '--no-checkout']);
        const worker = openGit(work, options.token);
        const remotes = await git.getRemotes(true);
        const origin = remotes.find(remote => remote.name === 'origin');
        if (origin === undefined) {
            throw new Error('No origin remote found');
        }
        let url = origin.refs.push;
        if (!/^[\w+.-]+:\/\//.test(url) && !/^[^/]+@[^:]+:/.test(url)) {
            url = path.resolve(options.repoPath, url);
        }
        await worker.remote(['set-url', 'origin', url]);
        if (expectedSha !== undefined) {
            await worker.fetch(['--no-tags', 'origin', remoteRef]);
            if ((await worker.raw(['rev-parse', 'FETCH_HEAD'])).trim() !== expectedSha) {
                throw new Error('Release branch changed during preparation; retry before updating it');
            }
            const message = await worker.raw(['show', '-s', '--format=%B', expectedSha]);
            const legacyVersion = existing === undefined ? null : releaseVersion(existing.head, existing.body, options.base);
            if (!message.split(/\r?\n/).includes(`Release-My-Work: ${options.base}`)
                && (legacyVersion === null || message.split(/\r?\n/)[0] !== `chore(release): ${legacyVersion}`)) {
                throw new Error('Release branch contains an unmanaged commit; refusing to overwrite it');
            }
        }
        await worker.checkout(['--detach', baseSha]);
        const originalVersionFiles = await adapter.getVersionFiles(work);
        if (originalVersionFiles.length === 0) {
            throw new Error('Project adapter did not provide version files');
        }
        const artifacts = await planReleaseFiles(work, worker, cfg, version, notes, originalVersionFiles);
        await writeProjectVersion(adapter, work, version);
        await artifacts.apply();
        const versionFiles = await adapter.getVersionFiles(work);
        const files = [...new Set([...versionFiles, ...artifacts.files])]
            .map(file => {
                const relative = path.relative(work, file);
                if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
                    throw new Error('Version and extra files must stay within the project');
                }
                return relative.replace(/\\/g, '/');
            });
        if (files.length === 0) {
            throw new Error('Project adapter did not provide version files');
        }
        await worker.add(files);
        if ((await worker.diff(['--cached', '--name-only'])).trim() === '') {
            return {status: 'unchanged', message: 'Version files already match the computed version.', version};
        }
        const tree = (await worker.raw(['write-tree'])).trim();
        const previousTree = expectedSha === undefined ? '' : (await worker.raw(['rev-parse', `${expectedSha}^{tree}`])).trim();
        const previousParents = expectedSha === undefined ? []
            : (await worker.raw(['rev-list', '--parents', '-n', '1', expectedSha])).trim().split(/\s+/).slice(1);
        if (tree !== previousTree || previousParents.length !== 1 || previousParents[0] !== baseSha) {
            for (const key of ['user.name', 'user.email']) {
                const {value} = await git.getConfig(key);
                if (value !== null) {
                    await worker.addConfig(key, value);
                }
            }
            const signoff = cfg.github.signoff === '' ? '' : `\n\nSigned-off-by: ${cfg.github.signoff}`;
            await worker.commit(`chore(release): ${version}\n\nRelease-My-Work: ${options.base}${signoff}`);
            await worker.push([`--force-with-lease=${remoteRef}:${expectedSha ?? ''}`, 'origin', `HEAD:${remoteRef}`]);
        }
        const result = existing === undefined ? await api.create(content) : await api.update(existing.number, content);
        if (!cfg.skipLabeling && cfg.pullRequest.labels.length > 0) {
            await api.addLabels(result.number, cfg.pullRequest.labels);
        }
        return {status: existing === undefined ? 'created' : 'updated', message: `Release PR ${existing === undefined ? 'created' : 'updated'}.`,
            content, version, number: result.number, url: result.url};
    } finally {
        await rm(temp, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
    }
}
