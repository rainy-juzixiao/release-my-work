import semver from 'semver';
import type {SimpleGit} from 'simple-git';
import type {ReleaseConfig} from '#@/config/definitions.js';
import {scanReleaseHistory} from '#@/git.js';
import {releaseVersion} from './metadata.js';
import {buildNotes, reviewedNotes, type NotesApi} from './notes.js';

export interface ReleasePullRequest {
    number: number;
    merged: boolean;
    mergedAt: string | null;
    mergeSha: string | null;
    base: string;
    head: string;
    headSha: string;
    headRepository: string | null;
    labels: string[];
    body: string;
}

export interface ReleaseRecord {
    url: string;
}

/** A small API boundary allows retries and failure paths to be tested offline. */
export interface PublishApi extends NotesApi {
    listPullRequests(base: string, head: string | undefined, page: number, perPage: number): Promise<number[]>;
    getPullRequest(number: number): Promise<ReleasePullRequest>;
    getRelease(tag: string): Promise<ReleaseRecord | null>;
    createRelease(input: {tag: string; sha: string; body: string; prerelease: boolean; draft: boolean}): Promise<ReleaseRecord>;
    addLabels(number: number, labels: string[]): Promise<void>;
    removeLabel(number: number, label: string): Promise<void>;
}

export interface PublishOptions {
    repo: string;
    repoPath?: string;
    base: string;
    version?: string;
    pullNumber?: number;
    deleteBranch: boolean;
}

async function findCandidate(api: PublishApi, options: PublishOptions, cfg: ReleaseConfig): Promise<ReleasePullRequest> {
    const matches = (pr: ReleasePullRequest): boolean => pr.merged && pr.mergeSha !== null
        && pr.mergedAt !== null && Number.isFinite(Date.parse(pr.mergedAt))
        && pr.base === options.base && pr.headRepository?.toLowerCase() === options.repo.toLowerCase()
        && releaseVersion(pr.head, pr.body, options.base) !== null
        && (options.version === undefined || releaseVersion(pr.head, pr.body, options.base) === options.version);
    if (options.pullNumber !== undefined) {
        if (!Number.isSafeInteger(options.pullNumber) || options.pullNumber <= 0) {
            throw new Error('PR number must be a positive integer');
        }
        const pr = await api.getPullRequest(options.pullNumber);
        if (!matches(pr)) {
            throw new Error(`PR #${pr.number} is not a matching merged release PR for ${options.repo}:${options.base}`);
        }
        return pr;
    }
    if (!Number.isSafeInteger(cfg.releaseSearchDepth) || cfg.releaseSearchDepth <= 0) {
        throw new Error('release-search-depth must be a positive integer');
    }
    let searched = 0;
    const candidates: ReleasePullRequest[] = [];
    const perPage = Math.min(100, cfg.releaseSearchDepth);
    for (let page = 1; searched < cfg.releaseSearchDepth; page++) {
        const numbers = await api.listPullRequests(options.base, undefined, page, perPage);
        const selected = numbers.slice(0, cfg.releaseSearchDepth - searched);
        const concurrency = cfg.sequentialCalls ? 1 : 5;
        for (let index = 0; index < selected.length; index += concurrency) {
            const details = await Promise.all(selected.slice(index, index + concurrency).map(number => api.getPullRequest(number)));
            searched += details.length;
            for (const pr of details) {
                if (matches(pr)) {
                    candidates.push(pr);
                }
            }
        }
        if (numbers.length < perPage) {
            break;
        }
    }
    candidates.sort((a, b) => Date.parse(b.mergedAt ?? '') - Date.parse(a.mergedAt ?? ''));
    if (candidates[0] !== undefined) {
        return candidates[0];
    }
    throw new Error('No matching merged release PR found. Pass --pr <number> to select one explicitly.');
}

function remoteSha(refs: string, name: string): string | undefined {
    const entries = new Map(refs.trim().split(/\r?\n/).filter(Boolean).map(line => {
        const [sha, ref] = line.split(/\s+/);
        return [ref, sha];
    }));
    return entries.get(`${name}^{}`) ?? entries.get(name);
}

