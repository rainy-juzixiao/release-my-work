/**
 * MIT License
 *
 * Copyright (c) 2026 rainy-juzixiao
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import {LogResult, simpleGit as createSimpleGit, type SimpleGit} from 'simple-git';
import semver from 'semver';
import type {ConventionalCommit} from '#@/conventional';
import {parseCommit} from '#@/conventional';

export interface GitScanOptions {
    /** Repository path (defaults to cwd) */
    repoPath?: string;
    /** From this ref (commit / tag) — exclusive */
    from?: string;
    /** Up to this ref — inclusive */
    to?: string;
    /** Maximum number of commits within the selected range */
    maxCount?: number;
    /** Ignore aliases of this version when regenerating notes during a retry. */
    excludeTag?: string;
}

export interface GitScanResult {
    /** All conventional commits found in range */
    commits: ConventionalCommit[];
    /** The latest semver tag found (e.g. "v1.2.3" or "1.2.3") */
    latestTag: string | null;
    /** The current branch name */
    currentBranch: string;
    /** More history exists than the requested limit. */
    truncated: boolean;
}

export function openGit(repoPath?: string, token?: string): SimpleGit {
    // Git's per-command config never changes .git/config or the remote URL.
    // Scope the header to GitHub HTTPS and clear inherited headers first
    // (e.g. actions/checkout auth), so exactly one credential is sent.
    const header = 'http.https://github.com/.extraheader';
    const config = token !== undefined && token !== '' ? [
        `${header}=`,
        `${header}=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
    ] : [];
    return createSimpleGit({
        baseDir: repoPath ?? process.cwd(),
        config,
    });
}

export async function getLatestTag(git: SimpleGit, ref = 'HEAD', excludeTag?: string): Promise<string | null> {
    const tags = await git.tags(['--merged', ref]);
    const semverTags = tags.all
        .filter(t => semver.valid(t) !== null)
        .filter(t => excludeTag === undefined || !semver.eq(t, excludeTag))
        .sort((a, b) => {
            const comparison = semver.rcompare(a, b);
            return comparison === 0 ? a.localeCompare(b) : comparison;
        });
    return semverTags[0] ?? null;
}

/**
 * Scan git history for conventional commits.
 */
export async function scanGitHistory(options: GitScanOptions = {}): Promise<GitScanResult> {
    const git = openGit(options.repoPath);
    const currentBranch = (await git.branch()).current;
    const latestTag = await getLatestTag(git, options.to ?? 'HEAD', options.excludeTag);

    // Determine log range
    let logRange: string[];
    if (options.from !== undefined && options.from !== null &&
        options.from !== '' &&
        options.to !== undefined && options.to !== null &&
        options.to !== '') {
        logRange = [`${options.from}..${options.to}`];
    } else if (options.from !== undefined && options.from !== null && options.from !== '') {
        logRange = [`${options.from}..HEAD`];
    } else if (latestTag !== undefined && latestTag !== null && latestTag !== '') {
        logRange = [`${latestTag}..${options.to ?? 'HEAD'}`];
    } else {
        logRange = options.to !== undefined ? [options.to] : [];
    }
    if (options.maxCount !== undefined && options.maxCount !== null) {
        if (!Number.isSafeInteger(options.maxCount) || options.maxCount <= 0 || options.maxCount >= Number.MAX_SAFE_INTEGER) {
            throw new Error('maxCount must be a positive integer');
        }
        logRange.push(`--max-count=${options.maxCount + 1}`);
    }

    const log: LogResult = await git.log(logRange);
    const commits: ConventionalCommit[] = [];

    const truncated = options.maxCount !== undefined && log.all.length > options.maxCount;
    const entries = options.maxCount === undefined ? log.all : log.all.slice(0, options.maxCount);
    for (const entry of entries) {
        const raw = entry.body === '' ? entry.message : `${entry.message}\n\n${entry.body}`;
        const parsed: ConventionalCommit | null = parseCommit(raw, entry.hash);
        if (parsed !== null && parsed !== undefined) {
            commits.push(parsed);
        }
    }

    return { commits, latestTag, currentBranch, truncated };
}

/** Release decisions require the complete range, never a silently truncated one. */
export async function scanReleaseHistory(options: GitScanOptions, depth: number): Promise<GitScanResult> {
    const result = await scanGitHistory({...options, maxCount: depth});
    if (result.truncated) {
        throw new Error('commit-search-depth exhausted before the release boundary; increase commit-search-depth');
    }
    return result;
}
