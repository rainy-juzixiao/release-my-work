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
 * IMPLIED, INCLUDING NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import {Octokit} from '@octokit/rest';

export interface GitHubCreatePROptions {
    token?: string;
    owner: string;
    repo: string;
    head: string;
    base: string;
    title: string;
    body: string;
    draft?: boolean;
}

export interface GitHubPRResult {
    url: string;
    number: number;
}

export async function addLabelsToPR(
    owner: string,
    repo: string,
    pullNumber: number,
    labels: string[],
    token?: string,
): Promise<void> {
    const octokit = createClient(token);
    await octokit.rest.issues.addLabels({
        owner,
        repo,
        issue_number: pullNumber,
        labels,
    });
}

export interface PullRequestInfo {
    number: number;
    state: string;
    html_url: string;
    merge_commit_sha: string | null;
    merged: boolean;
}

function resolveGitHubAuth(token?: string): {token: string; source: string} | undefined {
    for (const candidate of [
        {token, source: '--token'},
        {token: process.env.GH_TOKEN, source: 'GH_TOKEN'},
        {token: process.env.GITHUB_TOKEN, source: 'GITHUB_TOKEN'},
    ]) {
        const normalized = candidate.token?.trim();
        if (normalized !== undefined && normalized !== '') {
            return {token: normalized, source: candidate.source};
        }
    }
    return undefined;
}

/** Ignore empty variables, but never silently replace a rejected credential. */
export function resolveGitHubToken(token?: string): string | undefined {
    return resolveGitHubAuth(token)?.token;
}

export function createClient(token?: string): Octokit {
    const auth = resolveGitHubAuth(token);
    if (auth === undefined) {
        throw new Error(
            'GitHub token is required. Set GH_TOKEN or GITHUB_TOKEN environment variable.'
        );
    }
    const client = new Octokit({auth: auth.token});
    client.hook.error('request', error => {
        if ('status' in error && error.status === 401) {
            throw new Error(
                `GitHub authentication failed (401 Bad credentials; token source: ${auth.source}). ` +
                'The selected token may be expired, revoked, or incorrect. ' +
                'Replace it with a valid token. In GitHub Actions, check the secret mapped to this variable. ' +
                'No fallback credential was attempted.',
                {cause: error},
            );
        }
        throw error;
    });
    return client;
}

export function parseGitHubRemote(remote: string): {owner: string; repo: string} {
    const sshMatch = remote.match(/git@github\.com:([^/]+)\/(.+)\.git$/);
    if (sshMatch) {return {owner: sshMatch[1], repo: sshMatch[2]};}

    const httpsMatch = remote.match(/https:\/\/github\.com\/([^/]+)\/([^/.]+)/);
    if (httpsMatch) {return {owner: httpsMatch[1], repo: httpsMatch[2]};}

    throw new Error(`Cannot parse GitHub remote: "${remote}"`);
}

export async function createPullRequest(options: GitHubCreatePROptions): Promise<GitHubPRResult> {
    const octokit = createClient(options.token);

    const response = await octokit.rest.pulls.create({
        owner: options.owner,
        repo: options.repo,
        head: options.head,
        base: options.base,
        title: options.title,
        body: options.body,
        ...(options.draft !== undefined ? { draft: options.draft } : {}),
    });

    return {
        url: response.data.html_url,
        number: response.data.number,
    };
}

/**
 * Find a pull request by head branch.
 * Returns null if no PR exists for that branch.
 *
 * Uses pulls.list to find the PR number, then pulls.get to retrieve full
 * details (including the `merged` boolean, which is not available on the
 * list response type).
 */
export async function findPullRequest(
    owner: string,
    repo: string,
    head: string,
    token?: string,
): Promise<PullRequestInfo | null> {
    const octokit = createClient(token);
    // head must be in "owner:branch" format — without the owner prefix,
    // GitHub's API splits at '/' and misparses "release/0.6.4" as
    // owner="release", branch="0.6.4", which returns wrong results.
    const qualifiedHead = head.includes(':') ? head : `${owner}:${head}`;
    const list = await octokit.rest.pulls.list({
        owner,
        repo,
        head: qualifiedHead,
        state: 'all',
        per_page: 1,
    });

    if (list.data[0] === undefined || list.data[0] === null) {
        return null;
    }

    // Fetch full PR details to get the `merged` boolean
    const detail = await octokit.rest.pulls.get({
        owner,
        repo,
        pull_number: list.data[0].number,
    });

    return {
        number: detail.data.number,
        state: detail.data.state,
        html_url: detail.data.html_url ?? list.data[0].html_url,
        merge_commit_sha: detail.data.merge_commit_sha ?? null,
        merged: detail.data.merged ?? false,
    };
}

/**
 * Update an existing pull request's title and body.
 */
export async function updatePullRequest(
    owner: string,
    repo: string,
    pullNumber: number,
    title: string,
    body: string,
    token?: string,
    draft?: boolean,
): Promise<GitHubPRResult> {
    const octokit = createClient(token);
    const response = await octokit.rest.pulls.update({
        owner,
        repo,
        pull_number: pullNumber,
        title,
        body,
        ...(draft !== undefined ? { draft } : {}),
    });
    return {
        url: response.data.html_url,
        number: response.data.number,
    };
}