/** Publish the verified merge SHA without changing the user's checkout. */
export async function publishRelease(git: SimpleGit, api: PublishApi, cfg: ReleaseConfig, options: PublishOptions): Promise<{
    tag: string; sha: string; pullNumber: number; releaseUrl?: string; branchDeleted: boolean;
}> {
    if (!/^[^\s/]+\/[^\s/]+$/.test(options.repo)) {
        throw new Error('Repository must be in owner/repo format');
    }
    if (options.version !== undefined && semver.valid(options.version) !== options.version) {
        throw new Error('Version must be a valid SemVer without a v prefix');
    }
    const pr = await findCandidate(api, options, cfg);
    if (cfg.pullRequest.skipLabel !== '' && pr.labels.includes(cfg.pullRequest.skipLabel)) {
        throw new Error(`PR #${pr.number} has the configured skip label; refusing to publish`);
    }
    const version = releaseVersion(pr.head, pr.body, options.base)!;
    const sha = pr.mergeSha!;
    if (!/^[0-9a-f]{40,64}$/i.test(sha)) {
        throw new Error('Merged release PR has an invalid merge SHA');
    }
    const tag = `${cfg.includeVInTag ? 'v' : ''}${version}`;
    const baseRef = `refs/heads/${options.base}`;
    if ((await git.raw(['check-ref-format', '--normalize', baseRef])).trim() !== baseRef) {
        throw new Error('Invalid base branch ref');
    }
    await git.fetch(['--no-tags', 'origin', `+refs/heads/${options.base}:refs/remotes/origin/${options.base}`]);
    // Failure here must stop the release, rather than continuing on another ref.
    const ancestor = (await git.raw(['merge-base', sha, `refs/remotes/origin/${options.base}`])).trim();
    if (ancestor !== sha) {
        throw new Error('Release merge SHA is not part of the remote base branch history');
    }

    const remoteRef = `refs/tags/${tag}`;
    const remote = remoteSha(await git.listRemote(['--tags', 'origin', remoteRef, `${remoteRef}^{}`]), remoteRef);
    const tags = await git.tags();
    const local = tags.all.includes(tag)
        ? (await git.raw(['rev-parse', `${remoteRef}^{commit}`])).trim() : undefined;
    if ((remote !== undefined && remote !== sha) || (local !== undefined && local !== sha)) {
        throw new Error(`Tag ${tag} points to a different commit; refusing to overwrite it`);
    }
    // Authenticate and inspect Release state before creating a tag. A 401/403
    // must never be mistaken for a missing Release.
    let release = cfg.github.skipGitHubRelease ? null : await api.getRelease(tag);
    let body = reviewedNotes(pr.body);
    if (body === null) {
        const scan = await scanReleaseHistory({repoPath: options.repoPath, to: sha, excludeTag: tag}, cfg.commitSearchDepth);
        body = await buildNotes(scan.commits, cfg,
            {version, tag, target: sha, previousTag: scan.latestTag, repo: options.repo}, api);
    }
    if (remote === undefined) {
        if (local === undefined) {
            await git.raw(['tag', tag, sha]);
        }
        await git.push(['origin', `${remoteRef}:${remoteRef}`]);
    }
    if (!cfg.github.skipGitHubRelease && release === null) {
        try {
            release = await api.createRelease({tag, sha, body,
                prerelease: cfg.github.prerelease || semver.prerelease(version) !== null,
                draft: cfg.github.draft});
        } catch (error) {
            if (typeof error !== 'object' || error === null || !('status' in error) || error.status !== 422) {
                throw error;
            }
            // A concurrent publisher may have created it after our initial read.
            release = await api.getRelease(tag);
            if (release === null) {
                throw error;
            }
        }
    }
    if (!cfg.skipLabeling) {
        const releaseLabels = Object.entries(cfg.pullRequest.releaseLabel).map(([key, value]) => `${key}: ${value}`);
        if (releaseLabels.length > 0) {
            await api.addLabels(pr.number, releaseLabels);
        }
        for (const label of cfg.pullRequest.labels) {
            if (pr.labels.includes(label) && !releaseLabels.includes(label)) {
                await api.removeLabel(pr.number, label);
            }
        }
    }
    let branchDeleted = false;
    if (options.deleteBranch && pr.head !== options.base) {
        const branchRef = `refs/heads/${pr.head}`;
        const branchSha = remoteSha(await git.listRemote(['--heads', 'origin', branchRef]), branchRef);
        // Preserve any new work pushed to this branch after the PR was merged.
        if (branchSha === pr.headSha) {
            await git.push(['origin', '--delete', pr.head]);
            branchDeleted = true;
        }
    }
    return {tag, sha, pullNumber: pr.number, releaseUrl: release?.url, branchDeleted};
}
